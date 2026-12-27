-- target: MIKKA_DATABASE_URL

-- Eve owns the turn and delivery stream. These rows hold the person's Goal
-- selection and bind its decisions to turns actually admitted by Eve.
CREATE TABLE eve_bot_goals (
  session_id text NOT NULL REFERENCES eve_sessions(session_id) ON DELETE CASCADE,
  id uuid NOT NULL,
  objective text NOT NULL CHECK (length(btrim(objective)) BETWEEN 1 AND 10000),
  status text NOT NULL CHECK (status IN ('starting','active','pausing','paused','blocked','complete','cleared')),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  active_turn_id text,
  last_settled_turn_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id,id),
  CHECK (status IN ('active','pausing') OR active_turn_id IS NULL)
);

CREATE UNIQUE INDEX eve_bot_goals_visible
  ON eve_bot_goals(session_id) WHERE status <> 'cleared';

CREATE TABLE eve_bot_goal_operations (
  session_id text NOT NULL,
  operation_id uuid NOT NULL,
  goal_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  kind text NOT NULL CHECK (kind IN ('start','pause','resume','clear')),
  source_event_id uuid UNIQUE REFERENCES coordinator_events(id) ON DELETE CASCADE,
  target_turn_id text,
  request_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id,operation_id),
  FOREIGN KEY (session_id,goal_id) REFERENCES eve_bot_goals(session_id,id) ON DELETE CASCADE,
  CHECK ((kind = 'start') = (source_event_id IS NOT NULL)),
  CHECK (target_turn_id IS NULL OR kind = 'pause')
);

CREATE TABLE eve_bot_goal_turns (
  session_id text NOT NULL,
  turn_id text NOT NULL,
  goal_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  delivery_id text NOT NULL,
  outcome text CHECK (outcome IN ('completed','cancelled','failed')),
  result text CHECK (result IN ('complete','blocked')),
  result_call_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id,turn_id),
  UNIQUE (session_id,delivery_id),
  FOREIGN KEY (session_id,goal_id) REFERENCES eve_bot_goals(session_id,id) ON DELETE CASCADE,
  CHECK ((result IS NULL) = (result_call_id IS NULL))
);
