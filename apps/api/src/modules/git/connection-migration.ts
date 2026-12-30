import { isDeepStrictEqual } from 'node:util';
import {
  db,
  type DbExecutor,
  gitCommentLink,
  gitIssueLink,
  gitManagedRepository,
  gitProviderConnection,
  project,
  projectSetting,
  team,
} from '@repo/db';
import { encryptSecret } from '@repo/crypto';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { HttpError, pgErrorCode } from '#shared/lib';
import { checkGitHubAppMigration } from './connections-provider';
import type { migrateGitHubConnectionBody } from './model';
import { GIT_SETTING_KEY, webhookPayloadUrl } from './service';

type MigrationBody = typeof migrateGitHubConnectionBody.static;

async function readMigrationInventory(
  tx: DbExecutor,
  teamId: number,
  connectionId: number,
  body: MigrationBody,
  lock: boolean,
) {
  if (lock) {
    await tx.select({ id: team.id }).from(team).where(eq(team.id, teamId)).for('no key update');
  }
  const connectionQuery = tx
    .select()
    .from(gitProviderConnection)
    .where(
      and(eq(gitProviderConnection.id, connectionId), eq(gitProviderConnection.teamId, teamId)),
    );
  // An attachment can hold a key-share lock during GitHub I/O.
  const [connection] = await (lock
    ? connectionQuery.for('update', { noWait: true })
    : connectionQuery);
  if (!connection) throw new HttpError(404, 'Provider connection not found');
  if (connection.provider !== 'github' || connection.githubAppId || connection.githubInstallationId)
    throw new HttpError(409, 'Select a GitHub PAT connection.');

  const [existing] = await tx
    .select({ id: gitProviderConnection.id })
    .from(gitProviderConnection)
    .where(
      and(
        eq(gitProviderConnection.teamId, teamId),
        eq(gitProviderConnection.provider, 'github'),
        eq(gitProviderConnection.baseUrl, connection.baseUrl),
        eq(gitProviderConnection.githubInstallationId, body.installationId),
      ),
    )
    .limit(1);
  if (existing) throw new HttpError(409, 'The GitHub App installation already has a connection.');

  const repositoryQuery = tx
    .select({
      id: gitManagedRepository.id,
      projectId: project.id,
      projectKey: project.key,
      projectTeamId: project.teamId,
      archivedAt: project.archivedAt,
      issueSync: gitManagedRepository.issueSync,
      externalId: gitManagedRepository.externalId,
      fullName: gitManagedRepository.fullName,
      webhookExternalId: gitManagedRepository.webhookExternalId,
    })
    .from(gitManagedRepository)
    .innerJoin(project, eq(project.id, gitManagedRepository.projectId))
    .where(eq(gitManagedRepository.connectionId, connectionId))
    .orderBy(asc(gitManagedRepository.id));
  const repositories = await (lock
    ? repositoryQuery.for('update', { of: [gitManagedRepository, project] })
    : repositoryQuery);
  const targetIds = new Set(body.repositoryIds);
  const retainedIds = new Set(body.retainPatRepositoryIds);
  if (
    targetIds.size + retainedIds.size !== repositories.length ||
    repositories.some(
      (repo) =>
        repo.projectTeamId !== teamId || targetIds.has(repo.id) === retainedIds.has(repo.id),
    )
  ) {
    throw new HttpError(
      409,
      'Explicitly assign every repository on the connection to exactly one group.',
    );
  }

  const targets = repositories.filter((repo) => targetIds.has(repo.id));
  const retained = repositories.filter((repo) => retainedIds.has(repo.id));
  if (targets.some((repo) => repo.archivedAt)) {
    throw new HttpError(409, 'Archived projects must be assigned to the PAT group.');
  }
  if (retained.length) {
    const targetExternalIds = new Set(targets.map((repo) => repo.externalId));
    if (retained.some((repo) => targetExternalIds.has(repo.externalId))) {
      throw new HttpError(409, 'A GitHub repository cannot belong to both migration groups.');
    }
    const [inUse] = await tx
      .select({ id: gitManagedRepository.id })
      .from(gitManagedRepository)
      .where(
        and(
          inArray(gitManagedRepository.id, body.retainPatRepositoryIds),
          or(
            sql`exists (select 1 from ${gitIssueLink} where ${gitIssueLink.repositoryId} = ${gitManagedRepository.id})`,
            sql`exists (select 1 from ${gitCommentLink} where ${gitCommentLink.repositoryId} = ${gitManagedRepository.id})`,
          ),
        ),
      )
      .limit(1);
    if (inUse || retained.some((repo) => !repo.archivedAt || repo.issueSync !== 'off')) {
      throw new HttpError(
        409,
        'The PAT group requires archived projects with issue sync off and no issue or comment links.',
      );
    }
  }

  const settingsQuery = tx
    .select({
      projectId: projectSetting.projectId,
      webhookId: sql<string | null>`${projectSetting.value}->>'webhookId'`,
    })
    .from(projectSetting)
    .where(
      and(
        eq(projectSetting.key, GIT_SETTING_KEY),
        inArray(
          projectSetting.projectId,
          targets.map((repo) => repo.projectId),
        ),
      ),
    );
  const settings = await (lock ? settingsQuery.for('share') : settingsQuery);
  const webhookIds = new Map(settings.map((setting) => [setting.projectId, setting.webhookId]));
  const checks = targets.map((repo) => {
    const webhookId = webhookIds.get(repo.projectId);
    if (!webhookId || !repo.webhookExternalId)
      throw new HttpError(409, 'A migration repository is missing its existing webhook.');
    return { ...repo, payloadUrl: webhookPayloadUrl(webhookId) };
  });
  return { connection, checks, retained };
}

export async function migrateGitHubConnection(
  teamId: number,
  connectionId: number,
  body: MigrationBody,
) {
  try {
    const inventory = await readMigrationInventory(db, teamId, connectionId, body, false);
    const githubApp = {
      ...encryptSecret(body.privateKey.trim()),
      appId: body.appId,
      installationId: body.installationId,
    };
    await checkGitHubAppMigration(
      { provider: 'github', baseUrl: inventory.connection.baseUrl, githubApp },
      inventory.checks,
    );

    let retainedPatConnectionId: number | null = null;
    if (body.apply) {
      retainedPatConnectionId = await db.transaction(async (tx) => {
        const current = await readMigrationInventory(tx, teamId, connectionId, body, true);
        if (!isDeepStrictEqual(current, inventory)) {
          throw new HttpError(409, 'The migration inventory changed. Run the check again.');
        }
        const { connection, retained } = current;
        let retainedConnectionId: number | null = null;
        if (retained.length) {
          const { id: _id, ...credentials } = connection;
          const [copy] = await tx
            .insert(gitProviderConnection)
            .values(credentials)
            .returning({ id: gitProviderConnection.id });
          retainedConnectionId = copy!.id;
          await tx
            .update(gitManagedRepository)
            .set({ connectionId: retainedConnectionId })
            .where(inArray(gitManagedRepository.id, body.retainPatRepositoryIds));
        }
        const { appId, installationId, ...encrypted } = githubApp;
        await tx
          .update(gitProviderConnection)
          .set({
            ...encrypted,
            accountLogin: `GitHub App #${installationId}`,
            githubAppId: appId,
            githubInstallationId: installationId,
            updatedAt: new Date(),
          })
          .where(eq(gitProviderConnection.id, connectionId));
        return retainedConnectionId;
      });
    }
    const describe = ({
      id,
      projectKey,
      fullName,
    }: Pick<(typeof inventory.checks)[number], 'id' | 'projectKey' | 'fullName'>) => ({
      id,
      projectKey,
      fullName,
    });
    return {
      applied: body.apply,
      connectionId,
      retainedPatConnectionId,
      repositories: inventory.checks.map(describe),
      retainedPatRepositories: inventory.retained.map(describe),
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (pgErrorCode(error) === '55P03')
      throw new HttpError(409, 'The GitHub PAT connection is busy. Run the migration again.');
    // A failed Drizzle statement can include encrypted credentials in its parameters.
    throw new HttpError(500, 'The GitHub App migration was not stored.');
  }
}
