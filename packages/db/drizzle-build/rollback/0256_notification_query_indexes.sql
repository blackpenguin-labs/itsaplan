BEGIN;
DROP INDEX IF EXISTS "issue_watcher_user_idx";
DROP INDEX IF EXISTS "notification_document_idx";
DROP INDEX IF EXISTS "notification_user_initiative_idx";
DELETE FROM drizzle.__build_migrations WHERE created_at = 1798848000000;
COMMIT;
