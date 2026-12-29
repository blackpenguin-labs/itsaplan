import {
  db,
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
import { HttpError } from '#shared/lib';
import { checkGitHubAppMigration } from './connections-provider';
import type { migrateGitHubConnectionBody } from './model';
import { GIT_SETTING_KEY, webhookPayloadUrl } from './service';

export async function migrateGitHubConnection(
  teamId: number,
  connectionId: number,
  body: typeof migrateGitHubConnectionBody.static,
) {
  return db
    .transaction(async (tx) => {
      if (body.apply) {
        await tx.select({ id: team.id }).from(team).where(eq(team.id, teamId)).for('no key update');
      }
      const connectionQuery = tx
        .select()
        .from(gitProviderConnection)
        .where(
          and(eq(gitProviderConnection.id, connectionId), eq(gitProviderConnection.teamId, teamId)),
        );
      const [connection] = await (body.apply ? connectionQuery.for('update') : connectionQuery);
      if (!connection) throw new HttpError(404, 'Provider connection not found');
      if (
        connection.provider !== 'github' ||
        connection.githubAppId ||
        connection.githubInstallationId
      )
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
      if (existing)
        throw new HttpError(409, 'The GitHub App installation already has a connection.');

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
      const repositories = await (body.apply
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

      const settings = await tx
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
      const webhookIds = new Map(settings.map((setting) => [setting.projectId, setting.webhookId]));
      const checks = targets.map((repo) => {
        const webhookId = webhookIds.get(repo.projectId);
        if (!webhookId || !repo.webhookExternalId)
          throw new HttpError(409, 'A migration repository is missing its existing webhook.');
        return { ...repo, payloadUrl: webhookPayloadUrl(webhookId) };
      });
      const githubApp = {
        ...encryptSecret(body.privateKey.trim()),
        appId: body.appId,
        installationId: body.installationId,
      };
      await checkGitHubAppMigration(
        { provider: 'github', baseUrl: connection.baseUrl, githubApp },
        checks,
      );

      let retainedPatConnectionId: number | null = null;
      if (body.apply) {
        if (retained.length) {
          const { id: _id, ...credentials } = connection;
          const [copy] = await tx
            .insert(gitProviderConnection)
            .values(credentials)
            .returning({ id: gitProviderConnection.id });
          retainedPatConnectionId = copy!.id;
          await tx
            .update(gitManagedRepository)
            .set({ connectionId: retainedPatConnectionId })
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
      }
      const describe = ({ id, projectKey, fullName }: (typeof repositories)[number]) => ({
        id,
        projectKey,
        fullName,
      });
      return {
        applied: body.apply,
        connectionId,
        retainedPatConnectionId,
        repositories: targets.map(describe),
        retainedPatRepositories: retained.map(describe),
      };
    })
    .catch((error: unknown) => {
      if (error instanceof HttpError) throw error;
      // A failed Drizzle statement can include encrypted credentials in its parameters.
      throw new HttpError(500, 'The GitHub App migration was not stored.');
    });
}
