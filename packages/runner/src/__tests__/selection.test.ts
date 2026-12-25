import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from 'bun:test';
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

afterEach(() => {
  globalThis.fetch = original;
  setSystemTime();
});

afterAll(async () => {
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

async function pollingClient(cfg: RunnerConfig) {
  const client = new Client(cfg);
  await client.claimChat();
  return client;
}

function record(): Request[] {
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    if (new Headers(init?.headers).get('x-chat-agent') === 'discover')
      return Response.json({ message: null }, { headers: { 'x-chat-agent': exact.agent } });
    if (new URL(String(input)).pathname === '/agent-chats/claim')
      return Response.json({ message: null });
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
    await answer(cfg, await pollingClient(cfg), message(), new AbortController());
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
      await pollingClient(cfg),
      message({ version: 2, agent: 'agent-a', mode: 'reset' }),
      new AbortController(),
    );
    expect(requests.at(-1)?.body).toMatchObject({ status: 'success' });
  });

  it('keeps v1 wrapper calls compatible', async () => {
    record();
    const cfg = config(await wrapper('legacy', ack.replace('"version": 2', '"version": 1')));
    await answer(
      cfg,
      await pollingClient(cfg),
      message({ ...exact, version: 1 }),
      new AbortController(),
    );
  });

  it('rejects a reset receipt with an effort the default leaves unset', async () => {
    record();
    const cfg = config(await wrapper('wrong-reset', ack.replace('effort}', '"high"}')));
    await expect(
      answer(
        cfg,
        await pollingClient(cfg),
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
      await answer(cfg, await pollingClient(cfg), message(), new AbortController());
      expect(requests.at(-1)?.body).toMatchObject({ status: timeout ? 'failed' : 'success' });
    }, 2000);
  }

  it('fails when the receipt does not match the selection', async () => {
    record();
    const cfg = config(await wrapper('mismatch', ack.replace('effort}', '"low"}')));
    await expect(
      answer(cfg, await pollingClient(cfg), message(), new AbortController()),
    ).rejects.toThrow('Invalid selection receipt');
  });

  it('fails when a successful wrapper wrote no receipt', async () => {
    record();
    const cfg = config(await wrapper('silent', null));
    await expect(
      answer(cfg, await pollingClient(cfg), message(), new AbortController()),
    ).rejects.toThrow('Missing selection receipt');
  });

  it('refuses a selection outside the catalog, a retry, or a runner without a wrapper', async () => {
    const requests = record();
    const cfg = config(await wrapper('unused', ack));
    const bad = [
      [cfg, message({ ...exact, agent: '-option' })],
      [cfg, message({ ...exact, model: 'model-a' })],
      [cfg, message({ ...exact, extra: true })],
      [cfg, message(exact, 2)],
      [{ ...cfg, selectionWrapper: undefined }, message()],
    ] as const;
    for (const [c, m] of bad) {
      await expect(answer(c, await pollingClient(c), m, new AbortController())).rejects.toThrow(
        'Unsupported chat selection',
      );
    }
    expect(requests).toEqual([]);
  });
});

describe('claiming chat turns with a selection wrapper', () => {
  function claims(header: string | null, body: unknown, username: string = exact.agent) {
    const sent: (string | null)[] = [];
    globalThis.fetch = (async (_input, init) => {
      const headers = new Headers(init?.headers);
      if (headers.get('x-chat-agent') === 'discover')
        return Response.json({ message: null }, { headers: { 'x-chat-agent': username } });
      sent.push(headers.get('x-chat-selection'));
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

  it('accepts a plain chat claim from a server without identity discovery', async () => {
    const turn = message();
    delete turn.selection;
    const requests: (string | null)[] = [];
    globalThis.fetch = (async (input, init) => {
      expect(new URL(String(input)).pathname).toBe('/agent-chats/claim');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-chat-selection')).toBeNull();
      expect(init?.body).toBeUndefined();
      requests.push(headers.get('x-chat-agent'));
      return Response.json({ message: turn });
    }) as typeof fetch;
    const client = new Client(config(await wrapper('old-server', ack)));
    expect(await client.claimChat()).toEqual(turn);
    expect(client.chatCatalog()).toBeUndefined();
    expect(requests).toEqual(['discover']);
  });

  it('sends a re-read catalog on a heartbeat while the chat slot is busy', async () => {
    const path = await wrapper('busy', ack);
    const source = await Bun.file(path).text();
    const sent: { path: string; catalog: unknown }[] = [];
    globalThis.fetch = (async (input, init) => {
      if (new Headers(init?.headers).get('x-chat-agent') === 'discover')
        return Response.json({ message: null }, { headers: { 'x-chat-agent': exact.agent } });
      sent.push({ path: new URL(String(input)).pathname, catalog: JSON.parse(String(init?.body)) });
      return Response.json({ message: null, canceled: false });
    }) as typeof fetch;
    const client = await pollingClient(config(path));
    await writeFile(path, source.replaceAll('model-b', 'model-c'));
    setSystemTime(new Date(Date.now() + 10 * 60_000));
    expect(await client.chatHeartbeat({ id: 7, attempts: 1, usageEvents: true })).toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      path: '/agent-chats/7/heartbeat',
      catalog: { attempt: 1, default: { model: 'model-c', effort: null } },
    });
  });

  it('runs a selected turn whose first heartbeat catalog is refused', async () => {
    const heartbeats: (string | null)[] = [];
    const results: unknown[] = [];
    globalThis.fetch = (async (input, init) => {
      const headers = new Headers(init?.headers);
      if (headers.get('x-chat-agent') === 'discover')
        return Response.json({ message: null }, { headers: { 'x-chat-agent': exact.agent } });
      const path = new URL(String(input)).pathname;
      if (path === '/agent-chats/claim') return Response.json({ message: null });
      if (path.endsWith('/result')) results.push(JSON.parse(String(init?.body)));
      if (path.endsWith('/heartbeat')) {
        heartbeats.push(headers.get('x-chat-selection'));
        // The agent was renamed on the server since the claim.
        if (headers.has('x-chat-selection'))
          return Response.json(
            { error: 'Invalid chat catalog', code: 'CHAT_CATALOG_REJECTED' },
            { status: 400 },
          );
      }
      return Response.json({ canceled: false });
    }) as typeof fetch;
    const cfg = config(await wrapper('renamed', ack));
    const client = await pollingClient(cfg);

    await answer(cfg, client, message(), new AbortController());

    expect(heartbeats).toEqual(['selection-v2', null]);
    expect(results).toEqual([expect.objectContaining({ status: 'success' })]);
    expect(client.chatCatalog()).toBeUndefined();
  });

  it('keeps the identity and the error on any other refused heartbeat', async () => {
    for (const body of ['{"error":"Bad attempt"}', 'Bad Request', 'null']) {
      let heartbeats = 0;
      globalThis.fetch = (async (input, init) => {
        if (new Headers(init?.headers).get('x-chat-agent') === 'discover')
          return Response.json({ message: null }, { headers: { 'x-chat-agent': exact.agent } });
        if (!new URL(String(input)).pathname.endsWith('/heartbeat'))
          return Response.json({ message: null });
        heartbeats++;
        return new Response(body, { status: 400 });
      }) as typeof fetch;
      const client = await pollingClient(config(await wrapper('refused', ack)));

      await expect(client.chatHeartbeat({ id: 7, attempts: 1 })).rejects.toThrow(body);

      expect(heartbeats).toBe(1);
      expect(client.chatCatalog()?.agent).toBe(exact.agent);
    }
  });

  it('uses the discovered username and keeps the log label', async () => {
    const cfg = { ...config(await wrapper('label', ack)), name: 'planner' };
    const sent = claims(null, { message: null }, 'agent-a-second');
    const client = await pollingClient(cfg);
    expect(client.chatCatalog()?.agent).toBe('agent-a-second');
    expect(cfg.name).toBe('planner');
    expect(sent).toEqual(['selection-v2']);
  });

  it('never invokes the wrapper for an unsafe discovered name', async () => {
    const path = await wrapper('unsafe', ack);
    const marker = join(dir, 'invoked');
    await writeFile(path, 'open(' + JSON.stringify(marker) + ', "w").close()');
    for (const username of ['-option', 'two words', 'a/b', 'a'.repeat(65)]) {
      const sent = claims(null, { message: null }, username);
      await pollingClient(config(path));
      expect(sent).toEqual([null]);
    }
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  it('retries the first failure after one minute and keeps a good catalog through two failures', async () => {
    const path = await wrapper('cached', ack);
    const good = await Bun.file(path).text();
    const fail = 'raise SystemExit(2)';
    const sent = claims(null, { message: null });
    const start = Date.now();
    const minute = (n: number) => setSystemTime(new Date(start + n * 60_000));
    minute(0);
    await writeFile(path, fail);
    const client = await pollingClient(config(path));
    await writeFile(path, good);
    await client.claimChat();
    minute(1);
    await client.claimChat();
    expect(sent).toEqual([null, null, 'selection-v2']);

    await writeFile(path, fail);
    for (const n of [10, 11, 12]) {
      minute(n);
      await client.chatHeartbeat({ id: 1, attempts: 1 });
      expect(sent.at(-1)).toBe('selection-v2');
    }
    minute(13);
    await client.claimChat();
    expect(sent.at(-1)).toBeNull();
    await writeFile(path, good);
    minute(14);
    await client.claimChat();
    expect(sent.at(-1)).toBe('selection-v2');
  });

  it('withdraws an intentionally empty catalog immediately', async () => {
    const path = await wrapper('empty', ack);
    const sent = claims(null, { message: null });
    const client = await pollingClient(config(path));
    await writeFile(
      path,
      'import sys, json\nprint(json.dumps(dict(version=2,agent=sys.argv[2],default=dict(model=None,effort=None),models=[])))',
    );
    setSystemTime(new Date(Date.now() + 11 * 60_000));
    await client.claimChat();
    expect(sent).toEqual(['selection-v2', null]);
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
