import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { JSDOM } from 'jsdom';
import type { AgentTool, AiAgent } from '@/lib/api/endpoints/agents';
import type { AgentSkill } from '@/lib/api/endpoints/agentSkills';
import type { ConfiguredTool } from '@/lib/api/endpoints/agentTools';
import teams from '../../../../../messages/en/teams.json';
import common from '../../../../../messages/en/common.json';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { qk } from '@/services/queryKeys';
import { AgentSectionProvider } from '../../context/agentSection';

// The sheet also opens for the test chat. It offers saving only to a viewer who may
// change the agent: a role that edits agents, on an agent whose projects they all share.
const replacedGlobals = [
  'window',
  'document',
  'navigator',
  'Node',
  'NodeFilter',
  'DocumentFragment',
  'Element',
  'HTMLElement',
  'HTMLButtonElement',
  'HTMLFormElement',
  'ResizeObserver',
  'SVGElement',
  'ShadowRoot',
  'Event',
  'CustomEvent',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
  'fetch',
] as const;

let dom: JSDOM;
let root: Root;
let originals: Map<string, PropertyDescriptor | undefined>;

const agent = (canManage: boolean): AiAgent => ({
  id: 4,
  teamId: 1,
  projects: [{ id: 1, key: 'MKT', ref: 'MKT', name: 'Marketing' }],
  userId: 'bot',
  name: 'Bot',
  username: 'bot',
  image: null,
  kind: 'internal',
  modelCredentialId: null,
  model: null,
  instructions: null,
  tools: [],
  temperature: null,
  reasoningEffort: null,
  maxSteps: null,
  runTimeoutSec: null,
  memoryEnabled: false,
  memoryLastMessages: null,
  triggerOnMention: false,
  triggerOnAssign: false,
  fieldTriggers: [],
  delegationDelaySec: 0,
  ownerUserId: null,
  ownerName: null,
  runnerScope: 'team',
  lastSeenAt: null,
  invocationUrl: null,
  createdAt: new Date(0).toISOString(),
  apiKeyStart: null,
  modelProvider: null,
  actionCount: 0,
  skillCount: 0,
  toolCount: 0,
  canManage,
  chatEnabled: true,
});

async function render(row: AiAgent | null, edit = true) {
  const { AgentSheetForm } = await import('./AgentSheetForm');
  // Holds the created agent, as the sheet does.
  function Sheet() {
    const [current, setCurrent] = useState(row);
    return <AgentSheetForm agent={current} onCreated={setCurrent} />;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={{ teams, common }} timeZone="UTC">
          <AgentSectionProvider
            teamId={1}
            permissions={{ read: true, create: true, edit, delete: true }}
          >
            <Sheet />
          </AgentSectionProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    ),
  );
  return client;
}

const saveButton = () =>
  [...document.querySelectorAll('button[type="submit"]')].find((b) =>
    b.textContent?.includes(teams.agents.save),
  );

beforeEach(async () => {
  originals = new Map(
    replacedGlobals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'https://example.test/',
    pretendToBeVisual: true,
  });
  Object.assign(dom.window, {
    __ITSAPLAN_ENV__: { apiUrl: 'http://api.test', privacyUrl: '', termsUrl: '' },
  });
  for (const name of replacedGlobals) {
    if (name in dom.window) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value: dom.window[name as keyof typeof dom.window],
      });
    }
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    configurable: true,
    value: true,
  });
  // The agent form's switches measure themselves; jsdom has no ResizeObserver.
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  // The key section scrolls itself into view; jsdom has no scrollIntoView.
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async () => Response.json({ error: 'Access denied' }, { status: 403 }),
  });
  const { createRoot } = await import('react-dom/client');
  root = createRoot(document.querySelector('#root')!);
});

afterEach(async () => {
  await act(async () => root.unmount());
  // The instructions editor tears down after the unmount; let it run while the page exists.
  await new Promise((resolve) => setTimeout(resolve, 0));
  dom.window.close();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

describe('AgentSheetForm', () => {
  it('offers saving an agent the viewer may change', async () => {
    await render(agent(true));

    assert.ok(saveButton());
  });

  it('offers no saving on an agent the viewer may not manage', async () => {
    await render(agent(false));

    assert.equal(saveButton(), undefined);
  });

  it('offers no saving to a role that does not edit agents', async () => {
    await render(agent(true), false);

    assert.equal(saveButton(), undefined);
  });

  // An external agent calls the tools enabled on it over MCP, so its form lists them too.
  it('lists the tools of an external agent', async () => {
    serve({ '/agent-tools/options': [], '/tool-configs': [] });

    await render({ ...agent(true), kind: 'external' });
    await waitForText(teams.agents.toolsHint);

    assert.ok(document.body.textContent?.includes(teams.agents.toolsHint));
  });

  it('lists only the tools turned on for the agent', async () => {
    const issue = configuredTool(1, 'GitHub Comment Issue');
    serve({
      '/agent-tools/options': [issue, configuredTool(2, 'GitHub Create Issue')],
      '/tool-configs': [issue],
    });

    await render(agent(true));
    await openSection(teams.agents.toolsHint);
    await waitForText(teams.agents.turnedOn);

    const text = document.body.textContent ?? '';
    assert.ok(text.includes('GitHub Comment Issue'));
    assert.ok(!text.includes('GitHub Create Issue'));
  });

  it('turns off every tool of an account once it is confirmed', async () => {
    const tools = [
      configuredTool(1, 'GitHub Comment Issue'),
      configuredTool(2, 'GitHub Create Issue'),
    ];
    serve({ '/agent-tools/options': tools, '/tool-configs': tools });

    await render(agent(true));
    await openSection(teams.agents.toolsHint);
    await waitForText('GitHub Create Issue');
    await act(async () => byLabel('Turn off all in github · Itsaplan')?.click());
    assert.ok(byLabel('Turn off GitHub Create Issue'));

    await waitForText(teams.agents.turnOffConfirmHint);
    const confirm = [...document.querySelectorAll('button')].find(
      (b) => b.textContent === teams.agents.turnOffAction,
    );
    await act(async () => confirm?.click());

    const text = document.body.textContent ?? '';
    assert.ok(!text.includes('GitHub Comment Issue'));
    assert.ok(!text.includes('GitHub Create Issue'));
  });

  it("offers the rest of an account's tools from its last chip", async () => {
    const issue = configuredTool(1, 'GitHub Comment Issue');
    serve({
      '/agent-tools/options': [issue, configuredTool(2, 'GitHub Create Issue')],
      '/tool-configs': [issue],
    });

    await render(agent(true));
    await openSection(teams.agents.toolsHint);
    await waitForText('GitHub Comment Issue');
    const more = byLabel('1 more in github · Itsaplan');
    assert.equal(more?.textContent, '1');

    await act(async () => more?.click());
    await waitForText('GitHub Create Issue');
    assert.ok(document.body.textContent?.includes('GitHub Create Issue'));
  });

  it('keeps apart two accounts that share a label', async () => {
    const tools = [
      configuredTool(1, 'GitHub Comment Issue'),
      { ...configuredTool(2, 'GitHub Comment Issue'), credentialId: 4 },
    ];
    serve({ '/agent-tools/options': tools, '/tool-configs': tools });

    await render(agent(true));
    await openSection(teams.agents.toolsHint);
    await waitForText('GitHub Comment Issue');

    const groups = document.querySelectorAll(
      'button[aria-label="Turn off all in github · Itsaplan"]',
    );
    assert.equal(groups.length, 2);
  });

  it('says once, under the account, why its tools do not work', async () => {
    const tools = [
      { ...configuredTool(1, 'GitHub Comment Issue'), supported: false },
      { ...configuredTool(2, 'GitHub Create Issue'), supported: false },
    ];
    serve({ '/agent-tools/options': tools, '/tool-configs': tools });

    await render(agent(true));
    await openSection(teams.agents.toolsHint);
    await waitForText('GitHub Create Issue');

    const text = document.body.textContent ?? '';
    assert.equal(text.split(teams.tools.unavailable).length - 1, 1);
  });

  it("turns on every tool of an account from the picker's group", async () => {
    const issue = configuredTool(1, 'GitHub Comment Issue');
    serve({
      '/agent-tools/options': [issue, configuredTool(2, 'GitHub Create Issue')],
      '/tool-configs': [issue],
    });

    await render(agent(true));
    await openSection(teams.agents.toolsHint);
    await openSection(teams.agents.chooseTools);
    await waitForText(teams.agents.selectAll);
    await act(async () => byLabel('Select all in github · Itsaplan')?.click());

    assert.ok(byLabel('Turn off GitHub Create Issue'));
    assert.ok(byLabel('Clear all in github · Itsaplan'));
  });

  it('offers adding a tool when the team has none', async () => {
    serve({ '/agent-tools/options': [], '/tool-configs': [] });

    await render(agent(true));
    await openSection(teams.agents.toolsHint);
    await waitForText(teams.tools.empty);

    assert.ok(document.body.textContent?.includes(teams.agents.addFromCatalog));
  });

  it('lists only the skills turned on for the agent', async () => {
    const triage = skill(1, 'Triage');
    serve({ '/agent-skills/options': [triage, skill(2, 'Release notes')], '/4/skills': [triage] });

    await render(agent(true));
    await openSection(teams.agents.skillsHint);
    await waitForText(teams.agents.turnedOn);

    const text = document.body.textContent ?? '';
    assert.ok(text.includes('Triage'));
    assert.ok(!text.includes('Release notes'));
  });

  it('keeps the action groups folded until one is opened', async () => {
    serve({
      '/ai-agents/tools': [
        action('create_issue', 'Create issues', false),
        action('search_issues', 'Search issues', true),
      ],
    });

    await render(agent(true));
    await openSection(teams.agents.actionsHint);
    await waitForText(teams.agents.summaryReadOnly);

    assert.ok(!document.body.textContent?.includes('Create issues'));
    await openSection(teams.agents.summaryReadOnly);
    await waitForText('Create issues');
    assert.ok(document.body.textContent?.includes('Create issues'));
  });

  it("marks an edition's locked action and lets it be turned off only", async () => {
    serve({
      '/ai-agents/tools': [
        { ...action('run_flow', 'Run flows', false), group: 'automation', locked: true },
        { ...action('list_flows', 'Read flows', false), group: 'automation', locked: true },
      ],
    });

    await render({ ...agent(true), tools: ['run_flow'] });
    await openSection(teams.agents.actionsHint);
    await waitForText(teams.tools.locked);
    assert.ok(document.body.textContent?.includes(teams.agents.summaryNone));
    assert.ok(!document.body.textContent?.includes(teams.agents.alwaysOn));

    await openSection('automation');
    await waitForText('Run flows');
    const box = (label: string) =>
      [...document.querySelectorAll('label')]
        .find((row) => row.textContent?.includes(label))
        ?.querySelector('button[role="checkbox"]');
    assert.equal(box('Run flows')?.hasAttribute('disabled'), false);
    assert.equal(box('Read flows')?.hasAttribute('disabled'), true);
  });

  it('lists only the projects the agent works in', async () => {
    serve({
      '/projects/options': [
        { id: 1, key: 'MKT', ref: 'MKT', name: 'Marketing', mcpEnabled: false },
        { id: 2, key: 'OPS', ref: 'OPS', name: 'Operations', mcpEnabled: false },
      ],
    });

    await render(agent(true));
    await openSection(teams.agents.projectsHint);
    await waitForText(teams.agents.worksIn);

    const text = document.body.textContent ?? '';
    assert.ok(text.includes('Marketing'));
    assert.ok(!text.includes('Operations'));
  });

  it('shows the role of a default agent and drops only its own when it is turned off', async () => {
    const writes: unknown[] = [];
    serve({
      '/teams': [{ id: 1, name: 'Team', role: 'owner' }],
      '/roles/options': [{ id: 7, name: 'Read only' }],
      '/project-defaults': {
        defaultAgentIds: [4, 5],
        defaultAgentRoles: [
          { agentId: 4, roleId: 7 },
          { agentId: 5, roleId: 7 },
        ],
      },
      '/project-defaults/agents/4': {
        defaultAgentIds: [5],
        defaultAgentRoles: [{ agentId: 5, roleId: 7 }],
      },
      '/ai-agents/4': agent(true),
    });
    const served = globalThis.fetch;
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PATCH' && String(input).includes('/project-defaults')) {
          writes.push([new URL(String(input)).pathname, JSON.parse(String(init.body))]);
        }
        return served(input, init);
      },
    });

    await render(agent(true));
    await openSection(teams.agents.projectsHint);
    await waitForText(teams.agents.newProjectsRoleHint);
    const trigger = document.querySelector('#agent-new-projects-role');
    assert.equal(trigger?.textContent, 'Read only');

    await act(async () => joinBox()?.click());
    assert.equal(document.querySelector('#agent-new-projects-role'), null);
    await act(async () => (saveButton() as HTMLButtonElement).click());
    for (let i = 0; i < 20 && writes.length === 0; i++) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    }
    assert.deepEqual(writes, [['/teams/1/project-defaults/agents/4', { joins: false }]]);
  });

  it('enables the new projects field once the defaults have loaded', async () => {
    serve({
      '/teams': [{ id: 1, name: 'Team', role: 'owner' }],
      '/roles/options': [],
      '/project-defaults': { defaultAgentIds: [], defaultAgentRoles: [] },
    });
    const served = globalThis.fetch;
    let load = () => {};
    const loaded = new Promise<void>((resolve) => (load = resolve));
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/project-defaults')) await loaded;
        return served(input, init);
      },
    });

    await render(agent(true));
    await openSection(teams.agents.projectsHint);
    await waitForText(teams.agents.joinNewProjects);
    assert.equal(joinBox()?.disabled, true);
    await act(async () => joinBox()?.click());
    assert.equal(joinBox()?.getAttribute('aria-checked'), 'false');

    load();
    for (let i = 0; i < 20 && joinBox()?.disabled; i++) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    }
    await act(async () => joinBox()?.click());
    assert.equal(joinBox()?.getAttribute('aria-checked'), 'true');
  });

  it('leaves a role someone else changed meanwhile when another field is saved', async () => {
    const requests: string[] = [];
    const defaults = {
      defaultAgentIds: [4],
      defaultAgentRoles: [{ agentId: 4, roleId: 7 }],
    };
    serve({
      '/teams': [{ id: 1, name: 'Team', role: 'owner' }],
      '/roles/options': [
        { id: 7, name: 'Read only' },
        { id: 8, name: 'Triage only' },
      ],
      '/project-defaults': defaults,
      '/ai-agents/4': { ...agent(true), kind: 'external' },
    });
    const served = globalThis.fetch;
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method && init.method !== 'GET') requests.push(`${init.method} ${String(input)}`);
        return served(input, init);
      },
    });

    const client = await render({ ...agent(true), kind: 'external' });
    await openSection(teams.agents.projectsHint);
    await waitForText('Read only');
    defaults.defaultAgentRoles = [{ agentId: 4, roleId: 8 }];
    await act(async () => client.invalidateQueries({ queryKey: qk.teamProjectDefaults(1) }));
    await waitFor(
      () => document.querySelector('#agent-new-projects-role')?.textContent === 'Triage only',
    );

    await act(async () => (saveButton() as HTMLButtonElement).click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.equal(document.querySelector('#agent-new-projects-role')?.textContent, 'Triage only');
    assert.ok(requests.some((one) => one.endsWith('/ai-agents/4')));
    assert.ok(!requests.some((one) => one.includes('/project-defaults')));
  });

  it('shows the key and edits the created agent when its defaults fail to save', async () => {
    const created: AiAgent = { ...agent(true), kind: 'external' };
    const apiKey = crypto.randomUUID();
    const defaultsPath = '/teams/1/project-defaults/agents/4';
    const writes: { request: string; body: unknown }[] = [];
    serve({
      '/teams': [{ id: 1, name: 'Team', role: 'owner' }],
      '/roles/options': [
        { id: 7, name: 'Read only' },
        { id: 8, name: 'Triage only' },
      ],
      '/project-defaults': { defaultAgentIds: [], defaultAgentRoles: [] },
      '/project-defaults/agents/4': {
        defaultAgentIds: [4],
        defaultAgentRoles: [{ agentId: 4, roleId: 8 }],
      },
      '/ai-agents/4': created,
    });
    const served = globalThis.fetch;
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!init?.method || init.method === 'GET') return served(input, init);
        const path = new URL(String(input)).pathname;
        const body = JSON.parse(String(init.body));
        writes.push({ request: `${init.method} ${path}`, body });
        if (init.method === 'POST') return Response.json({ agent: created, apiKey });
        // Role 7 was deleted after the form listed it.
        if (path === defaultsPath && body.roleId === 7) {
          return Response.json({ error: 'Role not found' }, { status: 400 });
        }
        return served(input, init);
      },
    });
    const submit = () =>
      act(async () =>
        document.querySelector<HTMLButtonElement>('button[type="submit"]:not(:disabled)')?.click(),
      );
    const defaultsWrites = () =>
      writes.filter((one) => one.request === `PATCH ${defaultsPath}`).map((one) => one.body);

    await render(null);
    await change('#agent-name', 'Bot');
    await waitFor(() => joinBox()?.disabled === false);
    await act(async () => joinBox()?.click());
    await waitFor(() => document.querySelector('#agent-new-projects-role') !== null);
    await change('form select', '7');
    await submit();
    await waitFor(
      () => defaultsWrites().length === 1 && !(saveButton() as HTMLButtonElement)?.disabled,
    );

    await act(async () => byLabel(teams.agents.showKey)?.click());
    assert.ok(document.body.textContent?.includes(apiKey));
    assert.equal(document.querySelector('#agent-new-projects-role')?.textContent, 'Read only');

    await change('form select', '8');
    await submit();
    await waitFor(() => defaultsWrites().length === 2);

    assert.deepEqual(defaultsWrites(), [
      { joins: true, roleId: 7 },
      { joins: true, roleId: 8 },
    ]);
    assert.equal(writes.filter((one) => one.request.startsWith('POST ')).length, 1);
    assert.ok(document.body.textContent?.includes(apiKey));
  });

  it('shows the projects of a new agent, which starts in the only one of its team', async () => {
    serve({
      '/projects/options': [
        { id: 1, key: 'MKT', ref: 'MKT', name: 'Marketing', mcpEnabled: false },
      ],
    });

    await render(null);
    await waitForText(teams.agents.worksIn);

    assert.ok(document.body.textContent?.includes('Marketing'));
  });

  it('leaves the choice to the person when the team has several projects', async () => {
    serve({
      '/projects/options': [
        { id: 1, key: 'MKT', ref: 'MKT', name: 'Marketing', mcpEnabled: false },
        { id: 2, key: 'OPS', ref: 'OPS', name: 'Operations', mcpEnabled: false },
      ],
    });

    await render(null);
    await waitForText(teams.agents.noProjectsOn);

    assert.ok(!document.body.textContent?.includes('Marketing'));
  });
});

function configuredTool(id: number, label: string): ConfiguredTool {
  return {
    id,
    teamId: 1,
    toolKey: `github_${id}`,
    credentialId: 3,
    integrationKey: 'github',
    credentialLabel: 'Itsaplan',
    label,
    description: null,
    source: null,
    supported: true,
    createdAt: new Date(0).toISOString(),
  };
}

function action(key: string, label: string, always: boolean): AgentTool {
  return { key, group: 'issues', label, description: label, always };
}

function skill(id: number, name: string): AgentSkill {
  return {
    id,
    teamId: 1,
    name,
    description: '',
    source: 'inline',
    sourceUrl: null,
    files: [],
    createdAt: new Date(0).toISOString(),
  };
}

// The team, and each route whose path ends with a key of `routes`; every other route refuses.
function serve(routes: Record<string, unknown>) {
  const all = { read: true, create: true, edit: true, delete: true };
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path.endsWith('/teams/1')) {
        return Response.json({
          id: 1,
          name: 'Team',
          permissions: { ai_agents: all, agent_skills: all, agent_tools: all, integrations: all },
        });
      }
      const route = Object.keys(routes).find((suffix) => path.endsWith(suffix));
      if (route) return Response.json(routes[route]);
      return Response.json({ error: 'Access denied' }, { status: 403 });
    },
  });
}

// The form's sections and its action groups start closed; each opens from the button that
// holds `text`: a section's hint, a group's summary.
async function openSection(text: string) {
  await waitForText(text);
  const header = [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.includes(text),
  );
  await act(async () => header?.click());
}

const byLabel = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

const joinBox = () =>
  [...document.querySelectorAll('label')]
    .find((row) => row.textContent?.includes(teams.agents.joinNewProjects))
    ?.querySelector<HTMLButtonElement>('button[role="checkbox"]');

// Types into an input, or picks an option of the native select Radix keeps in a form.
async function change(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!;
  await act(async () => {
    setter.call(field, value);
    const type = field.tagName === 'SELECT' ? 'change' : 'input';
    field.dispatchEvent(new window.Event(type, { bubbles: true }));
  });
}

const waitForText = (text: string) =>
  waitFor(() => document.body.textContent?.includes(text) ?? false);

async function waitFor(done: () => boolean) {
  for (let i = 0; i < 20 && !done(); i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}
