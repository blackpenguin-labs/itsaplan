import { createHmac, generateKeyPairSync, randomInt } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { decryptSecret } from '@repo/crypto';
import { db, gitProviderConnection } from '@repo/db';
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
  const hooks: { config: { secret: string; url: string }; events: string[] }[] = [];
  const state = { mints: 0, reject: false, token: '' };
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
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            permissions: { repository_hooks: 'write' },
          },
          { status: 201 },
        );
      }
      if (!state.token || request.headers.get('authorization') !== `Bearer ${state.token}`)
        return new Response(null, { status: 401 });
      if (path === '/installation/repositories' && !searchParams.has('affiliation'))
        return Response.json({ total_count: 1, repositories: [repository] });
      if (path === `/repositories/${repository.id}`)
        return Response.json({ ...repository, permissions: { admin: false } });
      if (path === `/repos/${repository.full_name}/labels`) return Response.json([{ name: 'bug' }]);
      if (path === `/repos/${repository.full_name}/hooks`) {
        if (request.method === 'GET') return Response.json(hooks);
        if (request.method === 'POST') {
          hooks.push(await request.json());
          return Response.json({ id: hooks.length }, { status: 201 });
        }
      }
      if (path === `/repos/${repository.full_name}/hooks/1` && request.method === 'PATCH')
        return Response.json({ id: 1 });
      return new Response(null, { status: 404 });
    },
  });
  return { server, repository, hooks, state, installationId };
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
