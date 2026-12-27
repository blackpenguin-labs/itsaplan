import { agentChatCatalog, aiAgent, db, type DbExecutor } from '@repo/db';
import { and, eq, exists, gt, sql } from 'drizzle-orm';
import {
  CATALOG_LIMIT,
  CATALOG_REJECTED,
  LEGACY_PROTOCOL,
  SELECTION_PROTOCOL,
  validCatalog,
  validReceipt,
  validSelection,
  type Applied,
  type Catalog,
  type Selection,
} from '@repo/agent-tools/chat-selection';
import { HttpError } from '#shared/lib';
import type { AiAgentRow } from '../core/service';
import type { RunnerAgent } from '../runner/service';

const expiresAt = sql`now() + interval '60 seconds'`;

export type Advertisement = { version: number; catalog?: Catalog };

async function withCurrentAgent(
  agent: RunnerAgent,
  run: (tx: DbExecutor) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: aiAgent.id })
      .from(aiAgent)
      .where(and(eq(aiAgent.id, agent.id), eq(aiAgent.username, agent.username)))
      .for('share');
    if (!current) return false;
    await run(tx);
    return true;
  });
}

export async function advertise(
  agent: RunnerAgent,
  protocol: string | null,
  catalog: unknown,
): Promise<Advertisement> {
  if (protocol !== SELECTION_PROTOCOL) {
    if (catalog != null)
      throw new HttpError(400, 'Unsupported chat catalog protocol', CATALOG_REJECTED);
    await withCurrentAgent(agent, async (tx) => {
      await tx.delete(agentChatCatalog).where(eq(agentChatCatalog.agentId, agent.id));
    });
    return { version: protocol === LEGACY_PROTOCOL ? 1 : 0 };
  }
  if (
    !validCatalog(catalog, agent.username) ||
    Buffer.byteLength(JSON.stringify(catalog)) > CATALOG_LIMIT
  )
    throw new HttpError(400, 'Invalid chat catalog', CATALOG_REJECTED);
  const stored = await withCurrentAgent(agent, async (tx) => {
    await tx
      .insert(agentChatCatalog)
      .values({ agentId: agent.id, catalog, expiresAt })
      .onConflictDoUpdate({ target: agentChatCatalog.agentId, set: { catalog, expiresAt } });
  });
  if (!stored) throw new HttpError(400, 'Invalid chat catalog', CATALOG_REJECTED);
  return { version: catalog.models.length ? 2 : 0, catalog };
}

// An older runner heartbeats without a catalog, so the one its claim stored is kept. Its
// heartbeats are as far apart as the catalog lasts, hence the grace after expiry.
export async function renewCatalog(agent: RunnerAgent) {
  await db
    .update(agentChatCatalog)
    .set({ expiresAt })
    .where(
      and(
        eq(agentChatCatalog.agentId, agent.id),
        sql`${agentChatCatalog.catalog}->>'agent' = ${agent.username}`,
        exists(
          db
            .select({ id: aiAgent.id })
            .from(aiAgent)
            .where(and(eq(aiAgent.id, agent.id), eq(aiAgent.username, agent.username))),
        ),
        gt(agentChatCatalog.expiresAt, sql`now() - interval '60 seconds'`),
      ),
    );
}

// Keep the reset target immutable even if a different catalog arrives during the turn.
export type Snapshot = Selection & { default?: Applied };

export function requested(agent: AiAgentRow, value: unknown): Snapshot {
  const options = agent.chatSelection;
  if (!options || agent.invocationUrl || agent.username !== (value as Selection)?.agent)
    throw new HttpError(409, 'No compatible chat runner');
  if (!validSelection(value, { ...options, version: 2, agent: agent.username }))
    throw new HttpError(400, 'Unsupported chat selection');
  return value.mode === 'reset' ? { ...value, default: options.default } : value;
}

export function claimedSelection(snapshot: Snapshot): Selection {
  const { version, agent, mode } = snapshot;
  return mode === 'reset' ? { version, agent, mode } : snapshot;
}

export function stillOffered(snapshot: Snapshot, catalog: Catalog) {
  if (!validSelection(claimedSelection(snapshot), catalog)) return false;
  return (
    snapshot.mode === 'exact' ||
    (snapshot.default?.model === catalog.default.model &&
      snapshot.default.effort === catalog.default.effort)
  );
}

export function checkReceipt(snapshot: unknown, id: number, value: unknown) {
  const s = snapshot as Snapshot | null;
  if (!s || !validReceipt(value, id, s, s.default))
    throw new HttpError(400, 'Mismatched chat selection receipt');
}
