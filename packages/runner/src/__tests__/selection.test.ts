import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answer } from '../chat';
import { Client, type ChatMessage } from '../client';
import { loadConfig, type RunnerConfig } from '../config';

// A selected chat turn runs the operator's selection wrapper, which reports on fd 3 the
// model and effort it applied. These fake wrappers stand in for it.

let dir: string;
const original = globalThis.fetch;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'itsaplan-selection-'));
});

afterAll(() => {
  globalThis.fetch = original;
});

// `receipt` is a Python expression for what the wrapper writes to fd 3.
async function wrapper(name: string, receipt: string | null, exit = 0): Promise<string> {
  const path = join(dir, `${name}.py`);
  await writeFile(
    path,
    [
      'import json, os, sys',
      'selection = json.loads(os.environ["ITSAPLAN_SELECTION"])',
      'message = int(os.environ["ITSAPLAN_MESSAGE_ID"])',
      'model = selection.get("model", "gpt-6.2-sol")',
      'effort = selection.get("effort", "medium")',
      receipt === null ? '' : `os.write(3, json.dumps(${receipt}).encode())`,
      'print("Answer")',
      `sys.exit(${exit})`,
    ].join('\n'),
  );
  return path;
}

const ack =
  '{"messageId": message, "version": 1, "agent": "codex", "mode": selection["mode"], "model": model, "effort": effort}';

function config(selectionWrapper: string): RunnerConfig {
  return {
    name: '',
    url: 'http://plan.test',
    apiKey: 'test',
    command: 'echo unused',
    selectionWrapper,
    args: [],
    env: {},
    concurrency: 1,
    pollIntervalMs: 1000,
    timeoutMs: 10_000,
    outputFormat: 'text',
  };
}

const exact = {
  version: 1,
  agent: 'codex',
  mode: 'exact',
  model: 'gpt-6.3-astra',
  effort: 'high',
} as const;

function message(selection: unknown = exact, attempts = 1): ChatMessage {
  return {
    id: 7,
    threadId: 't',
    prompt: 'Hello',
    systemPrompt: '',
    sessionId: null,
    attempts,
    selection: selection as ChatMessage['selection'],
  };
}

type Request = { path: string; body: Record<string, unknown> | undefined };

function record(): Request[] {
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    requests.push({
      path: new URL(String(input)).pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json({ canceled: false });
  }) as typeof fetch;
  return requests;
}

describe('a chat answer with a selection', () => {
  it('runs the wrapper and reports its receipt on its own before the result', async () => {
    const requests = record();
    const cfg = config(await wrapper('exact', ack));
    await answer(cfg, new Client(cfg), message(), new AbortController());
    const receipts = requests.filter((r) =>
      (r.body?.events as { type: string }[] | undefined)?.some((e) => e.type === 'CUSTOM'),
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0].body?.events).toEqual([
      {
        type: 'CUSTOM',
        name: 'selection-applied',
        value: {
          messageId: 7,
          version: 1,
          agent: 'codex',
          mode: 'exact',
          model: 'gpt-6.3-astra',
          effort: 'high',
        },
      },
    ]);
    expect(requests[0].path).toBe('/agent-chats/7/heartbeat');
    expect(requests.at(-1)).toMatchObject({
      path: '/agent-chats/7/result',
      body: { status: 'success' },
    });
    expect(requests.indexOf(receipts[0])).toBeLessThan(requests.length - 1);
  });

  it('accepts the default the wrapper applied for a reset', async () => {
    const requests = record();
    const cfg = config(await wrapper('reset', ack));
    await answer(
      cfg,
      new Client(cfg),
      message({ version: 1, agent: 'codex', mode: 'reset' }),
      new AbortController(),
    );
    expect(requests.at(-1)?.body).toMatchObject({ status: 'success' });
  });

  it('fails when the receipt does not match the selection', async () => {
    record();
    const cfg = config(await wrapper('mismatch', ack.replace('effort}', '"low"}')));
    await expect(answer(cfg, new Client(cfg), message(), new AbortController())).rejects.toThrow(
      'Invalid selection receipt',
    );
  });

  it('fails when a successful wrapper wrote no receipt', async () => {
    record();
    const cfg = config(await wrapper('silent', null));
    await expect(answer(cfg, new Client(cfg), message(), new AbortController())).rejects.toThrow(
      'Missing selection receipt',
    );
  });

  it('refuses a selection outside the catalog, a retry, or a runner without a wrapper', async () => {
    const requests = record();
    const cfg = config(await wrapper('unused', ack));
    const bad = [
      [cfg, message({ ...exact, model: 'model-a' })],
      [cfg, message({ ...exact, extra: true })],
      [cfg, message(exact, 2)],
      [{ ...cfg, selectionWrapper: undefined }, message()],
    ] as const;
    for (const [c, m] of bad) {
      await expect(answer(c, new Client(c), m, new AbortController())).rejects.toThrow(
        'Unsupported chat selection',
      );
    }
    expect(requests).toEqual([]);
  });
});

describe('claiming chat turns with a selection wrapper', () => {
  function claims(header: string | null, body: unknown) {
    const sent: (string | null)[] = [];
    globalThis.fetch = (async (_input, init) => {
      sent.push(new Headers(init?.headers).get('x-chat-selection'));
      return Response.json(body, { headers: header ? { 'x-chat-selection': header } : {} });
    }) as typeof fetch;
    return sent;
  }

  it('advertises the protocol only when a wrapper is configured', async () => {
    const sent = claims(null, { message: null });
    await new Client(config('/opt/wrapper.py')).claimChat();
    await new Client({ ...config(''), selectionWrapper: undefined }).claimChat();
    expect(sent).toEqual(['codex-v1', null]);
  });

  it('takes a selected turn only when the server confirms the protocol', async () => {
    const turn = { message: message() };
    claims('codex-v1', turn);
    expect(await new Client(config('/opt/wrapper.py')).claimChat()).toEqual(turn.message);
    claims(null, turn);
    await expect(new Client(config('/opt/wrapper.py')).claimChat()).rejects.toThrow(
      'Incomplete chat selection',
    );
  });
});

describe('selection wrapper config', () => {
  async function load(fields: Record<string, unknown>) {
    const path = join(dir, 'itsaplan-runner.json');
    await writeFile(path, JSON.stringify({ url: 'http://plan.test', apiKey: 'key-a', ...fields }));
    return loadConfig(path, {});
  }

  it('reads an absolute wrapper path for an agent that polls with a command', async () => {
    const [cfg] = await load({ command: 'agent-a', selectionWrapper: '/opt/wrapper.py' });
    expect(cfg.selectionWrapper).toBe('/opt/wrapper.py');
  });

  it('refuses a relative path, a preset without a command, or a listening agent', async () => {
    for (const fields of [
      { command: 'agent-a', selectionWrapper: 'wrapper.py' },
      { agent: 'codex', selectionWrapper: '/opt/wrapper.py' },
      { command: 'agent-a', listen: 8080, signingSecret: 's', selectionWrapper: '/opt/wrapper.py' },
    ]) {
      await expect(load(fields)).rejects.toThrow('selectionWrapper requires');
    }
  });
});
