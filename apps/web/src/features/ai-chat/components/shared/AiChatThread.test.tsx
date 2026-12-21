import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import type { AiAgent } from '@/lib/api/endpoints/agents';
import aiChatDe from '../../../../../messages/de/aiChat.json';
import commonDe from '../../../../../messages/de/common.json';
import issueDe from '../../../../../messages/de/issue.json';
import aiChat from '../../../../../messages/en/aiChat.json';
import common from '../../../../../messages/en/common.json';
import issue from '../../../../../messages/en/issue.json';

const replacedGlobals = [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLInputElement',
  'Event',
  'CustomEvent',
  'NodeFilter',
  'MutationObserver',
  'getComputedStyle',
  'ResizeObserver',
  'sessionStorage',
  'fetch',
  'IS_REACT_ACT_ENVIRONMENT',
] as const;

const agent = { id: 1, name: 'Developer', kind: 'internal', memoryEnabled: true } as AiAgent;
const selectionKeyFor = (projectKey: string | null) =>
  'chatSelection:' + JSON.stringify([projectKey, 1, 1, 'codex', 'kept']);
const selectionKey = selectionKeyFor(null);
const exactChoice = {
  version: 1,
  agent: 'codex',
  mode: 'exact',
  model: 'gpt-6.3-astra',
  effort: 'high',
};

let dom: JSDOM;
let root: Root;
let client: QueryClient;
let missing: string[];
let sent: number;
let requests: string[];
let posts: unknown[];
let answer: (url: string, init?: RequestInit) => Response;
let originals: Map<string, PropertyDescriptor | undefined>;

type Conversation = {
  projectKey?: string | null;
  threadId?: string | null;
  cliSessionId?: string | null;
  contextTokens?: number | null;
};

async function renderThread({
  projectKey = 'demo',
  threadId = 'kept',
  prompt = null,
  chatAgent = agent,
  locale = 'en',
  cliSessionId = threadId && 'session-a',
  contextTokens,
}: Conversation & { prompt?: string | null; chatAgent?: AiAgent; locale?: 'en' | 'de' } = {}) {
  const { AiChatThread } = await import('./AiChatThread');
  const { ChatPanelAgentSwitcher } = await import('../panel/ChatPanelAgentSwitcher');
  const messages =
    locale === 'en'
      ? { aiChat, common, issue }
      : { aiChat: aiChatDe, common: commonDe, issue: issueDe };
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messages}>
          <AiChatThread
            projectKey={projectKey}
            agent={chatAgent}
            threadId={threadId}
            prompt={prompt}
            onPromptSent={() => sent++}
            onThreadCreated={() => {}}
            onThreadMissing={(threadId) => missing.push(threadId)}
            onStateChange={() => {}}
            empty={null}
            agentSwitcher={(compact) => (
              <ChatPanelAgentSwitcher
                agents={[chatAgent]}
                selected={chatAgent}
                providerLabel={(key) => key}
                disabled={false}
                onSelect={() => {}}
                compact={compact}
              />
            )}
            cliSessionId={cliSessionId}
            contextTokens={contextTokens}
          />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
}

beforeEach(async () => {
  originals = new Map(
    replacedGlobals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  missing = [];
  sent = 0;
  requests = [];
  posts = [];
  // A sent question renders the transcript, which scrolls on an animation frame.
  dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost',
    pretendToBeVisual: true,
  });
  dom.window.__ITSAPLAN_ENV__ = { apiUrl: 'https://api.test', privacyUrl: '', termsUrl: '' };
  for (const name of replacedGlobals) {
    if (name in dom.window)
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value: dom.window[name as keyof typeof dom.window],
      });
  }
  Object.defineProperties(globalThis, {
    getComputedStyle: { configurable: true, value: dom.window.getComputedStyle.bind(dom.window) },
    ResizeObserver: {
      configurable: true,
      value: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    },
    fetch: {
      configurable: true,
      value: async (url: string, init?: RequestInit) => {
        requests.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
        if (init?.method === 'POST' && typeof init.body === 'string') {
          posts.push(JSON.parse(init.body));
        }
        return answer(url, init);
      },
    },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { createRoot } = await import('react-dom/client');
  root = createRoot(document.getElementById('root')!);
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  dom.window.close();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

async function renderWithPicker(
  saved?: unknown,
  locale?: 'en' | 'de',
  conversation: Conversation = {},
) {
  const projectKey = conversation.projectKey ?? null;
  if (saved !== undefined)
    sessionStorage.setItem(selectionKeyFor(projectKey), JSON.stringify(saved));
  answer = (url, init) => {
    if (init?.method === 'POST') return Response.json({ threadId: 'kept', messageId: 5 });
    if (new URL(url).pathname.endsWith('/stream')) {
      const { selection } = posts.at(-1) as { selection?: typeof exactChoice };
      const frames = [];
      if (selection?.mode === 'exact') {
        frames.push({
          type: 'CUSTOM',
          name: 'selection-applied',
          value: { ...selection, messageId: 5 },
        });
      }
      frames.push({ type: 'RUN_FINISHED' });
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
    }
    return Response.json({ items: [], nextPage: null });
  };
  await renderThread({
    ...conversation,
    projectKey,
    locale,
    chatAgent: {
      ...agent,
      name: 'Codex',
      teamId: 1,
      username: 'codex',
      kind: 'external',
      invocationUrl: null,
      chatEnabled: true,
      lastSeenAt: new Date().toISOString(),
    },
  });
}

const picker = () =>
  document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')[1];
function radio(label: string) {
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
    (item) => item.textContent === label,
  );
  assert.ok(item, `Missing menu option: ${label}`);
  return item;
}

async function press(target: Element, key: string) {
  await act(async () => {
    target.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openPicker() {
  await act(async () => {
    picker().dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  });
}

async function choose(label: string) {
  await openPicker();
  await act(async () => radio(label).click());
}

async function typePrompt(text: string) {
  const field = document.querySelector('textarea')!;
  const setValue = Object.getOwnPropertyDescriptor(
    dom.window.HTMLTextAreaElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    setValue.call(field, text);
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  return field;
}

describe('chat model and effort picker', () => {
  it('places the picker between the switcher and session badge and truncates only the model', async () => {
    await renderWithPicker(exactChoice);
    const buttons = Array.from(document.querySelectorAll('[data-align="block-end"] button'));
    assert.deepEqual(
      buttons.map((button) => button.textContent),
      ['Codex', 'GPT-6.3 Astra · High', 'Local session id', 'Send'],
    );
    const model = picker().querySelector('.truncate');
    const effort = model?.nextElementSibling;
    assert.equal(model?.textContent, 'GPT-6.3 Astra');
    assert.ok(effort);
    assert.equal(effort.textContent, ' · High');
    assert.ok(effort.classList.contains('shrink-0'));
    assert.equal(effort.closest('.truncate'), null);
  });

  it('compacts the agent and token labels and reserves model space in a narrow project conversation', async () => {
    await renderWithPicker(exactChoice, 'en', { projectKey: 'demo', contextTokens: 128_000 });
    const row = document.querySelector('[data-align="block-end"]')!;
    const [switcher, modelPicker, session, attach, send] = row.querySelectorAll('button');
    assert.ok(row.closest('form')?.classList.contains('@container'));
    assert.ok(row.classList.contains('@max-sm:flex-wrap'));
    assert.ok(modelPicker.parentElement?.classList.contains('@max-sm:contents'));
    assert.deepEqual(
      [switcher, modelPicker, session, attach, send].map((button) => button.textContent),
      [
        'Codex',
        'GPT-6.3 Astra · High',
        aiChat.sessionLabel,
        common.agentChat.attachFile,
        common.agentChat.send,
      ],
    );
    assert.equal(switcher.getAttribute('aria-label'), 'Codex');
    assert.equal(switcher.title, 'Codex');
    assert.ok(switcher.querySelector('.truncate')?.classList.contains('@max-sm:hidden'));
    assert.ok(switcher.classList.contains('@max-sm:min-w-0'));
    const model = modelPicker.querySelector('.truncate')!;
    assert.ok(model.parentElement?.classList.contains('@max-sm:grid-cols-[minmax(6ch,1fr)_auto]'));
    assert.ok(modelPicker.classList.contains('@max-sm:min-w-min'));
    assert.equal(model.nextElementSibling?.textContent, ' · High');
    const tokens = row.querySelector('[title="128.0k tokens"]');
    assert.equal(tokens?.children[0].textContent, '128.0k tokens');
    assert.ok(tokens?.children[0].classList.contains('@max-sm:hidden'));
    assert.equal(tokens?.children[1].textContent, '128.0k');
    assert.ok(tokens?.children[1].classList.contains('hidden'));
    assert.ok(tokens?.children[1].classList.contains('@max-sm:inline'));
  });

  it('enables the narrow layout with a session badge or a token count on its own', async () => {
    await renderWithPicker(exactChoice, 'en', { projectKey: 'demo' });
    const wraps = () =>
      document.querySelector('[data-align="block-end"]')!.classList.contains('@max-sm:flex-wrap');
    assert.equal(wraps(), true);
    await renderWithPicker(exactChoice, 'en', {
      projectKey: 'demo',
      cliSessionId: null,
      contextTokens: 0,
    });
    assert.equal(wraps(), true);
  });

  it('compacts a workspace conversation with a session badge and token count', async () => {
    await renderWithPicker(exactChoice, 'en', { projectKey: null, contextTokens: 128_000 });
    const row = document.querySelector('[data-align="block-end"]')!;
    const [switcher, modelPicker, session] = row.querySelectorAll('button');
    assert.ok(row.classList.contains('@max-sm:flex-wrap'));
    assert.ok(switcher.querySelector('.truncate')?.classList.contains('@max-sm:hidden'));
    assert.ok(modelPicker.classList.contains('@max-sm:min-w-min'));
    assert.equal(modelPicker.textContent, 'GPT-6.3 Astra · High');
    assert.equal(session.textContent, aiChat.sessionLabel);
    const tokens = row.querySelector('[title="128.0k tokens"]');
    assert.equal(tokens?.children[1].textContent, '128.0k');
    assert.ok(tokens?.children[1].classList.contains('@max-sm:inline'));
  });

  it('keeps the existing row for a fresh chat and a conversation without details', async () => {
    for (const conversation of [
      { projectKey: 'demo', threadId: null },
      { projectKey: 'demo', cliSessionId: null, contextTokens: null },
    ]) {
      await renderWithPicker(undefined, 'en', conversation);
      const row = document.querySelector('[data-align="block-end"]')!;
      assert.equal(row.classList.contains('@max-sm:flex-wrap'), false);
      assert.equal(row.querySelector('button')?.title, aiChat.agents);
      assert.equal(row.querySelector('button')?.querySelector('.truncate')?.className, 'truncate');
    }
  });

  it('keeps the existing row for an agent without a model picker', async () => {
    answer = () => Response.json({ items: [], nextPage: null });
    await renderThread({ projectKey: 'demo', contextTokens: 128_000 });
    const row = document.querySelector('[data-align="block-end"]')!;
    assert.equal(row.classList.contains('@max-sm:flex-wrap'), false);
    assert.equal(row.querySelectorAll('button[aria-haspopup="menu"]').length, 1);
    assert.ok(row.textContent?.includes('128.0k tokens'));
  });

  it('chooses a model with high effort, changes effort, and sends the stored shape', async () => {
    await renderWithPicker();
    assert.equal(picker().textContent, 'Model');
    assert.equal(document.querySelector('select'), null);
    await choose('GPT-6.3 Astra');
    assert.equal(picker().textContent, 'GPT-6.3 Astra · High');
    assert.deepEqual(JSON.parse(sessionStorage.getItem(selectionKey)!), exactChoice);
    await openPicker();
    assert.equal(radio('GPT-6.3 Astra').getAttribute('aria-checked'), 'true');
    assert.equal(radio('High').getAttribute('aria-checked'), 'true');
    await act(async () => radio('Low').click());
    const selection = { ...exactChoice, effort: 'low' };
    await choose('GPT-6.3 Astra');
    assert.equal(picker().textContent, 'GPT-6.3 Astra · Low');
    assert.deepEqual(JSON.parse(sessionStorage.getItem(selectionKey)!), selection);
    await press(await typePrompt('Plan the launch'), 'Enter');
    assert.deepEqual(posts, [{ prompt: 'Plan the launch', threadId: 'kept', selection }]);
  });

  it('distinguishes agent default from no preference and hides effort for both', async () => {
    await renderWithPicker(exactChoice);
    await choose('Agent default');
    assert.equal(picker().textContent, 'Agent default');
    assert.deepEqual(JSON.parse(sessionStorage.getItem(selectionKey)!), {
      version: 1,
      agent: 'codex',
      mode: 'reset',
    });
    await openPicker();
    assert.equal(radio('Agent default').getAttribute('aria-checked'), 'true');
    assert.equal(document.querySelector('[aria-label="Effort"]'), null);
    await act(async () => radio('No preference').click());
    assert.equal(picker().textContent, 'Model');
    assert.equal(sessionStorage.getItem(selectionKey), null);
    await openPicker();
    assert.equal(radio('No preference').getAttribute('aria-checked'), 'true');
    assert.equal(document.querySelector('[aria-label="Effort"]'), null);
  });

  it('shows an invalid stored choice and blocks sending until it is replaced', async () => {
    const saved = { ...exactChoice, model: 'unavailable' };
    await renderWithPicker(saved);
    assert.equal(picker().getAttribute('aria-invalid'), 'true');
    assert.equal(
      document.querySelector('[role="alert"]')?.textContent,
      aiChat.selection.invalidHint,
    );
    const send = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const field = await typePrompt('Plan the launch');
    assert.equal(send.disabled, true);
    await press(field, 'Enter');
    assert.deepEqual(posts, []);
    assert.deepEqual(JSON.parse(sessionStorage.getItem(selectionKey)!), saved);
    await choose('No preference');
    assert.equal(send.disabled, false);
    assert.equal(picker().hasAttribute('aria-invalid'), false);
  });

  it('selects by keyboard and restores focus to the trigger', async () => {
    await renderWithPicker();
    picker().focus();
    await press(picker(), 'Enter');
    assert.ok(document.activeElement === radio('No preference'));
    await press(radio('No preference'), 'ArrowDown');
    assert.ok(document.activeElement === radio('Agent default'));
    await press(radio('Agent default'), 'Enter');
    assert.equal(picker().textContent, 'Agent default');
    assert.equal(picker().getAttribute('aria-expanded'), 'false');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.ok(document.activeElement === picker());
  });

  it('clears the selection when a model slash command owns the turn', async () => {
    await renderWithPicker(exactChoice);
    await press(await typePrompt('/standard'), 'Enter');
    assert.equal(picker().textContent, 'Model');
    assert.equal(sessionStorage.getItem(selectionKey), null);
    assert.deepEqual(posts, [{ prompt: '/standard', threadId: 'kept' }]);
  });
});

describe('chat selection translations', () => {
  const texts = {
    en: {
      agentDefault: 'Agent default',
      requested: 'Requested · Agent default',
      applied: 'Applied by the runner · gpt-6.3-astra · high',
      unavailable: 'The agent or selection endpoint is unavailable. No automatic fallback.',
    },
    de: {
      agentDefault: 'Agentenstandard',
      requested: 'Angefordert · Agentenstandard',
      applied: 'Vom Runner angewendet · gpt-6.3-astra · high',
      unavailable: 'Agent oder Auswahl-Schnittstelle nicht verfügbar. Kein automatischer Wechsel.',
    },
  };
  for (const locale of ['en', 'de'] as const) {
    it(`shows queued, delivered and unavailable selections in ${locale}`, async () => {
      await renderWithPicker(exactChoice, locale);
      const { agentDefault, requested, applied, unavailable } = texts[locale];
      const frame = JSON.stringify({
        type: 'CUSTOM',
        name: 'selection-applied',
        value: { ...exactChoice, messageId: 5 },
      });
      let finish!: () => void;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
          finish = () => {
            controller.enqueue(encoder.encode('data: {"type":"RUN_FINISHED"}\n\n'));
            controller.close();
          };
        },
      });
      const respond = answer;
      answer = (url, init) => {
        if (init?.method === 'POST' && posts.length === 2)
          return Response.json({ error: 'Not found' }, { status: 404 });
        if (new URL(url).pathname.endsWith('/stream')) return new Response(body);
        return respond(url, init);
      };
      const rendered = (text: string) =>
        Array.from(document.querySelectorAll('p')).some((p) => p.textContent === text);

      await press(await typePrompt('First message'), 'Enter');
      assert.equal(rendered(applied), true);
      await choose(agentDefault);
      await press(await typePrompt('Queued message'), 'Enter');
      assert.equal(rendered(requested), true);
      assert.equal(posts.length, 1);

      await act(async () => finish());
      assert.equal(posts.length, 2);
      assert.equal(rendered(requested), true);
      assert.ok(document.body.textContent?.includes(unavailable));
    });
  }
});

describe('AiChatThread', () => {
  it('reports a conversation that is not there any more', async () => {
    answer = () => Response.json({ error: 'Thread not found' }, { status: 404 });
    await renderThread();
    assert.deepEqual(missing, ['kept']);
  });

  it('sends the question it was opened with once, through the home page routes', async () => {
    answer = () => new Response('', { headers: { 'content-type': 'text/event-stream' } });
    await renderThread({ projectKey: null, threadId: null, prompt: 'What is late?' });
    assert.deepEqual(requests, ['POST /ai-agents/1/run/stream']);
    assert.equal(sent, 1);
  });

  it('keeps a conversation it could not read', async () => {
    answer = () => Response.json({ error: 'Internal error' }, { status: 500 });
    await renderThread();
    assert.deepEqual(missing, []);
  });
});
