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
  const rows = await db.execute<Record<string, unknown>>(sql`
    SELECT
      (SELECT array_agg(format_type(atttypid, atttypmod)) FROM pg_attribute
        WHERE attrelid = 'agent_chat_message'::regclass AND attname = 'selection'
          AND NOT attisdropped) AS columns,
      (SELECT array_agg(pg_get_constraintdef(oid)) FROM pg_constraint
        WHERE conrelid = 'agent_chat_message'::regclass AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%selection%') AS checks,
      (SELECT array_agg(oid || ':' || pg_get_functiondef(oid)) FROM pg_proc
        WHERE proname = 'keep_chat_selection') AS functions,
      (SELECT array_agg(oid || ':' || tgenabled::text || ':' || pg_get_triggerdef(oid)) FROM pg_trigger
        WHERE tgrelid = 'agent_chat_message'::regclass AND tgname = 'keep_chat_selection') AS triggers
  `);
  return rows[0]!;
}

describe('chat selection migration', () => {
  it('is a no-op on a database that already has the column and trigger', async () => {
    const before = await shape();
    for (const objects of Object.values(before)) expect(objects).toHaveLength(1);
    for (let run = 0; run < 2; run++) {
      for (const statement of statements) await db.execute(sql.raw(statement));
    }
    expect(await shape()).toEqual(before);
  });
});
