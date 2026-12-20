import type { ChatAgent } from '@/lib/api/endpoints/agents';
import catalog from './chatModels.json';

type Options = { models: string[]; defaultModel: string };
const agents: Record<string, Options> = catalog.agents;
const models: Record<string, { label: string; efforts: string[] }> = catalog.models;

export type Selection = { version: 1; agent: string } & (
  { mode: 'reset' } | { mode: 'exact'; model: string; effort: string }
);

export type Applied = { model: string; effort: string };

export function optionsFor(agent: ChatAgent) {
  if (
    agent.kind !== 'external' ||
    agent.invocationUrl ||
    !agent.chatEnabled ||
    agent.teamId !== catalog.teamId ||
    !Object.hasOwn(agents, agent.username)
  )
    return undefined;
  return agents[agent.username].models.map((id) => ({ id, ...models[id] }));
}

export function validSelection(value: unknown, username: string): value is Selection {
  if (!value || typeof value !== 'object' || !Object.hasOwn(agents, username)) return false;
  const s = value as Selection;
  if (s.version !== catalog.version || s.agent !== username) return false;
  if (s.mode === 'reset') return Object.keys(s).length === 3;
  return (
    s.mode === 'exact' &&
    Object.keys(s).length === 5 &&
    agents[username].models.includes(s.model) &&
    models[s.model].efforts.includes(s.effort)
  );
}

export function confirmed(value: unknown, request: Selection, messageId: number): Applied | null {
  if (!value || typeof value !== 'object') return null;
  const ack = value as Applied & {
    messageId: number;
    agent: string;
    mode: string;
    version: number;
  };
  if (
    ack.messageId !== messageId ||
    ack.agent !== request.agent ||
    ack.version !== request.version ||
    ack.mode !== request.mode
  )
    return null;
  const id = request.mode === 'exact' ? request.model : agents[request.agent].defaultModel;
  if (request.mode === 'exact' && ack.effort !== request.effort) return null;
  if (!models[id].efforts.includes(ack.effort) || ack.model !== id.replace('{effort}', ack.effort))
    return null;
  return { model: ack.model, effort: ack.effort };
}

export function describe(request: Selection) {
  return request.mode === 'reset'
    ? 'Agentenstandard'
    : `${request.model.replace('{effort}', request.effort)} · ${request.effort}`;
}
