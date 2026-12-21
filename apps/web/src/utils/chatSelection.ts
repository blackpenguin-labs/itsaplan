import type { ChatAgent } from '@/lib/api/endpoints/agents';

export type Selection = { version: 2; agent: string } & (
  { mode: 'reset' } | { mode: 'exact'; model: string; effort: string }
);

export type ChatPrompt = { text: string; selection?: Selection };
export type Applied = { model: string | null; effort: string | null };
export type ChatCatalog = {
  default: Applied;
  models: { id: string; label: string; efforts: string[] }[];
};

export function optionsFor(agent: ChatAgent | null) {
  if (
    agent?.kind === 'external' &&
    !agent.invocationUrl &&
    agent.chatEnabled &&
    agent.chatSelection?.models.length
  )
    return agent.chatSelection;
}

export function validSelection(value: unknown, agent: ChatAgent): value is Selection {
  const options = optionsFor(agent);
  const s = value as Selection;
  if (!options || s?.version !== 2 || s.agent !== agent.username) return false;
  if (s.mode === 'reset') return Object.keys(s).length === 3;
  return (
    s.mode === 'exact' &&
    Object.keys(s).length === 5 &&
    options.models.some((model) => model.id === s.model && model.efforts.includes(s.effort))
  );
}

function resolved({ model, effort }: Applied) {
  return effort && model ? model.replaceAll('{effort}', effort) : model;
}

export function confirmed(value: unknown, request: Selection, messageId: number): Applied | null {
  const ack = value as Applied & Selection & { messageId: number };
  if (
    ack?.messageId !== messageId ||
    Object.keys(ack).length !== 6 ||
    ack.agent !== request.agent ||
    ack.version !== request.version ||
    ack.mode !== request.mode ||
    (ack.model !== null && typeof ack.model !== 'string') ||
    (ack.effort !== null && typeof ack.effort !== 'string')
  )
    return null;
  // The API checks reset receipts against the default captured when the turn was sent.
  if (
    request.mode === 'exact' &&
    (ack.model !== resolved(request) || ack.effort !== request.effort)
  )
    return null;
  return { model: ack.model, effort: ack.effort };
}

export function describe(request: Selection, agentDefault: string) {
  return request.mode === 'reset' ? agentDefault : `${resolved(request)} · ${request.effort}`;
}
