import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ChatAgent } from '@/lib/api/endpoints/agents';
import {
  confirmed,
  describe as describeSelection,
  optionsFor,
  validSelection,
} from './chatSelection';

const agent = (patch: Partial<ChatAgent> = {}) =>
  ({
    id: 7,
    teamId: 1,
    username: 'codex',
    kind: 'external',
    invocationUrl: null,
    chatEnabled: true,
    chatSelection: {
      default: { model: 'gpt-6.2-sol', effort: null },
      models: [
        { id: 'gpt-6.3-astra', label: 'Model A', efforts: ['high'] },
        { id: 'gpt-6.2-sol', label: 'Model B', efforts: ['low', 'high'] },
      ],
    },
    ...patch,
  }) as ChatAgent;

const exact = {
  version: 2,
  agent: 'codex',
  mode: 'exact',
  model: 'gpt-6.2-sol',
  effort: 'high',
} as const;
const reset = { version: 2, agent: 'codex', mode: 'reset' } as const;

describe('chat selection options', () => {
  it('offers the catalog models for a chat-enabled external agent', () => {
    assert.deepEqual(
      optionsFor(agent())?.models.map((o) => o.id),
      ['gpt-6.3-astra', 'gpt-6.2-sol'],
    );
  });

  it('offers nothing for other agents, internal agents or invocation urls', () => {
    assert.equal(optionsFor(agent({ chatSelection: null })), undefined);
    assert.equal(optionsFor(agent({ kind: 'internal' } as Partial<ChatAgent>)), undefined);
    assert.equal(optionsFor(agent({ invocationUrl: 'https://agent.example.com' })), undefined);
    assert.equal(optionsFor(agent({ chatEnabled: false })), undefined);
  });
});

describe('chat selection validation', () => {
  it('accepts an exact selection from the catalog and a reset', () => {
    assert.equal(validSelection(exact, agent()), true);
    assert.equal(validSelection(reset, agent()), true);
  });

  it('rejects unknown models, efforts, agents and extra fields', () => {
    assert.equal(validSelection({ ...exact, model: 'model-a' }, agent()), false);
    assert.equal(validSelection({ ...exact, effort: 'max' }, agent()), false);
    assert.equal(validSelection(exact, agent({ username: 'agent-a' })), false);
    assert.equal(validSelection({ ...reset, model: 'gpt-6.2-sol' }, agent()), false);
    assert.equal(validSelection({ ...exact, version: 3 }, agent()), false);
    assert.equal(validSelection(null, agent()), false);
  });
});

describe('chat selection receipt', () => {
  const ack = {
    messageId: 5,
    agent: 'codex',
    version: 2,
    mode: 'exact',
    model: 'gpt-6.2-sol',
    effort: 'high',
  };

  it('returns what the runner applied when it matches the request', () => {
    assert.deepEqual(confirmed(ack, exact, 5), { model: 'gpt-6.2-sol', effort: 'high' });
    assert.deepEqual(confirmed({ ...ack, mode: 'reset', effort: null }, reset, 5), {
      model: 'gpt-6.2-sol',
      effort: null,
    });
  });

  it('accepts a reset receipt after the advertised default changes', () => {
    const applied = { model: 'provider/model:max', effort: 'max' };
    assert.deepEqual(confirmed({ ...ack, ...applied, mode: 'reset' }, reset, 5), applied);
    assert.equal(confirmed({ ...ack, mode: 'reset', effort: 5 }, reset, 5), null);
    assert.equal(confirmed({ ...ack, mode: 'reset', agent: 'agent-a' }, reset, 5), null);
  });

  it('refuses an exact receipt for another message, model or effort', () => {
    const choice = { ...exact, model: 'provider/model:{effort}', effort: 'max' };
    const applied = { model: 'provider/model:max', effort: 'max' };
    assert.deepEqual(confirmed({ ...ack, ...applied }, choice, 5), applied);
    assert.equal(confirmed(ack, exact, 6), null);
    assert.equal(confirmed({ ...ack, model: 'gpt-6.3-astra' }, exact, 5), null);
    assert.equal(confirmed({ ...ack, effort: 'low' }, exact, 5), null);
    assert.equal(confirmed(undefined, exact, 5), null);
  });

  it('describes the request', () => {
    assert.equal(describeSelection(exact, 'Agent default'), 'gpt-6.2-sol · high');
    assert.equal(describeSelection(reset, 'Agent default'), 'Agent default');
  });
});
