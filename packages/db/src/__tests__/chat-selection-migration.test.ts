import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { db } from '../client';

const statements = readFileSync(
  join(import.meta.dir, '../../drizzle/0252_chat_selection.sql'),
  'utf8',
)
  .split('--> statement-breakpoint')
  .map((s) => s.trim())
  .filter(Boolean);

async function shape() {
  const rows = await db.execute<{ columns: number; checks: number; triggers: number }>(sql`
    SELECT
      (SELECT count(*)::int FROM information_schema.columns
        WHERE table_name = 'agent_chat_message' AND column_name = 'selection') AS columns,
      (SELECT count(*)::int FROM pg_constraint
        WHERE conrelid = 'agent_chat_message'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%selection%') AS checks,
      (SELECT count(*)::int FROM pg_trigger
        WHERE tgrelid = 'agent_chat_message'::regclass AND tgname = 'keep_chat_selection') AS triggers
  `);
  return rows[0];
}

describe('chat selection migration', () => {
  it('is a no-op on a database that already has the column and trigger', async () => {
    const before = await shape();
    expect(before).toEqual({ columns: 1, checks: 1, triggers: 1 });
    for (let run = 0; run < 2; run++) {
      for (const statement of statements) await db.execute(sql.raw(statement));
    }
    expect(await shape()).toEqual(before);
  });
});
