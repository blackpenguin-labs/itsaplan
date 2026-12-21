// Run separately from the other database suites with bun test --env-file=.env.test tests/chat-selection.test.ts
import '../apps/api/src/__tests__/preload';
import { expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, authedApi, createProject } from '../apps/api/src/__tests__/helpers/app';
import { createAgent } from '../apps/api/src/__tests__/helpers/agents';
import { signUpTestUser } from '../apps/api/src/__tests__/helpers/auth';
import { resetDb } from '../apps/api/src/__tests__/helpers/db';
import { setTestJobSettings } from '../apps/api/src/__tests__/helpers/jobs';
import { Client } from '../packages/runner/src/client';
import { answer } from '../packages/runner/src/chat';
import { listHomeChatAgents } from '../apps/web/src/lib/api/endpoints/agents';
import { streamAiAgentChat } from '../apps/web/src/lib/api/endpoints/agentChat';
import { renderChatSelection } from '../apps/web/test/renderChatSelection';

const wrapper = `
import json, os, sys
flag, agent = sys.argv[1:]
model, efforts, default = json.loads(os.environ["FIXTURE"])
if flag == "--chat-catalog":
    print(json.dumps(dict(version=2, agent=agent, default=default, models=[
        dict(id=model, label="Demo " + agent, efforts=efforts)
    ])))
    sys.exit(0)
assert flag == "--chat-selection-v2"
s = json.loads(os.environ["ITSAPLAN_SELECTION"])
assert s["version"] == 2 and s["agent"] == agent
assert s.pop("message") == int(os.environ["ITSAPLAN_MESSAGE_ID"])
assert "Question" in sys.stdin.read()
if s["mode"] == "reset":
    s.update(default)
else:
    assert s["model"] == model and s["effort"] in efforts
if s["model"] and s["effort"]:
    s["model"] = s["model"].replace("{effort}", s["effort"])
s["messageId"] = int(os.environ["ITSAPLAN_MESSAGE_ID"])
os.write(3, json.dumps(s).encode())
print(os.environ["OUTPUT"])
`;

const outputs = {
  'codex-jsonl': {
    type: 'item.completed',
    item: { id: 'item', type: 'agent_message', text: 'Answer' },
  },
  'claude-stream-json': {
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Answer' } },
  },
  'antigravity-stream-json': {
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'Answer',
    },
  },
  'opencode-json': { type: 'message.part.updated', part: { type: 'text', text: 'Answer' } },
  'copilot-json': {
    type: 'assistant.message_delta',
    data: { messageId: 'm', deltaContent: 'Answer' },
  },
};

const fixtures = [
  ['agent-a', 'codex-jsonl', 'model-a', ['low', 'medium', 'high', 'xhigh'], 'medium'],
  ['agent-b', 'claude-stream-json', 'provider/model-b', ['low', 'high', 'max'], null],
  ['agent-c', 'antigravity-stream-json', 'model-c-{effort}', ['low', 'high'], 'high'],
  ['agent-d', 'opencode-json', 'model:d', ['high', 'max'], null],
  ['agent-e', 'copilot-json', 'provider/model:e', ['medium', 'high'], 'medium'],
  ['agent-a-second', 'codex-jsonl', 'model-f', ['low', 'xhigh'], 'low'],
] as const;

it('takes six wrapper catalogs through the authenticated poll, web picker and answer stream', async () => {
  await resetDb();
  await setTestJobSettings({ agentChat: { claimWaitMs: 50, claimPollMs: 10 } });
  const { cookie } = await signUpTestUser();
  const api = authedApi(cookie);
  await createProject(api, { key: 'DEMO', name: 'Demo' });
  const dir = await mkdtemp(join(tmpdir(), 'chat-selection-'));
  const selectionWrapper = join(dir, 'wrapper.py');
  const original = globalThis.fetch;
  try {
    await Bun.write(selectionWrapper, wrapper);
    globalThis.fetch = (async (url, init) => {
      const request = new Request(url, init);
      if (!request.headers.has('x-api-key')) request.headers.set('cookie', cookie);
      return app.handle(request);
    }) as typeof fetch;
    for (const [name, outputFormat, model, efforts, effort] of fixtures) {
      const created = await createAgent(api, 'DEMO', { username: name, name, kind: 'external' });
      const defaults = { model, effort };
      const config = {
        name: name === 'agent-b' ? '' : 'planner',
        url: 'https://example.com',
        apiKey: created.data!.apiKey!,
        command: 'exit 1',
        selectionWrapper,
        args: [],
        env: {
          OUTPUT: JSON.stringify(outputs[outputFormat]),
          FIXTURE: JSON.stringify([model, efforts, defaults]),
        },
        concurrency: 1,
        pollIntervalMs: 1000,
        timeoutMs: 3000,
        outputFormat,
      };
      const client = new Client(config);
      expect(await client.claimChat()).toBeNull();
      const agent = (await listHomeChatAgents()).find((a) => a.username === name)!;
      expect(renderChatSelection(agent)).toContain('Demo ' + name);
      const option = agent.chatSelection!.models[0];
      const choices = [
        {
          version: 2,
          agent: name,
          mode: 'exact',
          model: option.id,
          effort: option.efforts.at(-1)!,
        },
        { version: 2, agent: name, mode: 'reset' },
      ] as const;
      for (const selection of choices) {
        expect(renderChatSelection(agent, selection)).toContain('Demo ' + name);
        const stream = streamAiAgentChat(null, agent.id, {
          prompt: 'Question',
          selection,
          defaults: agent.chatSelection!.default,
        });
        expect((await stream.next()).value).toMatchObject({ type: 'thread' });
        const message = await client.claimChat();
        expect(message?.selection).toEqual(selection);
        await answer(config, client, message!, new AbortController());
        const applied = selection.mode === 'exact' ? selection.effort : effort;
        const events = await Array.fromAsync(stream);
        expect(events).toContainEqual({
          type: 'applied',
          value: { model: model.replace('{effort}', applied ?? ''), effort: applied },
        });
        expect(events).toContainEqual({ type: 'text', value: 'Answer' });
        expect(events.at(-1)).toMatchObject({ type: 'done' });
      }
    }
  } finally {
    globalThis.fetch = original;
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
