-- Token Commons — PostgreSQL schema
-- ARCHITECTURE.md §3. Managed PostgreSQL is specified at ARCHITECTURE.md:45.
--
-- Conventions:
--   * text ids with a type prefix (acc_, tok_, take_, ...) generated in app code,
--     so the same id works across environments and is readable in logs.
--   * timestamptz everywhere; the app writes ISO-8601 UTC.
--   * jsonb for structured payloads so they can be queried, not just stored.
--   * booleans are real booleans, not 0/1 integers.
--   * token amounts are numeric/text, never floating point.

CREATE TABLE IF NOT EXISTS accounts (
  id                text PRIMARY KEY,
  display_name      text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  -- PRODUCT §6: connecting a wallet never publishes portfolio or trade history.
  -- This records an explicit opt-in only; it defaults to false and nothing is
  -- published anywhere until the user turns it on.
  publish_activity  boolean NOT NULL DEFAULT false
);

-- Additive migration for databases created before the disclosure setting.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS publish_activity boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS wallet_identities (
  id                      text PRIMARY KEY,
  account_id              text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  network                 text NOT NULL,
  wallet_address          text NOT NULL,
  verified_at             timestamptz NOT NULL DEFAULT now(),
  is_payout_wallet        boolean NOT NULL DEFAULT false,
  UNIQUE (network, wallet_address)
);
CREATE INDEX IF NOT EXISTS idx_wallet_account ON wallet_identities(account_id);

-- At most one payout wallet per account per network.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_payout_per_account_network
  ON wallet_identities(account_id, network)
  WHERE is_payout_wallet = true;

CREATE TABLE IF NOT EXISTS tokens (
  id               text PRIMARY KEY,
  network          text NOT NULL,
  address          text NOT NULL,
  symbol           text NOT NULL,
  name             text NOT NULL,
  coingecko_id     text,
  decimals         integer,
  metadata_source  text NOT NULL,
  is_demo          boolean NOT NULL DEFAULT false,
  UNIQUE (network, address)
);

CREATE TABLE IF NOT EXISTS market_snapshots (
  id             text PRIMARY KEY,
  token_id       text NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  provider       text NOT NULL,
  payload_json   jsonb NOT NULL,
  observed_at    timestamptz,
  retrieved_at   timestamptz NOT NULL DEFAULT now(),
  source_endpoint text NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshot_token ON market_snapshots(token_id, retrieved_at DESC);

-- Cached token profile metadata (PRODUCT §8 layer 1, §11; #15).
-- Populated by `npm run refresh:token-profiles` (and seed), never fetched per page view.
CREATE TABLE IF NOT EXISTS token_profiles (
  id               text PRIMARY KEY,
  token_id         text NOT NULL UNIQUE REFERENCES tokens(id) ON DELETE CASCADE,
  provider         text NOT NULL,
  source_endpoint  text NOT NULL,
  payload_json     jsonb NOT NULL,
  observed_at      timestamptz,
  retrieved_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_token_profiles_token ON token_profiles(token_id);

-- Cached Solana onchain pool liquidity snapshots (PRODUCT §9 #3, §11; ARCH §6; #25).
-- Stored strictly separately from `market_snapshots` (/coins/markets) so
-- liquidity and market-snapshot provenance are never merged or fabricated.
CREATE TABLE IF NOT EXISTS pool_snapshots (
  id               text PRIMARY KEY,
  token_id         text NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  provider         text NOT NULL,
  source_endpoint  text NOT NULL,
  pool_address     text NOT NULL,
  pool_name        text NOT NULL,
  dex              text NOT NULL,
  reserve_in_usd   double precision,
  volume_24h_usd   double precision,
  payload_json     jsonb NOT NULL,
  observed_at      timestamptz,
  retrieved_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pool_snapshots_token
  ON pool_snapshots(token_id, retrieved_at DESC);

CREATE TABLE IF NOT EXISTS token_events (
  id               text PRIMARY KEY,
  token_id         text NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  event_type       text NOT NULL,
  title            text NOT NULL,
  summary          text,
  source_provider  text NOT NULL,
  source_ref       text,
  source_url       text,
  occurred_at      timestamptz,
  published_at     timestamptz,
  retrieved_at     timestamptz NOT NULL DEFAULT now(),
  payload_json     jsonb,
  matched_by       text,
  is_demo          boolean NOT NULL DEFAULT false
);
ALTER TABLE token_events ADD COLUMN IF NOT EXISTS matched_by text;
CREATE INDEX IF NOT EXISTS idx_events_token ON token_events(token_id, retrieved_at DESC);

-- Health log for integrated RSS news feeds (#26).
-- A feed outage surfaces as a source-health line on the timeline rather than
-- silently presenting an empty feed.
CREATE TABLE IF NOT EXISTS news_source_health (
  feed_id         text PRIMARY KEY,
  provider        text NOT NULL,
  feed_url        text NOT NULL,
  status          text NOT NULL CHECK (status IN ('ok', 'error')),
  items_fetched   integer NOT NULL DEFAULT 0,
  items_matched   integer NOT NULL DEFAULT 0,
  error_message   text,
  checked_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS takes (
  id                            text PRIMARY KEY,
  token_id                      text NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  author_type                   text NOT NULL CHECK (author_type IN ('human','agent')),
  author_id                     text NOT NULL,
  title                         text NOT NULL,
  body                          text NOT NULL,
  stance                        text NOT NULL CHECK (stance IN ('bullish','bearish','neutral')),
  horizon_type                  text NOT NULL CHECK (horizon_type IN ('duration','timestamp')),
  horizon_value                 text NOT NULL,
  horizon_at                    timestamptz NOT NULL,
  invalidation_conditions_json  jsonb NOT NULL DEFAULT '[]'::jsonb,
  forecast_spec_json            jsonb,
  forecast_compiled_json        jsonb,
  baseline_snapshot_id          text REFERENCES market_snapshots(id),
  status                        text NOT NULL DEFAULT 'open'
                                  CHECK (status IN ('open','resolved','withdrawn','superseded')),
  parent_take_id                text REFERENCES takes(id),
  version_of_take_id            text REFERENCES takes(id),
  is_demo                       boolean NOT NULL DEFAULT false,
  created_at                    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE takes ADD COLUMN IF NOT EXISTS forecast_compiled_json jsonb;
-- No uniqueness on token_id or (token_id, author_id): many competing root Takes allowed (D-011).
CREATE INDEX IF NOT EXISTS idx_takes_token ON takes(token_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_takes_parent ON takes(parent_take_id);
-- A revision points at the version it supersedes (PRODUCT §4). Separate from
-- parent_take_id, which is a fork: a fork is a new argument, a revision is the
-- same argument restated, and the two must not be queried as one thing.
CREATE INDEX IF NOT EXISTS idx_takes_version_of ON takes(version_of_take_id);

CREATE TABLE IF NOT EXISTS take_evidence (
  id            text PRIMARY KEY,
  take_id       text NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  kind          text NOT NULL,
  claim         text NOT NULL,
  provider      text NOT NULL,
  source_ref    text,
  source_url    text,
  observed_at   timestamptz,
  retrieved_at  timestamptz NOT NULL DEFAULT now(),
  payload_json  jsonb
);
CREATE INDEX IF NOT EXISTS idx_evidence_take ON take_evidence(take_id);

CREATE TABLE IF NOT EXISTS take_event_links (
  take_id       text NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  event_id      text NOT NULL REFERENCES token_events(id) ON DELETE CASCADE,
  relationship  text NOT NULL DEFAULT 'context'
                  CHECK (relationship IN ('supports','contradicts','context')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (take_id, event_id)
);

CREATE TABLE IF NOT EXISTS take_endorsements (
  take_id     text NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  account_id  text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (take_id, account_id)
);

CREATE TABLE IF NOT EXISTS take_challenges (
  id                 text PRIMARY KEY,
  take_id            text NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  author_type        text NOT NULL CHECK (author_type IN ('human','agent')),
  author_id          text NOT NULL,
  body               text NOT NULL,
  evidence_refs_json jsonb,
  response_body      text,
  responded_at       timestamptz,
  response_edited_at timestamptz,
  is_demo            boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE take_challenges ADD COLUMN IF NOT EXISTS response_edited_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_challenge_take ON take_challenges(take_id, created_at DESC);

-- PRODUCT §9: an in-app indication that someone challenged, forked, or answered
-- your challenge on a Take. Deliberately not email or push: the record lives
-- with the recipient account, and a reader can only mark their own rows read.
CREATE TABLE IF NOT EXISTS notifications (
  id                    text PRIMARY KEY,
  recipient_account_id  text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind                  text NOT NULL CONSTRAINT notifications_kind_check
                          CHECK (kind IN ('challenge','fork','challenge_response')),
  actor_account_id      text REFERENCES accounts(id) ON DELETE SET NULL,
  take_id               text NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  challenge_id          text REFERENCES take_challenges(id) ON DELETE CASCADE,
  read_at               timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('challenge','fork','challenge_response'));
CREATE INDEX IF NOT EXISTS idx_notifications_recipient
  ON notifications(recipient_account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agents (
  id                   text PRIMARY KEY,
  name                 text NOT NULL,
  operator_account_id  text REFERENCES accounts(id),
  description          text NOT NULL,
  model_label          text NOT NULL,
  mandate_json         jsonb,
  is_demo              boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- ARCHITECTURE §3: trace an agent Take back to the snapshot that produced it.
CREATE TABLE IF NOT EXISTS agent_runs (
  id                 text PRIMARY KEY,
  agent_id           text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  token_id           text NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  input_snapshot_id  text REFERENCES market_snapshots(id),
  output_take_id     text REFERENCES takes(id) ON DELETE SET NULL,
  status             text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending','running','published','abstained','failed')),
  abstain_reason     text,
  prompt_meta_json   jsonb,
  created_at         timestamptz NOT NULL DEFAULT now()
);
-- A failed run is not an abstention: "the agent declined" and "the run broke"
-- must be distinguishable in the audit trail.
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS failure_reason text;
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS take_evaluations (
  id                        text PRIMARY KEY,
  take_id                   text NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  evaluation_policy_version text NOT NULL,
  baseline_snapshot_id      text,
  evaluation_snapshot_id    text,
  metric                    text,
  operator                  text,
  target                    text,
  baseline_value            double precision,
  observed_value            double precision,
  result                    text NOT NULL
                              CHECK (result IN ('met','not_met','inconclusive','not_evaluable')),
  methodology_json          jsonb NOT NULL,
  evaluated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_eval_take_policy
  ON take_evaluations(take_id, evaluation_policy_version);

CREATE TABLE IF NOT EXISTS trade_intents (
  id            text PRIMARY KEY,
  account_id    text NOT NULL REFERENCES accounts(id),
  take_id       text REFERENCES takes(id) ON DELETE SET NULL,
  token_id      text NOT NULL REFERENCES tokens(id),
  action        text NOT NULL CHECK (action IN ('buy','sell')),
  input_mint    text NOT NULL,
  output_mint   text NOT NULL,
  input_amount  text NOT NULL,
  quote_json    jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'quoted'
                  CHECK (status IN ('quoted','awaiting_signature','submitted','confirmed','failed')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trade_receipts (
  id                  text PRIMARY KEY,
  trade_intent_id     text NOT NULL REFERENCES trade_intents(id) ON DELETE CASCADE,
  signature           text NOT NULL UNIQUE,
  slot                bigint,
  confirmation_status text NOT NULL,
  confirmed_at        timestamptz
);

-- ARCHITECTURE §3: direct, verified, non-custodial contribution support.
CREATE TABLE IF NOT EXISTS support_intents (
  id                       text PRIMARY KEY,
  payer_account_id         text NOT NULL REFERENCES accounts(id),
  payer_wallet_address     text NOT NULL,
  target_type              text NOT NULL CHECK (target_type IN ('take','challenge')),
  target_take_id           text REFERENCES takes(id) ON DELETE CASCADE,
  target_challenge_id      text REFERENCES take_challenges(id) ON DELETE CASCADE,
  recipient_account_id     text NOT NULL REFERENCES accounts(id),
  recipient_wallet_address text NOT NULL,
  network                  text NOT NULL,
  token_mint               text NOT NULL,
  amount_atomic            numeric(40,0) NOT NULL,
  status                   text NOT NULL DEFAULT 'awaiting_signature'
                             CHECK (status IN ('awaiting_signature','submitted','confirmed','failed')),
  tx_signature             text UNIQUE,
  created_at               timestamptz NOT NULL DEFAULT now(),
  confirmed_at             timestamptz,
  -- exactly one target, never both and never neither
  CONSTRAINT support_exactly_one_target CHECK (
    (target_take_id IS NOT NULL)::int + (target_challenge_id IS NOT NULL)::int = 1
  ),
  -- a payer cannot support themself
  CONSTRAINT support_no_self_payment CHECK (payer_account_id <> recipient_account_id)
);
CREATE INDEX IF NOT EXISTS idx_support_target_take ON support_intents(target_take_id);
CREATE INDEX IF NOT EXISTS idx_support_target_challenge ON support_intents(target_challenge_id);

CREATE TABLE IF NOT EXISTS paper_positions (
  id                   text PRIMARY KEY,
  account_id           text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  take_id              text NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  direction            text NOT NULL CHECK (direction IN ('supports','opposes')),
  entry_price          double precision,
  entry_at             timestamptz NOT NULL DEFAULT now(),
  size_quote_currency  double precision,
  status               text NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open','closed','resolved')),
  resolved_price       double precision,
  resolved_at          timestamptz
);

CREATE TABLE IF NOT EXISTS nonces (
  nonce           text PRIMARY KEY,
  wallet_address  text NOT NULL,
  message         text NOT NULL,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz
);

-- On-chain Take attestation records (PRODUCT §4, ARCHITECTURE §8, D-001, #20).
-- Tracks pre-broadcast submission, confirmed PDA publication, and failed-write
-- retry state. Authoritative verification always compares against the chain PDA.
CREATE TABLE IF NOT EXISTS take_attestations (
  id              text PRIMARY KEY,
  take_id         text NOT NULL UNIQUE REFERENCES takes(id) ON DELETE CASCADE,
  network         text NOT NULL,
  program_id      text NOT NULL,
  pda_address     text NOT NULL,
  author_wallet   text NOT NULL,
  author_kind     integer NOT NULL CHECK (author_kind IN (0, 1)),
  take_id_hash    text NOT NULL,
  content_hash    text NOT NULL,
  schema_version  text NOT NULL,
  status          text NOT NULL DEFAULT 'submitted'
                    CHECK (status IN ('submitted','confirmed','failed')),
  tx_signature    text UNIQUE,
  slot            bigint,
  published_at    timestamptz,
  error_message   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_take_attestations_pda ON take_attestations(pda_address);
