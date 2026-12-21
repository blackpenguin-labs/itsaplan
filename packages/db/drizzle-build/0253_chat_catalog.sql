CREATE TABLE agent_chat_catalog (
  agent_id integer PRIMARY KEY REFERENCES ai_agent(id) ON DELETE CASCADE,
  catalog jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);
