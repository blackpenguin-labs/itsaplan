-- Chat model/effort selection. Idempotent: a database that already has the
-- column, function and trigger is left exactly as it is.
ALTER TABLE "agent_chat_message" ADD COLUMN IF NOT EXISTS "selection" jsonb
  CHECK ("selection" IS NULL OR ("role" = 'assistant' AND jsonb_typeof("selection") = 'object'));
--> statement-breakpoint
DO $$
BEGIN
  IF to_regprocedure('keep_chat_selection()') IS NULL THEN
    CREATE FUNCTION keep_chat_selection() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      IF OLD.selection IS DISTINCT FROM NEW.selection THEN
        RAISE EXCEPTION 'Immutable chat selection';
      END IF;
      RETURN NEW;
    END $f$;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_trigger
    WHERE tgrelid = 'agent_chat_message'::regclass AND tgname = 'keep_chat_selection'
  ) THEN
    CREATE TRIGGER keep_chat_selection BEFORE UPDATE OF selection ON agent_chat_message
      FOR EACH ROW EXECUTE FUNCTION keep_chat_selection();
  END IF;
END $$;
