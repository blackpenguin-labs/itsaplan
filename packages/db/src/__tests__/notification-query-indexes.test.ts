import { expect, it } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from '../client';

it('has the indexes behind the notification and discussion queries', async () => {
  const rows = (await db.execute(sql`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname IN (
        'issue_watcher_user_idx',
        'notification_document_idx',
        'notification_user_initiative_idx'
      )
    ORDER BY indexname
  `)) as unknown as { indexname: string; indexdef: string }[];
  expect(rows.map((row) => row.indexname)).toEqual([
    'issue_watcher_user_idx',
    'notification_document_idx',
    'notification_user_initiative_idx',
  ]);
  expect(rows.find((row) => row.indexname === 'issue_watcher_user_idx')!.indexdef).toContain(
    'ON public.issue_watcher USING btree (user_id)',
  );
  const document = rows.find((row) => row.indexname === 'notification_document_idx')!.indexdef;
  expect(document).toContain('ON public.notification USING btree (document_id)');
  expect(document).toContain('WHERE (document_id IS NOT NULL)');
  const initiative = rows.find(
    (row) => row.indexname === 'notification_user_initiative_idx',
  )!.indexdef;
  expect(initiative).toContain('ON public.notification USING btree (user_id, workspace_id)');
  expect(initiative).toContain('WHERE (initiative_id IS NOT NULL)');
});
