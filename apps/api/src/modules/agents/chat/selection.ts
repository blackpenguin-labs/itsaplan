import { HttpError } from '#shared/lib';
import type { AiAgentRow } from '../core/service';
import type { RunnerAgent } from '../runner/service';

type Options = { model: string; effort: string };
export type Selection = { version: 1; agent: 'codex' } & (
  { mode: 'reset' } | ({ mode: 'exact' } & Options)
);

// Only an authenticated long poll advertises support. Presence alone (an old
// runner also touches lastSeenAt) is insufficient. Process-local, fail closed.
const availableUntil = new Map<number, number>();

export function advertise(agent: RunnerAgent, protocol: string | null) {
  if (protocol !== 'codex-v1' || agent.username !== 'codex') return false;
  availableUntil.set(agent.id, Date.now() + 60_000);
  return true;
}

function allowed({ model, effort }: Options) {
  return (
    (model === 'gpt-6.3-astra' || model === 'gpt-6.2-sol') &&
    ['low', 'medium', 'high'].includes(effort)
  );
}

export function parseSelection(value: unknown): Selection {
  // Validate before any normalization can drop extra fields from a reset.
  const s = value as Selection;
  if (s?.version === 1 && s.agent === 'codex') {
    const size = Object.keys(s).length;
    if (s.mode === 'reset' && size === 3) return s;
    if (s.mode === 'exact' && size === 5 && allowed(s)) return s;
  }
  throw new HttpError(400, 'Unsupported chat selection');
}

export function requested(agent: AiAgentRow, value: unknown) {
  const selection = parseSelection(value);
  if (
    agent.username !== selection.agent ||
    agent.invocationUrl ||
    (availableUntil.get(agent.id) ?? 0) <= Date.now()
  ) {
    throw new HttpError(409, 'No compatible chat runner');
  }
  return selection;
}

export function checkReceipt(snapshot: unknown, id: number, value: unknown) {
  const s = parseSelection(snapshot);
  const applied = value as Options & {
    version: number;
    agent: string;
    mode: string;
    messageId: number;
  };
  if (
    applied?.messageId !== id ||
    applied.version !== s.version ||
    applied.agent !== s.agent ||
    applied.mode !== s.mode ||
    Object.keys(applied).length !== 6 ||
    !allowed(applied) ||
    (s.mode === 'exact' && (s.model !== applied.model || s.effort !== applied.effort))
  ) {
    throw new HttpError(400, 'Mismatched chat selection receipt');
  }
}
