-- Chat model/effort selection. Idempotent: a database that already has the
-- column, function and trigger is left unchanged.
ALTER TABLE "agent_chat_message" ADD COLUMN IF NOT EXISTS "selection" jsonb
  CHECK ("selection" IS NULL OR ("role" = 'assistant' AND jsonb_typeof("selection") = 'object'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION keep_chat_selection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.selection IS DISTINCT FROM NEW.selection THEN
    RAISE EXCEPTION 'Immutable chat selection';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER keep_chat_selection BEFORE UPDATE OF selection ON agent_chat_message
  FOR EACH ROW EXECUTE FUNCTION keep_chat_selection();
