import { createHmac, generateKeyPairSync, randomInt } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { decryptSecret } from '@repo/crypto';
import {
  db,
  gitCommentLink,
  gitIssueLink,
  gitManagedRepository,
  gitProviderConnection,
  gitRepositoryLabel,
  issueActivity,
  projectSetting,
} from '@repo/db';
import { eq, sql } from 'drizzle-orm';
import { app } from '../../../../app';
import { authedApi, createProject } from '#tests/helpers/app';
import { signUpTestUser } from '#tests/helpers/auth';
import { resetDb } from '#tests/helpers/db';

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
  const state = {
    mints: 0,
    reject: false,
    token: '',
    missing: false,
    forbidden: false,
    issuesPermission: 'write',
    expired: false,
    repositorySelection: 'selected',
  };
  const changes: string[] = [];
  const server = Bun.serve({
    hostname: 'localhost',
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const path = pathname.slice('/api/v3'.length);
      if (
        path === `/app/installations/${installationId}/access_tokens` &&
        request.method === 'POST'
      ) {
        state.mints++;
        if (state.reject) return new Response(null, { status: 401 });
        state.token = crypto.randomUUID();
        return Response.json(
          {
            token: state.token,
            expires_at: new Date(Date.now() + (state.expired ? -3600000 : 3600000)).toISOString(),
            repository_selection: state.repositorySelection,
            permissions: {
              repository_hooks: 'write',
              metadata: 'read',
              contents: 'read',
              issues: state.issuesPermission,
              pull_requests: 'write',
            },
          },
          { status: 201 },
        );
      }
      const authorization = request.headers.get('authorization');
      const personal = authorization === `Bearer ${pat}`;
      if (!personal && (!state.token || authorization !== `Bearer ${state.token}`))
        return new Response(null, { status: 401 });
      if (personal && path === '/user') return Response.json({ id: 1, login: 'example' });
      if (path === '/installation/repositories' && !searchParams.has('affiliation'))
        return Response.json(
          state.missing
            ? { total_count: 0, repositories: [] }
            : { total_count: 1, repositories: [repository] },
        );
      for (const repo of [repository, archived]) {
        if (path === `/repositories/${repo.id}` && (personal || repo === repository))
          return Response.json({ ...repo, permissions: { admin: personal } });
        const base = `/repos/${repo.full_name}`;
        if (path === `${base}/labels`) return Response.json([{ name: 'bug' }]);
        if (path === `${base}/hooks`) {
          if (request.method === 'GET') return Response.json([]);
          if (request.method === 'POST') {
            hooks.push({ ...(await request.json()), repositoryId: repo.id });
            return Response.json({ id: hooks.length }, { status: 201 });
          }
        }
        if (path.startsWith(`${base}/hooks/`)) {
          const id = Number(path.split('/').at(-1));
          const hook = hooks[id - 1];
          if (hook?.repositoryId !== repo.id) return new Response(null, { status: 404 });
          if (request.method === 'PATCH') {
            Object.assign(hook, await request.json());
            return Response.json({ id });
          }
          if (request.method === 'GET') {
            if (state.forbidden) return new Response(null, { status: 403 });
            return Response.json({
              id,
              active: true,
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
    },
  });
  return { server, repository, archived, hooks, state, pat, changes, installationId };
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
    fake.server.stop(true);
    process.env.NODE_ENV = environment;
  });

  async function setup() {
    const owner = authedApi((await signUpTestUser()).cookie);
    const projectKey = 'DEMO';
    const teamId = (await createProject(owner, { key: projectKey, name: 'Demo' })).data!.teamId;
    const input = {
      provider: 'github' as const,
      baseUrl: fake.server.url.origin,
      appId: crypto.randomUUID(),
      installationId: fake.installationId,
      privateKey: generatePem(),
    };
    return {
      input,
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
    const { input, owner, projectKey, connections, git, teamId } = await setup();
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
    fake.state.missing = true;
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.missing = false;
    fake.state.forbidden = true;
    expect((await s.migration.post(apply)).status).toBe(400);
    fake.state.forbidden = false;
    const originalEvents = fake.hooks[0]!.events;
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
