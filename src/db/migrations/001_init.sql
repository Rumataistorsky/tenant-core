-- Runs as the owner. The application connects as another role that owns nothing.

-- The club of the current transaction. Not set means NULL, and NULL matches no row.
CREATE FUNCTION app_current_club() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.club_id', true), '')::uuid $$;

-- The directory of clubs is the only table without a club_id. It holds nothing private.
CREATE TABLE clubs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$'),
  name text NOT NULL,
  custom_domain text UNIQUE CHECK (custom_domain = lower(custom_domain))
);

CREATE TABLE club_secrets (
  club_id uuid PRIMARY KEY REFERENCES clubs(id),
  webhook_key text NOT NULL
);

CREATE TABLE api_tokens (
  club_id uuid NOT NULL REFERENCES clubs(id),
  token_hash bytea NOT NULL,
  label text NOT NULL,
  PRIMARY KEY (club_id, token_hash)
);

-- Every table below has UNIQUE (club_id, id), and every reference carries the club with it.
-- A row that points at another club's row cannot be stored, whatever the application does.
CREATE TABLE players (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  club_id uuid NOT NULL REFERENCES clubs(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  PRIMARY KEY (club_id, id)
);

CREATE TABLE games (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  club_id uuid NOT NULL REFERENCES clubs(id),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  starts_at timestamptz NOT NULL,
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 500),
  price_cents integer NOT NULL CHECK (price_cents BETWEEN 0 AND 1000000),
  PRIMARY KEY (club_id, id)
);

CREATE TABLE registrations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  club_id uuid NOT NULL REFERENCES clubs(id),
  game_id uuid NOT NULL,
  player_id uuid NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  status text NOT NULL CHECK (status IN ('unpaid','waitlisted','paid','cancelled')),
  paid_cents integer NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  -- A late cancellation: the money comes back when the next player pays for a spot.
  held_refund_cents integer NOT NULL DEFAULT 0 CHECK (held_refund_cents >= 0),
  PRIMARY KEY (club_id, id),
  FOREIGN KEY (club_id, game_id) REFERENCES games (club_id, id),
  FOREIGN KEY (club_id, player_id) REFERENCES players (club_id, id)
);
CREATE UNIQUE INDEX one_active_registration ON registrations (club_id, game_id, player_id) WHERE status <> 'cancelled';

CREATE TABLE orders (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  club_id uuid NOT NULL REFERENCES clubs(id),
  registration_id uuid NOT NULL,
  credit_cents integer NOT NULL CHECK (credit_cents >= 0),
  due_cents integer NOT NULL CHECK (due_cents >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','credited','cancelled')),
  checkout_url text,
  PRIMARY KEY (club_id, id),
  FOREIGN KEY (club_id, registration_id) REFERENCES registrations (club_id, id)
);
CREATE UNIQUE INDEX one_open_order ON orders (club_id, registration_id) WHERE status = 'open';

CREATE TABLE payment_events (
  club_id uuid NOT NULL REFERENCES clubs(id),
  event_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (club_id, event_id)
);

CREATE TABLE payments (
  club_id uuid NOT NULL REFERENCES clubs(id),
  provider_payment_id text NOT NULL,
  order_id uuid,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  outcome text NOT NULL CHECK (outcome IN ('spot','credit','unmatched')),
  PRIMARY KEY (club_id, provider_payment_id),
  FOREIGN KEY (club_id, order_id) REFERENCES orders (club_id, id)
);

-- Credit is never a number that gets overwritten. It is the sum of these lines.
CREATE TABLE credit_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY,
  club_id uuid NOT NULL REFERENCES clubs(id),
  player_id uuid NOT NULL,
  delta_cents integer NOT NULL CHECK (delta_cents <> 0),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (club_id, id),
  FOREIGN KEY (club_id, player_id) REFERENCES players (club_id, id)
);
CREATE INDEX credit_by_player ON credit_ledger (club_id, player_id);

-- Row-level security on every table that has a club_id. FORCE applies it to the owner too.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.table_name FROM information_schema.columns c
           WHERE c.table_schema = 'public' AND c.column_name = 'club_id' LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY own_club ON %I USING (club_id = app_current_club()) WITH CHECK (club_id = app_current_club())', t);
  END LOOP;
END $$;

-- The application gets only what it uses. The money tables can be added to, never changed.
GRANT USAGE ON SCHEMA public TO :app_role;
GRANT SELECT ON clubs, club_secrets, api_tokens TO :app_role;
GRANT SELECT, INSERT ON players, games, payment_events, payments, credit_ledger TO :app_role;
GRANT UPDATE (title) ON games TO :app_role; -- SELECT ... FOR UPDATE needs some UPDATE right
GRANT SELECT, INSERT, UPDATE ON registrations, orders TO :app_role;
