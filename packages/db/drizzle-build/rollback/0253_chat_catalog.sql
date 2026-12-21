BEGIN;
DROP TABLE agent_chat_catalog;
DELETE FROM drizzle.__build_migrations WHERE created_at = 1797885380162;
COMMIT;
