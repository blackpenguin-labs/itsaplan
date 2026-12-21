import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCatalog } from '../selection';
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

afterAll(async () => {
  globalThis.fetch = original;
  await rm(dir, { recursive: true, force: true });
});

// `receipt` is a Python expression for what the wrapper writes to fd 3.
async function wrapper(name: string, receipt: string | null, exit = 0): Promise<string> {
  const path = join(dir, `${name}.py`);
  await writeFile(
    path,
    [
      'import json, os, sys',
      'if sys.argv[1] == "--chat-catalog":',
      '    print(json.dumps({"version":2, "agent":sys.argv[2], "default":{"model":"model-b","effort":None},"models":[{"id":"provider/model:{effort}","label":"A","efforts":["low","high"]},{"id":"model-b","label":"B","efforts":["high","max"]}]}))',
      '    sys.exit(0)',
      'selection = json.loads(os.environ["ITSAPLAN_SELECTION"])',
      'message = int(os.environ["ITSAPLAN_MESSAGE_ID"])',
      'if selection["version"] == 2:',
      '    assert sys.argv[1:] == ["--chat-selection-v2", selection["agent"]]',
      '    assert selection.pop("message") == message',
      'else: assert sys.argv[1:] == ["--chat-selection-v1"]',
      'effort = selection.get("effort")',
      'model = selection.get("model", "model-b").replace("{effort}", effort or "")',
      receipt === null ? '' : `os.write(3, json.dumps(${receipt}).encode())`,
      'print("Answer")',
      `sys.exit(${exit})`,
    ].join('\n'),
  );
  return path;
}

const ack =
  '{"messageId": message, "version": 2, "agent": "agent-a", "mode": selection["mode"], "model": model, "effort": effort}';

function config(selectionWrapper: string): RunnerConfig {
  return {
    name: 'agent-a',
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
  version: 2,
  agent: 'agent-a',
  mode: 'exact',
  model: 'provider/model:{effort}',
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
          version: 2,
          agent: 'agent-a',
          mode: 'exact',
          model: 'provider/model:high',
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
      message({ version: 2, agent: 'agent-a', mode: 'reset' }),
      new AbortController(),
    );
    expect(requests.at(-1)?.body).toMatchObject({ status: 'success' });
  });

  it('keeps v1 wrapper calls compatible', async () => {
    record();
    const cfg = config(await wrapper('legacy', ack.replace('"version": 2', '"version": 1')));
    await answer(cfg, new Client(cfg), message({ ...exact, version: 1 }), new AbortController());
  });

  it('rejects a reset receipt with an effort the default leaves unset', async () => {
    record();
    const cfg = config(await wrapper('wrong-reset', ack.replace('effort}', '"high"}')));
    await expect(
      answer(
        cfg,
        new Client(cfg),
        message({ version: 2, agent: 'agent-a', mode: 'reset' }),
        new AbortController(),
      ),
    ).rejects.toThrow('Invalid selection receipt');
  });

  for (const timeout of [false, true]) {
    it(`releases the slot with a detached receipt pipe after ${timeout ? 'timeout' : 'exit'}`, async () => {
      const requests = record();
      const path = await wrapper('descendant', ack);
      await writeFile(
        path,
        (await Bun.file(path).text()).replace(
          'print("Answer")',
          [
            'import subprocess',
            'subprocess.Popen([sys.executable, "-c", "import time; time.sleep(3)"], pass_fds=(3,), start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
            timeout ? 'import time; time.sleep(3)' : '',
          ].join('\n'),
        ),
      );
      const cfg = { ...config(path), timeoutMs: timeout ? 300 : 1000 };
      await answer(cfg, new Client(cfg), message(), new AbortController());
      expect(requests.at(-1)?.body).toMatchObject({ status: timeout ? 'failed' : 'success' });
    }, 2000);
  }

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
    await new Client(config(await wrapper('selected', ack))).claimChat();
    await new Client({ ...config(''), selectionWrapper: undefined }).claimChat();
    expect(sent).toEqual(['selection-v2', null]);
  });

  it('caches a catalog until refresh and stops advertising a failed refresh', async () => {
    const path = await wrapper('cached', ack);
    const client = new Client(config(path));
    const sent = claims(null, { message: null });
    await client.claimChat();
    await writeFile(path, 'raise SystemExit(2)');
    await client.claimChat();
    await client.chatHeartbeat(1);
    await client.refreshCatalog();
    await client.claimChat();
    expect(sent).toEqual(['selection-v2', 'selection-v2', 'selection-v2', null]);
  });

  it('takes a selected turn only when the server confirms the protocol', async () => {
    const turn = { message: message() };
    claims('selection-v2', turn);
    expect(await new Client(config(await wrapper('selected', ack))).claimChat()).toEqual(
      turn.message,
    );
    claims(null, turn);
    await expect(new Client(config(await wrapper('selected', ack))).claimChat()).rejects.toThrow(
      'Incomplete chat selection',
    );
  });
});

describe('catalog discovery', () => {
  it('uses the chat environment and refuses bad output', async () => {
    const path = await wrapper('catalog', ack);
    const cfg = { ...config(path), env: { PATH: dir + ':' + process.env.PATH } };
    const source = await Bun.file(path).text();
    await writeFile(
      path,
      source.replace(
        'if sys.argv',
        'assert os.environ["PATH"].startswith(' + JSON.stringify(dir) + ')\nif sys.argv',
      ),
    );
    expect((await readCatalog(cfg, 'agent-a-second'))?.agent).toBe('agent-a-second');
    for (const bad of [
      source.replace('sys.argv[2]', '"another"'),
      source.replace('model-b', 'missing'),
      source.replace('"max"', '"unknown"'),
      source.replace('"A"', '"é"*9000'),
      source.replace('sys.exit(0)', 'sys.exit(2)'),
      'print("bad")',
    ]) {
      await writeFile(path, bad);
      expect(await readCatalog(cfg, 'agent-a')).toBeUndefined();
    }
  });
});

describe('selection wrapper config', () => {
  async function load(fields: Record<string, unknown>) {
    const path = join(dir, 'itsaplan-runner.json');
    await writeFile(path, JSON.stringify({ url: 'http://plan.test', apiKey: 'key-a', ...fields }));
    return loadConfig(path, {});
  }

  it('reads an absolute wrapper path for an agent that polls with a command', async () => {
    const [cfg] = await load({
      name: 'agent-a-second',
      command: 'agent-a',
      selectionWrapper: '/opt/wrapper.py',
    });
    expect(cfg.name).toBe('agent-a-second');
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
