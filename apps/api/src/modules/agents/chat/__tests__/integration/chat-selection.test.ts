import { describe, it, expect, beforeEach } from 'bun:test';
import { db, agentChatCatalog, agentChatMessage, aiAgent } from '@repo/db';
import { eq, sql } from 'drizzle-orm';
import { app, apiKeyApi, authedApi, type Api, createProject } from '#tests/helpers/app';
import { signUpTestUser } from '#tests/helpers/auth';
import { resetDb } from '#tests/helpers/db';
import { createAgent } from '#tests/helpers/agents';
import { setTestJobSettings } from '#tests/helpers/jobs';
import { getRunnerAgent } from '../../../runner/service';
import { advertise, renewCatalog } from '../../selection';

// A member may pick the model and effort for one chat turn. Only a runner that advertised
// the selection protocol on its authenticated claim gets such a turn, and the turn only
// completes after the runner acknowledged what its wrapper applied.

const exact = {
  version: 2,
  agent: 'agent-a',
  mode: 'exact',
  model: 'provider/model:one',
  effort: 'high',
} as const;

const catalog = {
  version: 2,
  agent: exact.agent,
  default: { model: exact.model, effort: null },
  models: [
    { id: exact.model, label: 'Model A', efforts: ['low', 'high'] },
    { id: 'model-b', label: 'Model B', efforts: ['max'] },
  ],
};

async function setup(username = 'agent-a') {
  const owner = await signUpTestUser({ name: 'Owner' });
  const asOwner = authedApi(owner.cookie);
  await createProject(asOwner, { key: 'MKT', name: 'Marketing' });
  const created = await createAgent(asOwner, 'MKT', {
    name: 'Coder',
    username,
    kind: 'external',
  });
  const apiKey = created.data!.apiKey!;
  return { asOwner, agent: created.data!.agent, apiKey, asRunner: apiKeyApi(apiKey) };
}

function sendSelected(api: Api, agentId: number, selection: unknown) {
  return api
    .projects({ projectKey: 'MKT' })
    ['ai-agents']({ agentId })
    .chat.selected.post({ prompt: 'Status?', selection });
}

// The protocol travels in headers, which the claim's typed client does not hand back.
async function claim(apiKey: string, protocol?: string, value: unknown = catalog) {
  const res = await app.handle(
    new Request('http://localhost/agent-chats/claim', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        ...(protocol && { 'x-chat-selection': protocol, 'content-type': 'application/json' }),
      },
      body: protocol ? JSON.stringify(value) : undefined,
    }),
  );
  const body = (await res.json()) as {
    code?: string;
    message: { id: number; selection?: unknown } | null;
  };
  return {
    status: res.status,
    header: res.headers.get('x-chat-selection'),
    ...(body.code && { code: body.code }),
    message: body.message,
  };
}

const receipt = (messageId: number, patch: Record<string, unknown> = {}) => ({
  type: 'CUSTOM' as const,
  name: 'selection-applied' as const,
  value: {
    messageId,
    version: 2,
    agent: 'agent-a',
    mode: 'exact',
    model: 'provider/model:one',
    effort: 'high',
    ...patch,
  },
});

async function duringRename<T>(agentId: number, run: () => Promise<T>): Promise<T> {
  let settled = false;
  let pending: Promise<T> | undefined;
  try {
    await db.transaction(async (tx) => {
      await tx.update(aiAgent).set({ username: 'agent-b' }).where(eq(aiAgent.id, agentId));
      pending = run();
      pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (let n = 0; ; n++) {
        if (settled) throw new Error('Expected advertise to wait on the agent lock');
        const [row] = await tx.execute(sql`
          SELECT pid FROM pg_locks WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `);
        if (row) break;
        if (n === 200) throw new Error('Expected advertise to wait on the agent lock');
        await Bun.sleep(10);
      }
    });
  } catch (error) {
    await pending?.catch(() => {});
    throw error;
  }
  return pending!;
}

describe('chat selection', () => {
  beforeEach(async () => {
    await resetDb();
    await setTestJobSettings({ agentChat: { claimWaitMs: 50, claimPollMs: 10 } });
  });

  it('refuses a selection while no capable runner has advertised', async () => {
    const { asOwner, agent } = await setup();
    const res = await sendSelected(asOwner, agent.id, exact);
    expect(res.status).toBe(409);
  });

  it('accepts v1 selections against the advertised catalog', async () => {
    const { apiKey, asOwner, agent, asRunner } = await setup();
    await claim(apiKey, 'selection-v2');
    const selection = { ...exact, version: 1 };
    const sent = await sendSelected(asOwner, agent.id, selection);
    const id = sent.data!.messageId;
    const turn = await claim(apiKey, 'selection-v2');
    expect(turn.header).toBe('codex-v1');
    expect(turn.message?.selection).toEqual(selection);
    expect(
      (
        await asRunner['agent-chats']({ messageId: id }).events.post({
          events: [receipt(id, selection)],
        })
      ).status,
    ).toBe(200);
  });

  it('withdraws the picker for an empty catalog without disabling plain chat', async () => {
    const { apiKey, asOwner, agent } = await setup();
    await claim(apiKey, 'selection-v2');
    expect((await claim(apiKey, 'selection-v2', { ...catalog, models: [] })).status).toBe(200);
    expect((await asOwner['ai-agents'].get()).data![0].chatSelection).toBeNull();
    const endpoint = asOwner['ai-agents']({ agentId: agent.id }).chat;
    expect((await endpoint.selected.post({ selection: exact, prompt: 'Hello' })).status).toBe(409);
    expect(await db.select().from(agentChatMessage)).toHaveLength(0);
    const plain = await endpoint.post({ prompt: 'Hello' });
    expect((await claim(apiKey)).message?.id).toBe(plain.data!.messageId);
  });

  it('refuses a selection outside the catalog with 400', async () => {
    const { asOwner, agent, apiKey } = await setup();
    await claim(apiKey, 'selection-v2');
    for (const selection of [
      { ...exact, effort: 'medium' },
      { ...exact, model: 'model-a' },
      { ...exact, effort: 'max' },
      { ...exact, extra: true },
      { version: 2, agent: 'agent-a', mode: 'reset', model: 'provider/model:one' },
    ]) {
      expect((await sendSelected(asOwner, agent.id, selection)).status).toBe(400);
    }
    expect(await db.select().from(agentChatMessage)).toHaveLength(0);
  });

  it('rejects malformed, oversized and unauthenticated advertisements without queueing work', async () => {
    const { apiKey, asOwner, agent } = await setup();
    expect((await claim('', 'selection-v2')).status).toBe(401);
    for (const invalid of [
      { ...catalog, version: 1 },
      { ...catalog, default: { model: 'missing', effort: null } },
      { ...catalog, agent: 'agent-a-second' },
      { ...catalog, models: [...catalog.models, catalog.models[0]] },
      { ...catalog, models: [{ ...catalog.models[0], label: 'é'.repeat(8500) }] },
      { ...catalog, extra: true },
      { ...catalog, models: [null] },
    ])
      expect(await claim(apiKey, 'selection-v2', invalid)).toMatchObject({
        status: 400,
        code: 'CHAT_CATALOG_REJECTED',
      });
    expect((await sendSelected(asOwner, agent.id, exact)).status).toBe(409);
    expect(await db.select().from(agentChatMessage)).toHaveLength(0);
  });

  it('publishes the current catalog from an active chat heartbeat', async () => {
    const { apiKey, asOwner, agent } = await setup();
    await claim(apiKey, 'selection-v2');
    const home = async () => (await asOwner['ai-agents'].get()).data![0].chatSelection;
    expect(await home()).toEqual({ default: catalog.default, models: catalog.models });
    const team = await asOwner.teams({ teamId: agent.teamId })['ai-agents'].get();
    expect(team.data![0].chatSelection).toEqual(await home());
    const sent = await sendSelected(asOwner, agent.id, exact);
    await claim(apiKey, 'selection-v2');
    await db.update(agentChatCatalog).set({ expiresAt: new Date(0) });
    expect(await home()).toBeNull();
    expect((await sendSelected(asOwner, agent.id, exact)).status).toBe(409);
    expect(await db.select().from(agentChatMessage)).toHaveLength(2);
    const heartbeat = (body?: unknown) =>
      app.handle(
        new Request(`http://localhost/agent-chats/${sent.data!.messageId}/heartbeat`, {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'x-chat-selection': 'selection-v2',
            ...(body !== undefined && { 'content-type': 'application/json' }),
          },
          body: JSON.stringify(body),
        }),
      );
    expect((await heartbeat()).status).toBe(200);
    expect(await home()).toBeNull();
    const changed = {
      ...catalog,
      models: [catalog.models[1]],
      default: { model: 'model-b', effort: 'max' },
    };
    expect((await heartbeat({ ...changed, attempt: 2 })).status).toBe(404);
    expect(await home()).toBeNull();
    expect((await heartbeat({ ...changed, attempt: 1 })).status).toBe(200);
    expect(await home()).toEqual({ default: changed.default, models: changed.models });
    expect((await sendSelected(asOwner, agent.id, exact)).status).toBe(400);
    expect((await heartbeat({ ...changed, models: [] })).status).toBe(200);
    expect(await home()).toBeNull();
  });

  it('keeps the catalog through the bodiless heartbeats of an older runner', async () => {
    const { apiKey, asOwner, agent, asRunner } = await setup();
    await claim(apiKey, 'selection-v2');
    const sent = await sendSelected(asOwner, agent.id, exact);
    await claim(apiKey, 'selection-v2');
    const beat = asRunner['agent-chats']({ messageId: sent.data!.messageId }).heartbeat;
    const home = async () => (await asOwner['ai-agents'].get()).data![0].chatSelection;
    for (const body of [undefined, { attempt: 1 }]) {
      await db.update(agentChatCatalog).set({ expiresAt: new Date(Date.now() - 5_000) });
      expect((await beat.post(body)).status).toBe(200);
      expect(await home()).toEqual({ default: catalog.default, models: catalog.models });
    }
  });

  it('stops renewing a catalog stored before the agent was renamed', async () => {
    const { apiKey, asOwner, agent, asRunner } = await setup();
    await claim(apiKey, 'selection-v2');
    const sent = await sendSelected(asOwner, agent.id, exact);
    await claim(apiKey, 'selection-v2');
    const beat = asRunner['agent-chats']({ messageId: sent.data!.messageId }).heartbeat;
    const renamed = await asOwner
      .teams({ teamId: agent.teamId })
      ['ai-agents']({ agentId: agent.id })
      .patch({ username: 'agent-b' });
    expect(renamed.status).toBe(200);
    const expiresAt = new Date(Date.now() + 5_000);
    await db.update(agentChatCatalog).set({ expiresAt });

    expect((await beat.post()).status).toBe(200);

    expect((await db.select().from(agentChatCatalog))[0].expiresAt).toEqual(expiresAt);
  });

  it('skips renewal when the agent was renamed after the runner lookup', async () => {
    const { apiKey, asOwner, agent } = await setup();
    expect((await claim(apiKey, 'selection-v2')).status).toBe(200);
    const runner = await getRunnerAgent(agent.userId);
    expect(runner?.username).toBe(catalog.agent);

    const renamed = await asOwner
      .teams({ teamId: agent.teamId })
      ['ai-agents']({ agentId: agent.id })
      .patch({ username: 'agent-b' });
    expect(renamed.status).toBe(200);
    const expiresAt = new Date(Date.now() + 5_000);
    await db.update(agentChatCatalog).set({ expiresAt });

    await renewCatalog(runner!);

    expect((await db.select().from(agentChatCatalog))[0].expiresAt).toEqual(expiresAt);
  });

  it('rejects advertisement when the agent was renamed after the runner lookup', async () => {
    const { apiKey, asOwner, agent } = await setup();
    const runner = await getRunnerAgent(agent.userId);
    expect(runner?.username).toBe(catalog.agent);

    const renamed = await asOwner
      .teams({ teamId: agent.teamId })
      ['ai-agents']({ agentId: agent.id })
      .patch({ username: 'agent-b' });
    expect(renamed.status).toBe(200);

    await expect(advertise(runner!, 'selection-v2', catalog)).rejects.toMatchObject({
      status: 400,
      code: 'CHAT_CATALOG_REJECTED',
    });
    expect(await db.select().from(agentChatCatalog)).toHaveLength(0);

    const current = { ...catalog, agent: 'agent-b' };
    expect((await claim(apiKey, 'selection-v2', current)).status).toBe(200);

    await expect(advertise(runner!, 'selection-v2', catalog)).rejects.toMatchObject({
      status: 400,
      code: 'CHAT_CATALOG_REJECTED',
    });
    expect((await db.select().from(agentChatCatalog))[0].catalog).toEqual(current);
    expect((await asOwner['ai-agents'].get()).data![0].chatSelection).toEqual({
      default: current.default,
      models: current.models,
    });
  });

  for (const [protocol, version] of [
    [null, 0],
    ['codex-v1', 1],
  ] as const) {
    it(`keeps a newer catalog when a stale ${protocol ?? 'plain'} claim runs after a rename`, async () => {
      const { apiKey, asOwner, agent } = await setup();
      const runner = await getRunnerAgent(agent.userId);
      expect(runner?.username).toBe(catalog.agent);

      const renamed = await asOwner
        .teams({ teamId: agent.teamId })
        ['ai-agents']({ agentId: agent.id })
        .patch({ username: 'agent-b' });
      expect(renamed.status).toBe(200);

      const current = { ...catalog, agent: 'agent-b' };
      expect((await claim(apiKey, 'selection-v2', current)).status).toBe(200);

      expect(await advertise(runner!, protocol, null)).toEqual({ version });
      expect((await db.select().from(agentChatCatalog))[0].catalog).toEqual(current);
      expect((await asOwner['ai-agents'].get()).data![0].chatSelection).toEqual({
        default: current.default,
        models: current.models,
      });
    });
  }

  it('waits on the agent row lock before rejecting a concurrent v2 advertisement', async () => {
    const { agent } = await setup();
    const runner = await getRunnerAgent(agent.userId);
    expect(runner?.username).toBe(catalog.agent);

    await expect(
      duringRename(agent.id, () => advertise(runner!, 'selection-v2', catalog)),
    ).rejects.toMatchObject({
      status: 400,
      code: 'CHAT_CATALOG_REJECTED',
    });
    expect(await db.select().from(agentChatCatalog)).toHaveLength(0);
  });

  for (const [protocol, version] of [
    [null, 0],
    ['codex-v1', 1],
  ] as const) {
    it(`waits on the agent row lock before skipping a concurrent ${protocol ?? 'plain'} delete`, async () => {
      const { apiKey, agent } = await setup();
      expect((await claim(apiKey, 'selection-v2')).status).toBe(200);
      const runner = await getRunnerAgent(agent.userId);
      expect(runner?.username).toBe(catalog.agent);

      expect(await duringRename(agent.id, () => advertise(runner!, protocol, null))).toEqual({
        version,
      });
      expect(await db.select().from(agentChatCatalog)).toHaveLength(1);
    });
  }

  it('fails a queued turn before execution if the runner no longer offers the choice', async () => {
    const { apiKey, asOwner, agent } = await setup();
    for (const choice of [exact, { version: 2, agent: exact.agent, mode: 'reset' }]) {
      await claim(apiKey, 'selection-v2');
      const sent = await sendSelected(asOwner, agent.id, choice);
      const changed = {
        ...catalog,
        models: [catalog.models[1]],
        default: { model: 'model-b', effort: 'max' },
      };
      expect((await claim(apiKey, 'selection-v2', changed)).message).toBeNull();
      const events = await asOwner
        .projects({ projectKey: 'MKT' })
        ['ai-agents']({ agentId: agent.id })
        .chat({ messageId: sent.data!.messageId })
        .events.get();
      expect(events.data?.status).toBe('failed');
    }
  });

  it('binds a reset to the original nullable default', async () => {
    const { apiKey, asOwner, agent, asRunner } = await setup();
    await claim(apiKey, 'selection-v2');
    const reset = { version: 2, agent: exact.agent, mode: 'reset' };
    const sent = await asOwner['ai-agents']({ agentId: agent.id }).chat.selected.post({
      prompt: 'Hello',
      selection: reset,
    });
    const id = sent.data!.messageId;
    expect((await claim(apiKey, 'selection-v2')).message?.selection).toEqual(reset);
    await claim(apiKey, 'selection-v2', {
      ...catalog,
      default: { model: 'model-b', effort: 'max' },
    });
    const turn = asRunner['agent-chats']({ messageId: id });
    for (const patch of [{ effort: 'high' }, { model: 'model-b', effort: 'max' }]) {
      expect(
        (await turn.events.post({ events: [receipt(id, { ...reset, ...patch })] })).status,
      ).toBe(400);
    }
    expect(
      (await turn.events.post({ events: [receipt(id, { ...reset, effort: null })] })).status,
    ).toBe(200);
    expect((await turn.result.post({ status: 'success' })).status).toBe(204);
    const history = await asOwner['ai-agents']({ agentId: agent.id })
      .threads({ threadId: sent.data!.threadId })
      .messages.get();
    expect(history.data!.items.at(-1)?.applied).toEqual(catalog.default);
  });

  it('refuses a selection for another agent', async () => {
    const { asOwner, agent, apiKey } = await setup('agent-b');
    expect((await claim(apiKey, 'selection-v2')).status).toBe(400);
    await claim(apiKey, 'selection-v2', { ...catalog, agent: 'agent-b' });
    expect((await sendSelected(asOwner, agent.id, exact)).status).toBe(409);
  });

  for (const protocol of [undefined, 'codex-v1', 'selection-v2']) {
    it(`fails a queued v2 turn and releases its thread on a ${protocol ?? 'plain'} poll without models`, async () => {
      const { asOwner, agent, apiKey } = await setup();
      await claim(apiKey, 'selection-v2');
      const sent = await sendSelected(asOwner, agent.id, exact);
      const { messageId, threadId } = sent.data!;
      const chat = asOwner.projects({ projectKey: 'MKT' })['ai-agents']({ agentId: agent.id }).chat;
      const models = protocol === 'selection-v2' ? { ...catalog, models: [] } : null;
      expect(await claim(apiKey, protocol, models)).toEqual({
        status: 200,
        header: null,
        message: null,
      });
      expect((await chat({ messageId }).events.get()).data).toMatchObject({
        status: 'failed',
        error: 'The runner no longer offers the selected chat settings',
      });
      const next = await chat.post({ threadId, prompt: 'Next question' });
      const claimed = await claim(apiKey);
      expect(claimed.message?.id).toBe(next.data!.messageId);
      expect(claimed.message?.selection).toBeUndefined();
    });
  }

  it('completes the turn only after a matching receipt sent on its own', async () => {
    const { asOwner, agent, apiKey, asRunner } = await setup();
    await claim(apiKey, 'selection-v2');
    await sendSelected(asOwner, agent.id, exact);
    const { message, header } = await claim(apiKey, 'selection-v2');
    expect(header).toBe('selection-v2');
    expect(message?.selection).toEqual(exact);
    const turn = asRunner['agent-chats']({ messageId: message!.id });

    const mixed = await turn.events.post({
      events: [
        receipt(message!.id),
        { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'Hi' },
      ],
    });
    expect(mixed.status).toBe(400);
    const wrong = await turn.events.post({ events: [receipt(message!.id, { effort: 'low' })] });
    expect(wrong.status).toBe(400);

    const early = await turn.result.post({ status: 'success' });
    expect(early.status).toBe(404);

    expect((await turn.events.post({ events: [receipt(message!.id)] })).status).toBe(200);
    const duplicate = await turn.events.post({ events: [receipt(message!.id)] });
    expect(duplicate.status).toBe(400);
    const batch = {
      attempt: 1,
      offset: 0,
      events: [
        { type: 'TEXT_MESSAGE_CONTENT' as const, messageId: 'm1', delta: 'Hi' },
        {
          type: 'CUSTOM' as const,
          name: 'usage' as const,
          value: { inputTokens: 1, outputTokens: 1 },
        },
      ],
    };
    expect((await turn.events.post(batch)).status).toBe(200);
    expect((await turn.events.post(batch)).status).toBe(200);
    const [answer] = await db
      .select()
      .from(agentChatMessage)
      .where(eq(agentChatMessage.id, message!.id));
    expect(answer.content).toBe('Hi');
    const done = await turn.result.post({ status: 'success', attempt: 1 });
    expect(done.status).toBe(204);
  });
});
