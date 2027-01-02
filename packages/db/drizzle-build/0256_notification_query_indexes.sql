-- Indexes behind notification and discussion unread queries. Rollback:
-- packages/db/drizzle-build/rollback/0256_notification_query_indexes.sql.
CREATE INDEX IF NOT EXISTS "issue_watcher_user_idx" ON "issue_watcher" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notification_document_idx" ON "notification" USING btree ("document_id") WHERE "notification"."document_id" IS NOT NULL;--> statement-breakpoint
-- initiative_id arrives with upstream 0255_discussions; a legacy v2.0.0 upgrade test applies
-- this journal before that migration.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'notification'
      AND column_name = 'initiative_id'
  ) THEN
    CREATE INDEX IF NOT EXISTS "notification_user_initiative_idx" ON "notification" USING btree ("user_id", "workspace_id") WHERE "notification"."initiative_id" IS NOT NULL;
  END IF;
END $$;
