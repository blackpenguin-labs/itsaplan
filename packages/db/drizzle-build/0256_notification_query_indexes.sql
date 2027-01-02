-- Indexes behind notification and discussion unread queries. Rollback:
-- packages/db/drizzle-build/rollback/0256_notification_query_indexes.sql.
-- initiative_id comes from upstream 0255_discussions, whose journal runs before this one.
CREATE INDEX IF NOT EXISTS "notification_user_initiative_idx" ON "notification" USING btree ("user_id", "workspace_id") WHERE "notification"."initiative_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_watcher_user_idx" ON "issue_watcher" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notification_document_idx" ON "notification" USING btree ("document_id") WHERE "notification"."document_id" IS NOT NULL;
