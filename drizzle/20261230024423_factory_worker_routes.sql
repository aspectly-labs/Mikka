-- target: MIKKA_DATABASE_URL
-- A Worker selects a harness and an exact model, never a server, secret or
-- machine. Versioned separately from its immutable prompt and skill digest.
CREATE TABLE factory_worker_routes (
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  worker_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  routing jsonb NOT NULL,
  PRIMARY KEY (owner_id, workspace_id, worker_id),
  CHECK (jsonb_typeof(routing) = 'object')
);
