ALTER TABLE "team" ADD COLUMN "default_agent_roles" jsonb DEFAULT '[]'::jsonb NOT NULL;
