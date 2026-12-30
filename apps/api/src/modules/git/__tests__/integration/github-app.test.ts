import { createHmac, generateKeyPairSync, randomInt } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { auth } from '@repo/auth';
import { decryptSecret } from '@repo/crypto';
import {
  db,
  gitCommentLink,
  gitIssueLink,
  gitManagedRepository,
  gitProviderConnection,
  gitRepositoryLabel,
  issueActivity,
  project,
  projectSetting,
} from '@repo/db';
import { eq, sql } from 'drizzle-orm';
import * as net from '#shared/net';
import { app } from '../../../../app';
import { apiKeyApi, authedApi, createProject } from '#tests/helpers/app';
import { signUpTestUser } from '#tests/helpers/auth';
import { resetDb } from '#tests/helpers/db';
import { evictInstallationToken } from '../../github-app';

function generatePem() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ format: 'pem', type: 'pkcs8' }).toString().trim();
}

function fakeGitHub() {
  const installationId = String(randomInt(1, 1000000));
  const repository = {
    id: randomInt(1, 1000000),
    full_name: 'example/site',
    html_url: 'https://example.com/example/site',
  };
  const archived = { ...repository, id: repository.id + 1, full_name: 'example/archive' };
  const hooks: {
    repositoryId: number;
    config: { secret: string; url: string; content_type: string };
    events: string[];
  }[] = [];
  const pat = crypto.randomUUID();
  const patAccounts = new Map<string, string>([[pat, 'example']]);
  const issuedTokens = new Set<string>();
  const state = {
    mints: 0,
    reject: false,
    token: '',
    forbidden: false,
    issuesPermission: 'write',
    expired: false,
    repositorySelection: 'selected',
    selected: [repository],
    actionsPermission: 'read' as string | undefined,
    contentsPermission: 'read',
    extraPermissions: {},
    activeHook: true,
    wrongHookId: false,
    beforeHookCreate: async () => {},
    beforeHookRead: async () => {},
    patchHookResponse: async (_id: number): Promise<Response | undefined> => undefined,
    beforeRepositoryRead: async () => {},
  };
  const changes: string[] = [];
  const origin = 'http://localhost';
  async function fetchGitHub(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const path = pathname.slice('/api/v3'.length);
    if (
      path === `/app/installations/${installationId}/access_tokens` &&
      request.method === 'POST'
    ) {
      state.mints++;
      if (state.reject) return new Response(null, { status: 401 });
      state.token = crypto.randomUUID();
      issuedTokens.add(state.token);
      return Response.json(
        {
          token: state.token,
          expires_at: new Date(Date.now() + (state.expired ? -3600000 : 3600000)).toISOString(),
          repository_selection: state.repositorySelection,
          permissions: {
            repository_hooks: 'write',
            metadata: 'read',
            contents: state.contentsPermission,
            actions: state.actionsPermission,
            ...state.extraPermissions,
            issues: state.issuesPermission,
            pull_requests: 'write',
          },
        },
        { status: 201 },
      );
    }
    const authorization = request.headers.get('authorization');
    const token = authorization?.slice('Bearer '.length) ?? '';
    const login = patAccounts.get(token);
    const personal = login !== undefined;
    if (!state.token) issuedTokens.clear();
    if (!personal && !issuedTokens.has(token)) return new Response(null, { status: 401 });
    if (personal && path === '/user') return Response.json({ id: 1, login });
    if (path === '/installation/repositories' && !searchParams.has('affiliation'))
      return Response.json({ total_count: state.selected.length, repositories: state.selected });
    for (const repo of [repository, archived]) {
      if (path === `/repositories/${repo.id}` && (personal || repo === repository)) {
        await state.beforeRepositoryRead();
        return Response.json({ ...repo, permissions: { admin: personal } });
      }
      const base = `/repos/${repo.full_name}`;
      if (path === `${base}/labels`) return Response.json([{ name: 'bug' }]);
      if (path === `${base}/hooks`) {
        if (request.method === 'GET') return Response.json([]);
        if (request.method === 'POST') {
          await state.beforeHookCreate();
          hooks.push({ ...(await request.json()), repositoryId: repo.id });
          return Response.json({ id: hooks.length }, { status: 201 });
        }
      }
      if (path.startsWith(`${base}/hooks/`)) {
        const id = Number(path.split('/').at(-1));
        const hook = hooks[id - 1];
        if (hook?.repositoryId !== repo.id) return new Response(null, { status: 404 });
        if (request.method === 'PATCH') {
          const response = await state.patchHookResponse(id);
          if (response) return response;
          Object.assign(hook, await request.json());
          return Response.json({ id });
        }
        if (request.method === 'GET') {
          await state.beforeHookRead();
          if (state.forbidden) return new Response(null, { status: 403 });
          return Response.json({
            id: state.wrongHookId ? id + 1 : id,
            active: state.activeHook,
            events: hook.events,
            config: { url: hook.config.url, content_type: hook.config.content_type },
          });
        }
      }
      if (path === `${base}/issues/1` && request.method === 'PATCH') {
        if (personal) return Response.json({ message: 'Forbidden' }, { status: 403 });
        const body = (await request.json()) as { state: string };
        changes.push(body.state);
        return Response.json({ state: body.state });
      }
    }
    return new Response(null, { status: 404 });
  }
  const transport = spyOn(net, 'pinnedFetch').mockImplementation((url, init) => {
    if (new URL(url).origin !== origin) throw new Error('Unexpected GitHub test request');
    return fetchGitHub(
      new Request(url, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body?.toString(),
      }),
    );
  });
  return {
    origin,
    transport,
    repository,
    archived,
    hooks,
    state,
    pat,
    patAccounts,
    changes,
    installationId,
    issuedTokens,
  };
}

describe('Team GitHub App connections', () => {
  const environment = process.env.NODE_ENV;
  let fake: ReturnType<typeof fakeGitHub>;
  beforeEach(async () => {
    await resetDb();
    process.env.NODE_ENV = 'development';
    fake = fakeGitHub();
  });
  afterEach(() => {
    fake.transport.mockRestore();
    process.env.NODE_ENV = environment;
  });

  async function setup() {
    const user = await signUpTestUser();
    const owner = authedApi(user.cookie);
    const projectKey = 'DEMO';
    const teamId = (await createProject(owner, { key: projectKey, name: 'Demo' })).data!.teamId;
    const input = {
      provider: 'github' as const,
      baseUrl: fake.origin,
      appId: crypto.randomUUID(),
      installationId: fake.installationId,
      privateKey: generatePem(),
    };
    return {
      input,
      user,
      owner,
      projectKey,
      teamId,
      connections: owner.teams({ teamId }).settings.git.connections,
      git: owner.projects({ projectKey }).settings.git,
    };
  }

  it('connects a granted repository, receives a signed event and rotates the key in place', async () => {
    const { input, connections, git } = await setup();
    const saved = await connections.post(input);
    expect(saved.status).toBe(201);
    const connectionId = saved.data!.id;
    const [row] = await db.select().from(gitProviderConnection);
    expect(row!.ciphertext.includes(input.privateKey)).toBe(false);
    expect(decryptSecret(row!) === input.privateKey).toBe(true);
    await git.patch({ enabled: true });
    const repositories = git.connections({ connectionId }).repositories;
    const listed = await repositories.get({ query: { search: 'SITE' } });
    const externalId = String(fake.repository.id);
    expect(listed.data).toMatchObject({ repositories: [{ externalId }], nextPage: null });
    const connected = await repositories.post({ externalIds: [externalId] });
    expect(connected.data?.repositories).toMatchObject([{ externalId, status: 'connected' }]);
    const repositoryId = connected.data!.repositories[0]!.id;
    const mapping = await git.repositories({ repositoryId }).mapping.get();
    expect(mapping.data?.labels).toMatchObject([{ name: 'bug' }]);
    expect(fake.state.mints).toBe(1);
    const hook = fake.hooks[0]!;
    expect(hook.events).toContain('create');
    const body = JSON.stringify({
      ref_type: 'branch',
      ref: 'feature',
      repository: fake.repository,
    });
    const response = await app.handle(
      new Request(hook.config.url, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'create',
          'x-github-delivery': crypto.randomUUID(),
          'x-hub-signature-256': `sha256=${createHmac('sha256', hook.config.secret).update(body).digest('hex')}`,
        },
      }),
    );
    expect(await response.json()).toMatchObject({ ok: true, handled: 'branch' });
    const rotated = await connections.post({ ...input, privateKey: generatePem() });
    expect(rotated.data).toMatchObject({
      id: connectionId,
      repositories: [{ status: 'connected' }],
    });
    expect(fake.state.mints).toBe(2);
    expect(fake.hooks).toHaveLength(1);
    const responses = JSON.stringify([
      saved.data,
      connected.data,
      rotated.data,
      (await connections.get()).data,
    ]);
    expect(responses.includes(input.privateKey.split('\n')[1]!)).toBe(false);
    expect(responses.includes(fake.state.token)).toBe(false);
  });

  async function setupMigration() {
    const { input, user, owner, projectKey, connections, git, teamId } = await setup();
    const archived = (await createProject(owner, { key: 'OLD', name: 'Archive' })).data!;
    const saved = await connections.post({
      provider: input.provider,
      baseUrl: input.baseUrl,
      token: fake.pat,
    });
    expect(saved.status).toBe(201);
    const connectionId = saved.data!.id;
    const active = await git.connections({ connectionId }).repositories.post({
      externalIds: [String(fake.repository.id)],
    });
    expect(active.status).toBe(200);
    const repositoryId = active.data!.repositories[0]!.id;
    const old = await owner
      .projects({ projectKey: archived.key })
      .settings.git.connections({ connectionId })
      .repositories.post({ externalIds: [String(fake.archived.id)] });
    expect(old.status).toBe(200);
    const archivedId = old.data!.repositories[0]!.id;
    expect(
      (await owner.teams({ teamId }).projects({ projectId: archived.id }).archive.post()).status,
    ).toBe(200);

    const migration = connections({ connectionId })['github-app-migration'];
    const { appId, installationId, privateKey } = input;
    const request = {
      appId,
      installationId,
      privateKey,
      repositoryIds: [repositoryId],
      retainPatRepositoryIds: [archivedId],
      apply: false,
    };
    return {
      owner,
      user,
      input,
      connections,
      archivedProjectId: archived.id,
      teamId,
      projectKey,
      git,
      connectionId,
      repositoryId,
      archivedId,
      migration,
      request,
    };
  }

  it('keeps the active assignment and dependent rows, and uses the app for existing issue state pushes', async () => {
    const s = await setupMigration();
    const project = s.owner.projects({ projectKey: s.projectKey });
    const columns = (await project.get()).data!.columns;
    const open = columns[0]!;
    const closed = columns.find((column) => column.stateType === 'completed')!;
    const issue = (await project.issues.post({ columnId: open.id, title: 'Linked issue' })).data!;
    await s.git.patch({ enabled: true });
    const repo = s.git.repositories({ repositoryId: s.repositoryId });
    expect(
      (await repo.patch({ issueSync: 'two_way', issueComments: true, issueCommentsPush: false }))
        .status,
    ).toBe(200);

    await db
      .insert(gitIssueLink)
      .values({ repositoryId: s.repositoryId, issueId: issue.id, number: 1 });
    const [comment] = await db
      .insert(issueActivity)
      .values({
        issueId: issue.id,
        kind: 'comment',
        body: 'Linked comment',
      })
      .returning({ id: issueActivity.id });
    await db.insert(gitCommentLink).values({
      repositoryId: s.repositoryId,
      activityId: comment!.id,
      externalId: '1',
    });
    await db
      .insert(gitRepositoryLabel)
      .values({ repositoryId: s.repositoryId, externalName: 'bug' });

    expect(
      (await s.owner.issues({ issueId: issue.id }).patch({ columnId: closed.id })).status,
    ).toBe(200);
    expect((await db.select().from(gitIssueLink))[0]?.state).toBe('open');
    expect(
      (
        await db
          .select()
          .from(gitManagedRepository)
          .where(eq(gitManagedRepository.id, s.repositoryId))
      )[0]?.lastError,
    ).toContain('permission');
    expect((await s.owner.issues({ issueId: issue.id }).patch({ columnId: open.id })).status).toBe(
      200,
    );

    for (const links of [gitIssueLink, gitCommentLink]) {
      await db
        .update(links)
        .set({ repositoryId: s.archivedId })
        .where(eq(links.repositoryId, s.repositoryId));
      expect((await s.migration.post(s.request)).status).toBe(409);
      await db
        .update(links)
        .set({ repositoryId: s.repositoryId })
        .where(eq(links.repositoryId, s.archivedId));
    }

    const hook = fake.hooks[0]!;
    const body = JSON.stringify({
      ref_type: 'branch',
      ref: 'feature',
      repository: fake.repository,
    });
    hook.config.url = hook.config.url.replace('/webhooks/git/', '/webhooks/github/');
    const delivery = crypto.randomUUID();
    const deliver = async () =>
      (
        await app.handle(
          new Request(hook.config.url, {
            method: 'POST',
            body,
            headers: {
              'content-type': 'application/json',
              'x-github-event': 'create',
              'x-github-delivery': delivery,
              'x-hub-signature-256': `sha256=${createHmac('sha256', hook.config.secret).update(body).digest('hex')}`,
            },
          }),
        )
      ).json();
    expect(await deliver()).toMatchObject({ ok: true, handled: 'branch' });

    const dependents = async () => ({
      issues: await db.select().from(gitIssueLink),
      comments: await db.select().from(gitCommentLink),
      labels: await db.select().from(gitRepositoryLabel),
      settings: await db.select().from(projectSetting),
    });
    const before = await dependents();
    const connectionBefore = await db.select().from(gitProviderConnection);
    const activeBefore = await db
      .select()
      .from(gitManagedRepository)
      .where(eq(gitManagedRepository.id, s.repositoryId));
    const legacyBefore = await db
      .select()
      .from(gitManagedRepository)
      .where(eq(gitManagedRepository.id, s.archivedId));

    const checked = await s.migration.post(s.request);
    expect(checked.status).toBe(200);
    expect(checked.data).toMatchObject({
      applied: false,
      connectionId: s.connectionId,
      retainedPatConnectionId: null,
      repositories: [{ id: s.repositoryId, projectKey: s.projectKey }],
      retainedPatRepositories: [{ id: s.archivedId, projectKey: 'OLD' }],
    });
    expect(await db.select().from(gitProviderConnection)).toEqual(connectionBefore);
    expect(await dependents()).toEqual(before);

    const apply = { ...s.request, apply: true };
    const results = await Promise.all([s.migration.post(apply), s.migration.post(apply)]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const migrated = results.find((result) => result.status === 200)!;
    expect(migrated.data).toMatchObject({ applied: true, connectionId: s.connectionId });
    const patConnectionId = migrated.data!.retainedPatConnectionId!;
    expect(patConnectionId).not.toBe(s.connectionId);
    const [retainedPat] = await db
      .select()
      .from(gitProviderConnection)
      .where(eq(gitProviderConnection.id, patConnectionId));
    expect(decryptSecret(retainedPat!) === fake.pat).toBe(true);
    expect(
      await db
        .select()
        .from(gitManagedRepository)
        .where(eq(gitManagedRepository.id, s.repositoryId)),
    ).toEqual(activeBefore);
    expect(
      await db.select().from(gitManagedRepository).where(eq(gitManagedRepository.id, s.archivedId)),
    ).toEqual([{ ...legacyBefore[0], connectionId: patConnectionId }]);
    expect(await dependents()).toEqual(before);
    expect(fake.hooks).toHaveLength(2);
    expect(await deliver()).toMatchObject({ ok: true, handled: 'duplicate' });

    const [storedApp] = await db
      .select()
      .from(gitProviderConnection)
      .where(eq(gitProviderConnection.id, s.connectionId));
    for (const token of fake.issuedTokens) {
      evictInstallationToken(
        `${fake.origin}/api/v3`,
        { ...storedApp!, appId: s.input.appId, installationId: fake.installationId },
        token,
      );
    }
    const mints = fake.state.mints;
    const listed = await s.git
      .connections({ connectionId: s.connectionId })
      .repositories.get({ query: {} });
    expect(listed.data?.repositories).toMatchObject([{ externalId: String(fake.repository.id) }]);
    expect(fake.state.mints).toBe(mints + 1);

    expect(
      (await s.owner.issues({ issueId: issue.id }).patch({ columnId: closed.id })).status,
    ).toBe(200);
    expect((await s.owner.issues({ issueId: issue.id }).patch({ columnId: open.id })).status).toBe(
      200,
    );
    expect(fake.changes).toEqual(['closed', 'open']);
    expect((await dependents()).issues).toEqual(before.issues);
    expect((await s.migration.post({ ...s.request, apply: true })).status).toBe(409);
  });

  it('rejects unauthorized and incomplete migrations and rolls back a failed credential swap', async () => {
    const s = await setupMigration();
    const manager = await signUpTestUser();
    const invite = await s.owner.teams({ teamId: s.teamId }).invites.post({
      email: manager.email,
      role: 'manager',
    });
    const asManager = authedApi(manager.cookie);
    await asManager.invites({ token: invite.data!.token }).accept.post();
    const managerMigration = asManager
      .teams({ teamId: s.teamId })
      .settings.git.connections({ connectionId: s.connectionId })['github-app-migration'];
    expect((await managerMigration.post(s.request)).status).toBe(403);
    expect(fake.state.mints).toBe(0);
    const apply = { ...s.request, apply: true };
    expect((await s.migration.post({ ...apply, retainPatRepositoryIds: [] })).status).toBe(409);
    expect(
      (
        await s.migration.post({
          ...apply,
          repositoryIds: [s.archivedId],
          retainPatRepositoryIds: [s.repositoryId],
        })
      ).status,
    ).toBe(409);
    const snapshot = async () => ({
      connections: await db.select().from(gitProviderConnection),
      repositories: await db.select().from(gitManagedRepository),
    });
    const before = await snapshot();
    fake.state.repositorySelection = 'all';
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.repositorySelection = 'selected';
    fake.state.issuesPermission = 'read';
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.issuesPermission = 'write';
    fake.state.actionsPermission = undefined;
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.actionsPermission = 'write';
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.actionsPermission = 'read';
    fake.state.contentsPermission = 'write';
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.contentsPermission = 'read';
    fake.state.extraPermissions = { administration: 'read' };
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.extraPermissions = {};
    for (const selection of [[], [fake.archived], [fake.repository, fake.archived]]) {
      fake.state.selected = selection;
      expect((await s.migration.post(apply)).status).toBe(400);
    }
    fake.state.selected = [fake.repository];
    fake.state.forbidden = true;
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.forbidden = false;
    const hook = fake.hooks[0]!;
    const originalUrl = hook.config.url;
    hook.config.url = 'https://example.com/webhook';
    expect((await s.migration.post(apply)).status).toBe(400);
    hook.config.url = originalUrl;
    fake.state.activeHook = false;
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.activeHook = true;
    fake.state.wrongHookId = true;
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.wrongHookId = false;
    const originalEvents = hook.events;
    fake.hooks[0]!.events = ['push'];
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.hooks[0]!.events = originalEvents;
    fake.state.expired = true;
    expect((await s.migration.post(apply)).status).toBe(502);
    fake.state.expired = false;
    expect(await snapshot()).toEqual(before);

    await db.execute(
      sql`alter table git_provider_connection add constraint test_pat_only check (github_app_id is null)`,
    );
    try {
      expect((await s.migration.post(apply)).status).toBe(500);
      expect(await snapshot()).toEqual(before);
      expect(fake.hooks).toHaveLength(2);
    } finally {
      await db.execute(sql`alter table git_provider_connection drop constraint test_pat_only`);
    }
    expect((await s.migration.post(apply)).status).toBe(200);
  });

  it('limits migration to a browser owner and an eligible source and PAT group', async () => {
    const s = await setupMigration();
    const key = await auth.api.createApiKey({ body: { userId: s.user.userId, name: 'Test' } });
    const withKey = apiKeyApi(key.key)
      .teams({ teamId: s.teamId })
      .settings.git.connections({ connectionId: s.connectionId })['github-app-migration'];
    expect((await withKey.post(s.request)).status).toBe(403);

    const other = authedApi((await signUpTestUser()).cookie);
    const otherProject = (await createProject(other, { key: 'OTHER', name: 'Other' })).data!;
    const otherTeam = other.teams({ teamId: otherProject.teamId }).settings.git.connections;
    expect(
      (await otherTeam({ connectionId: s.connectionId })['github-app-migration'].post(s.request))
        .status,
    ).toBe(404);
    await db.update(project).set({ archivedAt: null }).where(eq(project.id, s.archivedProjectId));
    expect((await s.migration.post(s.request)).status).toBe(409);
    await db
      .update(project)
      .set({ archivedAt: new Date() })
      .where(eq(project.id, s.archivedProjectId));
    await db
      .update(gitManagedRepository)
      .set({ issueSync: 'two_way' })
      .where(eq(gitManagedRepository.id, s.archivedId));
    expect((await s.migration.post(s.request)).status).toBe(409);
    await db
      .update(gitManagedRepository)
      .set({ issueSync: 'off', externalId: String(fake.repository.id) })
      .where(eq(gitManagedRepository.id, s.archivedId));
    const overlapping = await s.migration.post(s.request);
    expect(overlapping.status).toBe(409);
    expect(overlapping.error?.value).toMatchObject({
      error: 'A GitHub repository cannot belong to both migration groups.',
    });
    expect(fake.state.mints).toBe(0);
    await db
      .update(gitManagedRepository)
      .set({ externalId: String(fake.archived.id) })
      .where(eq(gitManagedRepository.id, s.archivedId));

    const appConnection = await s.connections.post(s.input);
    expect(appConnection.status).toBe(201);
    const wrongSource = await s
      .connections({ connectionId: appConnection.data!.id })
      ['github-app-migration'].post(s.request);
    expect(wrongSource.status).toBe(409);
    expect(wrongSource.error?.value).toMatchObject({ error: 'Select a GitHub PAT connection.' });
    const connectedInstallation = await s.migration.post(s.request);
    expect(connectedInstallation.status).toBe(409);
    expect(connectedInstallation.error?.value).toMatchObject({
      error: 'The GitHub App installation already has a connection.',
    });
  });

  it('allows issue creation and rejects a changed inventory during a delayed webhook check', async () => {
    const s = await setupMigration();
    const project = s.owner.projects({ projectKey: s.projectKey });
    const columnId = (await project.get()).data!.columns[0]!.id;
    const checking = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    fake.state.beforeHookRead = async () => {
      checking.resolve();
      await resume.promise;
    };
    const apply = s.migration.post({ ...s.request, apply: true });
    try {
      await checking.promise;
      const issue = await Promise.race([
        project.issues.post({ columnId, title: 'Created during migration check' }),
        Bun.sleep(2000).then(() => null),
      ]);
      expect(issue?.status).toBe(201);
      const attached = await s.git.connections({ connectionId: s.connectionId }).repositories.post({
        externalIds: [String(fake.archived.id)],
      });
      expect(attached.status).toBe(200);
    } finally {
      resume.resolve();
      await apply;
    }
    expect((await apply).status).toBe(409);
  });

  it('allows same-team GitHub configuration during a delayed PAT webhook creation', async () => {
    const s = await setupMigration();
    const creating = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    fake.state.beforeHookCreate = async () => {
      creating.resolve();
      await resume.promise;
    };
    const rotatedPat = crypto.randomUUID();
    const unrelatedPat = crypto.randomUUID();
    fake.patAccounts.set(rotatedPat, 'example');
    fake.patAccounts.set(unrelatedPat, 'another-account');
    const attach = s.git.connections({ connectionId: s.connectionId }).repositories.post({
      externalIds: [String(fake.archived.id)],
    });
    const pending: Promise<unknown>[] = [attach];
    try {
      await creating.promise;
      const save = (token: string) =>
        s.connections.post({ provider: 'github', baseUrl: fake.origin, token });
      const saves = Promise.all([save(rotatedPat), save(unrelatedPat)]);
      pending.push(saves);
      const results = await Promise.race([saves, Bun.sleep(2000).then(() => null)]);
      expect(results?.map(({ status }) => status)).toEqual([201, 201]);
      expect(results?.[0].data?.id).toBe(s.connectionId);
      expect(results?.[1].data?.accountLogin).toBe('another-account');

      const apply = s.migration.post({ ...s.request, apply: true });
      pending.push(apply);
      const result = await Promise.race([apply, Bun.sleep(2000).then(() => null)]);
      expect(result?.status).toBe(409);
      expect(result?.error?.value).toMatchObject({
        error: 'The GitHub PAT connection is busy. Run the migration again.',
      });
    } finally {
      resume.resolve();
      await Promise.all(pending);
    }
    expect((await attach).status).toBe(200);
    expect(await db.select().from(gitManagedRepository)).toHaveLength(3);
    expect(fake.hooks).toHaveLength(3);
    expect((await s.migration.post({ ...s.request, apply: true })).status).toBe(409);
  });

  it.each([200, 403])(
    'discards a delayed PAT webhook response (%i) after migration',
    async (status) => {
      const s = await setupMigration();
      const project = s.owner.projects({ projectKey: s.projectKey });
      const columnId = (await project.get()).data!.columns[0]!.id;
      const issue = (await project.issues.post({ columnId, title: 'Linked issue' })).data!;
      expect(
        (
          await s.git.repositories({ repositoryId: s.repositoryId }).patch({
            issueSync: 'two_way',
            issueComments: true,
          })
        ).status,
      ).toBe(200);
      await db
        .insert(gitIssueLink)
        .values({ repositoryId: s.repositoryId, issueId: issue.id, number: 1 });
      const [comment] = await db
        .insert(issueActivity)
        .values({ issueId: issue.id, kind: 'comment', body: 'Linked comment' })
        .returning({ id: issueActivity.id });
      await db.insert(gitCommentLink).values({
        repositoryId: s.repositoryId,
        activityId: comment!.id,
        externalId: '1',
      });
      await db
        .insert(gitRepositoryLabel)
        .values({ repositoryId: s.repositoryId, externalName: 'bug' });

      const [repository] = await db
        .select({ webhookId: gitManagedRepository.webhookExternalId })
        .from(gitManagedRepository)
        .where(eq(gitManagedRepository.id, s.repositoryId));
      const patching = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      fake.state.patchHookResponse = async (id) => {
        if (String(id) !== repository?.webhookId) return undefined;
        patching.resolve();
        await resume.promise;
        return Response.json({ id: fake.hooks.length + 1 }, { status });
      };
      const rotatedPat = crypto.randomUUID();
      fake.patAccounts.set(rotatedPat, 'example');
      const rotation = s.connections.post({
        provider: 'github',
        baseUrl: fake.origin,
        token: rotatedPat,
      });
      const snapshot = async () => ({
        repositories: await db.select().from(gitManagedRepository).orderBy(gitManagedRepository.id),
        issues: await db.select().from(gitIssueLink),
        comments: await db.select().from(gitCommentLink),
        labels: await db.select().from(gitRepositoryLabel),
      });
      try {
        await patching.promise;
        const before = await snapshot();
        const settings = await db.select().from(projectSetting).orderBy(projectSetting.projectId);
        const applied = await s.migration.post({ ...s.request, apply: true });
        expect(applied.status).toBe(200);
        expect(applied.data?.connectionId).toBe(s.connectionId);
        const expected = {
          ...before,
          repositories: before.repositories.map((repo) =>
            repo.id === s.archivedId
              ? { ...repo, connectionId: applied.data!.retainedPatConnectionId! }
              : repo,
          ),
        };
        expect(await snapshot()).toEqual(expected);
        resume.resolve();
        expect((await rotation).status).toBe(201);
        expect(await snapshot()).toEqual(expected);
        const currentSettings = await db
          .select()
          .from(projectSetting)
          .orderBy(projectSetting.projectId);
        expect(Bun.deepEquals(currentSettings, settings)).toBe(true);
        expect(fake.hooks).toHaveLength(2);
      } finally {
        resume.resolve();
        await rotation;
      }
    },
  );

  it('rejects a PAT attachment whose connection migrates during the provider request', async () => {
    const s = await setupMigration();
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    fake.state.beforeRepositoryRead = async () => {
      reading.resolve();
      await resume.promise;
    };
    const attach = s.git.connections({ connectionId: s.connectionId }).repositories.post({
      externalIds: [String(fake.archived.id)],
    });
    try {
      await reading.promise;
      expect((await s.migration.post({ ...s.request, apply: true })).status).toBe(200);
    } finally {
      resume.resolve();
      expect((await attach).status).toBe(409);
    }
    expect(await db.select().from(gitManagedRepository)).toHaveLength(2);
    expect(fake.hooks).toHaveLength(2);
  });

  it('refreshes a rejected installation token on the next request', async () => {
    const { input, connections } = await setup();
    const saved = await connections.post(input);
    const repositories = connections({ connectionId: saved.data!.id }).repositories;
    const list = () => repositories.get({ query: {} });

    fake.state.token = '';
    expect((await list()).status).toBe(400);
    expect(fake.state.mints).toBe(1);
    expect((await list()).status).toBe(200);
    expect((await list()).status).toBe(200);
    expect(fake.state.mints).toBe(2);
  });

  it('rejects invalid credentials and unauthorized callers without disclosing the key', async () => {
    const { input, teamId, connections } = await setup();
    const outsider = authedApi((await signUpTestUser()).cookie);
    const marker = input.privateKey.split('\n')[1]!;
    const logs = [spyOn(console, 'error'), spyOn(console, 'warn'), spyOn(console, 'log')];
    try {
      expect((await outsider.teams({ teamId }).settings.git.connections.post(input)).status).toBe(
        404,
      );
      for (const change of [
        { token: crypto.randomUUID() },
        { provider: 'gitlab' as const },
        { appId: undefined },
        { installationId: '../' },
        { privateKey: ' ' },
        { privateKey: marker },
        { privateKey: input.privateKey.repeat(12) },
      ]) {
        const result = await connections.post({ ...input, ...change });
        expect(result.status).toBe(400);
        expect(JSON.stringify(result.error?.value).includes(marker)).toBe(false);
      }
      expect(fake.state.mints).toBe(0);
      fake.state.reject = true;
      const refused = await connections.post(input);
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.error?.value).includes(marker)).toBe(false);
      expect((await connections.get()).data).toEqual([]);
      expect(logs.some((log) => Bun.inspect(log.mock.calls).includes(marker))).toBe(false);
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
});
