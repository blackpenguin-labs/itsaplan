import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import type { ChatPrompt, Selection } from '@/utils/chatSelection';
import type { ShellContext } from '@/context/shellContext';
import home from '../../../../../messages/en/home.json';
import type { AiAgent } from '@/lib/api/endpoints/agents';
import aiChatDe from '../../../../../messages/de/aiChat.json';
import commonDe from '../../../../../messages/de/common.json';
import issueDe from '../../../../../messages/de/issue.json';
import aiChat from '../../../../../messages/en/aiChat.json';
import common from '../../../../../messages/en/common.json';
import issue from '../../../../../messages/en/issue.json';
import teams from '../../../../../messages/en/teams.json';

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
  'localStorage',
  'fetch',
  'IS_REACT_ACT_ENVIRONMENT',
] as const;

const agent = { id: 1, name: 'Developer', kind: 'internal', memoryEnabled: true } as AiAgent;
const selectionKey = 'chatSelection:' + JSON.stringify([1, 1]);
const catalog = {
  default: { model: 'provider/model:b', effort: null },
  models: [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high'] },
    { id: 'provider/model:b', label: 'Model B', efforts: ['low', 'high', 'max'] },
  ],
};
const external = {
  ...agent,
  name: 'Codex',
  teamId: 1,
  username: 'codex',
  kind: 'external',
  invocationUrl: null,
  chatEnabled: true,
  chatSelection: catalog,
  lastSeenAt: new Date().toISOString(),
} as AiAgent;
const exactChoice = {
  version: 2,
  agent: 'codex',
  mode: 'exact',
  model: 'gpt-6.3-astra',
  effort: 'high',
} as const;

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
}: Conversation & { prompt?: ChatPrompt | null; chatAgent?: AiAgent; locale?: 'en' | 'de' } = {}) {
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
        if (new URL(url).pathname === '/workspaces') return Response.json([{ id: 1 }]);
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
  if (saved !== undefined) localStorage.setItem(selectionKey, JSON.stringify(saved));
  answer = (url, init) => {
    if (String(url).includes('get-session')) return Response.json(null);
    if (init?.method === 'POST') return Response.json({ threadId: 'kept', messageId: 5 });
    if (new URL(url).pathname.endsWith('/stream')) {
      const { selection } = posts.at(-1) as { selection?: Selection };
      const frames = [];
      if (selection?.mode === 'exact') {
        frames.push({
          type: 'CUSTOM',
          name: 'selection-applied',
          value: { ...selection, messageId: 5 },
        });
      }
      if (selection?.mode === 'reset')
        frames.push({
          type: 'CUSTOM',
          name: 'selection-applied',
          value: { ...selection, ...catalog.default, messageId: 5 },
        });
      frames.push({ type: 'RUN_FINISHED' });
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''));
    }
    return Response.json({ items: [], nextPage: null });
  };
  await renderThread({
    ...conversation,
    projectKey,
    locale,
    chatAgent: external,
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
    assert.ok(row.classList.contains('flex-wrap'));
    assert.ok(modelPicker.parentElement?.classList.contains('contents'));
    assert.ok(modelPicker.classList.contains('max-w-max'));
    assert.ok(modelPicker.classList.contains('basis-0'));
    assert.ok(modelPicker.classList.contains('justify-start'));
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
    assert.ok(model.parentElement?.classList.contains('grid-cols-[minmax(6ch,1fr)_auto]'));
    assert.ok(modelPicker.classList.contains('min-w-min'));
    assert.equal(model.nextElementSibling?.textContent, ' · High');
    const tokens = row.querySelector('[title="128.0k tokens"]');
    assert.equal(tokens?.children[0].textContent, '128.0k tokens');
    assert.ok(tokens?.children[0].classList.contains('@max-sm:sr-only'));
    assert.equal(tokens?.children[1].textContent, '128.0k');
    assert.ok(tokens?.children[1].classList.contains('hidden'));
    assert.equal(tokens?.children[1].getAttribute('aria-hidden'), 'true');
    assert.ok(tokens?.children[1].classList.contains('@max-sm:inline'));
  });

  it('enables the narrow layout with a session badge or a token count on its own', async () => {
    await renderWithPicker(exactChoice, 'en', { projectKey: 'demo' });
    const wraps = () =>
      document.querySelector('[data-align="block-end"]')!.classList.contains('flex-wrap');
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
    assert.ok(row.classList.contains('flex-wrap'));
    assert.ok(switcher.querySelector('.truncate')?.classList.contains('@max-sm:hidden'));
    assert.ok(modelPicker.classList.contains('min-w-min'));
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
      assert.equal(row.classList.contains('flex-wrap'), true);
      assert.equal(row.querySelector('button')?.title, external.name);
      assert.ok(
        row
          .querySelector('button')
          ?.querySelector('.truncate')
          ?.classList.contains('@max-sm:hidden'),
      );
    }
  });

  it('keeps the existing row for an agent without a model picker', async () => {
    answer = () => Response.json({ items: [], nextPage: null });
    await renderThread({ projectKey: 'demo', contextTokens: 128_000 });
    const row = document.querySelector('[data-align="block-end"]')!;
    assert.equal(row.classList.contains('flex-wrap'), true);
    assert.equal(row.querySelectorAll('button[aria-haspopup="menu"]').length, 1);
    assert.ok(row.textContent?.includes('128.0k tokens'));
  });

  it('chooses a model with high effort, changes effort, and sends the stored shape', async () => {
    await renderWithPicker();
    assert.equal(picker().textContent, 'Model B');
    assert.equal(document.querySelector('select'), null);
    await choose('GPT-6.3 Astra');
    assert.equal(picker().textContent, 'GPT-6.3 Astra · High');
    assert.deepEqual(JSON.parse(localStorage.getItem(selectionKey)!), exactChoice);
    await openPicker();
    assert.equal(radio('GPT-6.3 Astra').getAttribute('aria-checked'), 'true');
    assert.equal(radio('High').getAttribute('aria-checked'), 'true');
    for (const item of document.querySelectorAll('[role="menuitemradio"]')) {
      const checked = ['GPT-6.3 Astra', 'High'].includes(item.textContent!);
      assert.equal(item.getAttribute('aria-checked'), String(checked));
      assert.equal(!!item.querySelector('svg'), checked);
    }
    await act(async () => radio('Low').click());
    const selection = { ...exactChoice, effort: 'low' };
    await choose('GPT-6.3 Astra');
    assert.equal(picker().textContent, 'GPT-6.3 Astra · Low');
    assert.deepEqual(JSON.parse(localStorage.getItem(selectionKey)!), selection);
    await press(await typePrompt('Plan the launch'), 'Enter');
    assert.deepEqual(posts, [{ prompt: 'Plan the launch', threadId: 'kept', selection }]);
  });

  it('resets to the catalog label and omits the unset effort on the answer', async () => {
    await renderWithPicker(exactChoice);
    await choose('Agent default');
    assert.equal(picker().textContent, 'Model B');
    assert.deepEqual(JSON.parse(localStorage.getItem(selectionKey)!), {
      version: 2,
      agent: 'codex',
      mode: 'reset',
    });
    await press(await typePrompt('Question'), 'Enter');
    assert.ok(
      Array.from(document.querySelectorAll('p')).some(
        (p) => p.textContent === 'Applied by the runner · provider/model:b',
      ),
    );
    assert.ok(!document.body.textContent?.includes('null'));
    await openPicker();
    assert.equal(radio('Agent default').getAttribute('aria-checked'), 'true');
    assert.equal(document.querySelectorAll('[aria-checked="true"]').length, 1);
    assert.ok(!document.body.textContent?.includes('No preference'));
    assert.ok(!document.body.textContent?.includes('Medium'));
  });

  it('displays the catalog label and effort for a template default', async () => {
    const chatSelection = {
      default: { model: 'model-{effort}', effort: 'max' },
      models: [{ id: 'model-{effort}', label: 'Template', efforts: ['max'] }],
    };
    await renderThread({ chatAgent: { ...external, chatSelection }, threadId: null });
    assert.equal(picker().textContent, 'Template · Maximum');
    assert.equal(picker().title, 'Template · Maximum');
    assert.ok(!document.body.textContent?.includes('{effort}'));
  });

  it('falls back to the default with a hint for an unavailable choice', async () => {
    await renderWithPicker({ ...exactChoice, model: 'missing' });
    assert.equal(picker().textContent, 'Model B');
    await press(await typePrompt('Hello'), 'Enter');
    assert.deepEqual(posts, [{ prompt: 'Hello', threadId: 'kept' }]);
    await openPicker();
    assert.ok(document.body.textContent?.includes(aiChat.selection.invalidHint));
  });

  it('changes the available levels and keeps only supported choices across agents and threads', async () => {
    await renderWithPicker(exactChoice);
    await choose('Medium');
    await choose('Model B');
    assert.equal(picker().textContent, 'Model B · High');
    await choose('Maximum');
    await renderThread({
      chatAgent: {
        ...external,
        id: 2,
        username: 'agent-b',
        chatSelection: {
          default: { model: null, effort: null },
          models: [{ id: 'other', label: 'Other', efforts: ['xhigh'] }],
        },
      },
    });
    assert.equal(picker().textContent, 'Agent default');
    await choose('Other');
    assert.equal(picker().textContent, 'Other · Extra high');
    await act(async () => root.render(null));
    await renderThread({ chatAgent: external, threadId: 'another', projectKey: 'demo' });
    assert.equal(picker().textContent, 'Model B · Maximum');
    await renderThread({ chatAgent: { ...external, teamId: 2 } });
    assert.equal(picker().textContent, 'Model B');
  });

  it('selects by keyboard and restores focus to the trigger', async () => {
    await renderWithPicker();
    picker().focus();
    await press(picker(), 'Enter');
    assert.ok(document.activeElement === radio('GPT-6.3 Astra'));
    await press(radio('GPT-6.3 Astra'), 'ArrowDown');
    assert.ok(document.activeElement === radio('Model B'));
    await press(radio('Model B'), 'Enter');
    assert.equal(picker().textContent, 'Model B · High');
    assert.equal(picker().getAttribute('aria-expanded'), 'false');
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.ok(document.activeElement === picker());
  });

  for (const command of ['/standard', '/effort high', '/modell model-a']) {
    it(`clears the selection on ${command}`, async () => {
      await renderWithPicker(exactChoice);
      await press(await typePrompt(command), 'Enter');
      assert.equal(picker().textContent, 'Model B');
      assert.equal(localStorage.getItem(selectionKey), null);
      assert.deepEqual(posts, [{ prompt: command, threadId: 'kept' }]);
    });
  }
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
    for (const key of ['selectionMismatch', 'selectionMissing'] as const) {
      it(`translates ${key} in ${locale}`, async () => {
        await renderWithPicker(exactChoice, locale);
        const respond = answer;
        answer = (url, init) => {
          if (!new URL(url).pathname.endsWith('/stream')) return respond(url, init);
          const frames =
            key === 'selectionMissing'
              ? []
              : [
                  {
                    type: 'CUSTOM',
                    name: 'selection-applied',
                    value: { ...exactChoice, messageId: 8 },
                  },
                ];
          return new Response(
            [...frames, { type: 'RUN_FINISHED' }]
              .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
              .join(''),
          );
        };
        await press(await typePrompt('Question'), 'Enter');
        assert.ok(
          document.body.textContent?.includes((locale === 'en' ? common : commonDe).agentChat[key]),
        );
      });
    }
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
    await renderThread({ projectKey: null, threadId: null, prompt: { text: 'What is late?' } });
    assert.deepEqual(
      requests.filter((one) => one.startsWith('POST')),
      ['POST /ai-agents/1/run/stream'],
    );
    assert.equal(sent, 1);
  });

  it('sends the selected home prompt on the first turn and shows the same choice', async () => {
    const { default: HomeAsk } = await import('@/features/home/components/HomeAsk');
    const { ShellCtx } = await import('@/context/shellContext');
    const { qk } = await import('@/services/queryKeys');
    await renderWithPicker(undefined, 'en', { threadId: null });
    client.setDefaultOptions({ queries: { staleTime: Infinity, retry: false } });
    client.setQueryData(qk.agentAccess(1), { chat: true, createTeamIds: [] });
    client.setQueryData([...qk.homeChatAgents, 1], [{ ...external, teamName: 'Team' }]);
    client.setQueryData(qk.teams, []);
    let prompt: ChatPrompt | undefined;
    const shell = {
      onChatWithAgent: (id, open) => {
        assert.equal(id, external.id);
        prompt = open?.prompt;
      },
    } as ShellContext;
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <NextIntlClientProvider
            locale="en"
            timeZone="UTC"
            messages={{ home, aiChat, common, issue }}
          >
            <ShellCtx.Provider value={shell}>
              <HomeAsk />
            </ShellCtx.Provider>
          </NextIntlClientProvider>
        </QueryClientProvider>,
      ),
    );
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    assert.equal(trigger.textContent, 'Model B');
    const agentButton = trigger.previousElementSibling!;
    assert.ok(agentButton.classList.contains('flex-1'));
    assert.ok(agentButton.classList.contains('max-w-max'));
    assert.ok(trigger.classList.contains('grow-100'));
    assert.equal(trigger.nextElementSibling?.getAttribute('type'), 'submit');
    await press(trigger, 'Enter');
    await act(async () => radio('GPT-6.3 Astra').click());
    const suggestion = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent === home.ask.suggestions.changed,
    )!;
    await act(async () => suggestion.click());
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
    );
    assert.deepEqual(prompt, { text: home.ask.suggestions.changed, selection: exactChoice });
    await renderThread({ projectKey: null, threadId: null, chatAgent: external, prompt });
    assert.deepEqual(posts, [{ prompt: home.ask.suggestions.changed, selection: exactChoice }]);
    assert.ok(requests.includes('POST /ai-agents/1/chat/selected'));
    assert.equal(picker().textContent, 'GPT-6.3 Astra · High');
    assert.equal(sent, 1);
  });

  it('shares choices with the test chat in the agent sheet', async () => {
    await renderWithPicker(exactChoice);
    const { TeamAiAgentTestChat } =
      await import('@/features/teams/components/ai-agents/TeamAiAgentTestChat');
    await act(async () =>
      root.render(
        <NextIntlClientProvider
          locale="en"
          timeZone="UTC"
          messages={{ aiChat, common, issue, teams }}
        >
          <TeamAiAgentTestChat
            agent={{ ...external, projects: [{ id: 1, key: 'DEMO', ref: 'demo', name: 'Demo' }] }}
            empty={null}
          />
        </NextIntlClientProvider>,
      ),
    );
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    assert.equal(trigger.textContent, 'GPT-6.3 Astra · High');
    assert.ok(trigger.classList.contains('max-w-max'));
    assert.ok(trigger.classList.contains('justify-start'));
    await press(trigger, 'Enter');
    await act(async () => radio('Low').click());
    await press(await typePrompt('Question'), 'Enter');
    assert.deepEqual(posts, [{ prompt: 'Question', selection: { ...exactChoice, effort: 'low' } }]);
    await renderThread({ chatAgent: external, threadId: null });
    assert.equal(picker().textContent, 'GPT-6.3 Astra · Low');
  });

  it('keeps the test chat transcript when the last project is removed', async () => {
    await renderWithPicker();
    const { TeamAiAgentTestChat } =
      await import('@/features/teams/components/ai-agents/TeamAiAgentTestChat');
    async function renderTestChat(projects: AiAgent['projects']) {
      await act(async () =>
        root.render(
          <NextIntlClientProvider
            locale="en"
            timeZone="UTC"
            messages={{ aiChat, common, issue, teams }}
          >
            <TeamAiAgentTestChat agent={{ ...external, projects }} empty={null} />
          </NextIntlClientProvider>,
        ),
      );
    }
    const projects = [{ id: 1, key: 'DEMO', ref: 'demo', name: 'Demo' }];
    await renderTestChat(projects);
    await press(await typePrompt('Question'), 'Enter');
    await renderTestChat([]);
    assert.match(document.body.textContent!, /Question/);
    assert.ok(document.querySelector('textarea')?.disabled);
    assert.ok(document.body.textContent?.includes(teams.agents.chatNeedsProject));
    await renderTestChat(projects);
    assert.match(document.body.textContent!, /Question/);
    assert.equal(document.querySelector('textarea')?.disabled, false);
  });

  it('keeps a conversation it could not read', async () => {
    answer = () => Response.json({ error: 'Internal error' }, { status: 500 });
    await renderThread();
    assert.deepEqual(missing, []);
  });
});
