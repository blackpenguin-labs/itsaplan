import { describe, it, expect, beforeEach } from 'bun:test';
import { app, apiKeyApi, authedApi, type Api, createProject } from '#tests/helpers/app';
import { signUpTestUser } from '#tests/helpers/auth';
import { resetDb } from '#tests/helpers/db';
import { createAgent } from '#tests/helpers/agents';
import { setTestJobSettings } from '#tests/helpers/jobs';

// A member may pick the model and effort for one chat turn. Only a runner that advertised
// the selection protocol on its authenticated claim gets such a turn, and the turn only
// completes after the runner acknowledged what its wrapper applied.

const exact = {
  version: 1,
  agent: 'codex',
  mode: 'exact',
  model: 'gpt-6.2-sol',
  effort: 'high',
} as const;

async function setup(username = 'codex') {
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
async function claim(apiKey: string, protocol?: string) {
  const res = await app.handle(
    new Request('http://localhost/agent-chats/claim', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, ...(protocol && { 'x-chat-selection': protocol }) },
    }),
  );
  const body = (await res.json()) as { message: { id: number; selection?: unknown } | null };
  return { header: res.headers.get('x-chat-selection'), message: body.message };
}

const receipt = (messageId: number, patch: Record<string, unknown> = {}) => ({
  type: 'CUSTOM' as const,
  name: 'selection-applied' as const,
  value: {
    messageId,
    version: 1,
    agent: 'codex',
    mode: 'exact',
    model: 'gpt-6.2-sol',
    effort: 'high',
    ...patch,
  },
});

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

  it('refuses a selection outside the catalog with 400', async () => {
    const { asOwner, agent, apiKey } = await setup();
    await claim(apiKey, 'codex-v1');
    for (const selection of [
      { ...exact, model: 'model-a' },
      { ...exact, effort: 'max' },
      { ...exact, extra: true },
      { version: 1, agent: 'codex', mode: 'reset', model: 'gpt-6.2-sol' },
    ]) {
      expect((await sendSelected(asOwner, agent.id, selection)).status).toBe(400);
    }
  });

  it('refuses a selection for another agent', async () => {
    const { asOwner, agent, apiKey } = await setup('agent-a');
    await claim(apiKey, 'codex-v1');
    expect((await sendSelected(asOwner, agent.id, exact)).status).toBe(409);
  });

  it('hands a selected turn only to a runner that advertises the protocol', async () => {
    const { asOwner, agent, apiKey } = await setup();
    await claim(apiKey, 'codex-v1');
    const sent = await sendSelected(asOwner, agent.id, exact);
    expect(sent.status).toBe(200);

    expect(await claim(apiKey)).toEqual({ header: null, message: null });
    const claimed = await claim(apiKey, 'codex-v1');
    expect(claimed.header).toBe('codex-v1');
    expect(claimed.message).toMatchObject({ id: sent.data!.messageId, selection: exact });
  });

  it('completes the turn only after a matching receipt sent on its own', async () => {
    const { asOwner, agent, apiKey, asRunner } = await setup();
    await claim(apiKey, 'codex-v1');
    await sendSelected(asOwner, agent.id, exact);
    const { message } = await claim(apiKey, 'codex-v1');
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
    const done = await turn.result.post({ status: 'success' });
    expect(done.status).toBe(204);
  });
});
