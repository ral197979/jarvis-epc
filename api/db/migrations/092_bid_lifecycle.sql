-- ════════════════════════════════════════════════════════════════════════════
-- 092_bid_lifecycle.sql — bid stages, internal review, offers, award
-- ════════════════════════════════════════════════════════════════════════════
-- Proposals stay tenant-level records. The award link is therefore held on the
-- project (projects.source_proposal_id, UNIQUE), which also makes "one project
-- per proposal" a database guarantee rather than a service convention.
-- ════════════════════════════════════════════════════════════════════════════

ALTER TABLE proposals
  ADD COLUMN IF NOT EXISTS bid_stage          VARCHAR(30) NOT NULL DEFAULT 'opportunity'
    CHECK (bid_stage IN ('opportunity','prequalification','rfp_received','estimating','internal_review',
                         'submitted','clarification','best_and_final','preferred_bidder','negotiation','awarded')),
  ADD COLUMN IF NOT EXISTS estimate_id        UUID REFERENCES estimates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS contingency_pct    NUMERIC(5,2) CHECK (contingency_pct BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS margin_pct         NUMERIC(5,2) CHECK (margin_pct BETWEEN -100 AND 100),
  ADD COLUMN IF NOT EXISTS risk_summary       TEXT,
  ADD COLUMN IF NOT EXISTS review_status      VARCHAR(20) NOT NULL DEFAULT 'not_requested'
    CHECK (review_status IN ('not_requested','pending','approved','rejected')),
  ADD COLUMN IF NOT EXISTS review_notes       TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS bid_bond_required  BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS bid_bond_amount    NUMERIC(16,2) CHECK (bid_bond_amount >= 0),
  ADD COLUMN IF NOT EXISTS bid_bond_reference TEXT,
  ADD COLUMN IF NOT EXISTS bid_bond_expiry    DATE,
  ADD COLUMN IF NOT EXISTS award_reference    TEXT,
  ADD COLUMN IF NOT EXISTS contract_value     NUMERIC(16,2) CHECK (contract_value >= 0),
  ADD COLUMN IF NOT EXISTS awarded_at         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ntp_date           DATE;

-- Existing rows: place each bid at the stage its status already implies. Bids won
-- before this migration have no project and no recorded review; the award route
-- accepts them as they are so they can still be turned into projects.
UPDATE proposals SET bid_stage = 'submitted' WHERE status = 'submitted' AND bid_stage = 'opportunity';
UPDATE proposals SET bid_stage = 'awarded'   WHERE status = 'won'       AND bid_stage = 'opportunity';

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS source_proposal_id UUID REFERENCES proposals(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_projects_source_proposal
  ON projects (source_proposal_id) WHERE source_proposal_id IS NOT NULL;

-- Addenda, clarifications, contract exceptions and negotiation points.
CREATE TABLE IF NOT EXISTS proposal_log (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  proposal_id  UUID        NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  kind         VARCHAR(20) NOT NULL
               CHECK (kind IN ('prequalification','rfp','addendum','clarification','exception','negotiation')),
  reference    TEXT,
  subject      TEXT        NOT NULL,
  detail       TEXT,
  response     TEXT,
  due_date     DATE,
  status       VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by   UUID        REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_proposal_log ON proposal_log (tenant_id, proposal_id, created_at);

-- Our own price rounds. Round 1 is the submitted price; later rounds are BAFOs.
CREATE TABLE IF NOT EXISTS proposal_offers (
  id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  proposal_id  UUID          NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  round        INTEGER       NOT NULL CHECK (round >= 1),
  amount       NUMERIC(16,2) NOT NULL CHECK (amount >= 0),
  notes        TEXT,
  created_by   UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (proposal_id, round)
);

-- A child row's tenant must equal its parent's. Foreign-key checks bypass RLS, so
-- without this a mistaken id could attach a row to another tenant's record.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('proposal_log','proposal_id','proposals'),
    ('proposal_offers','proposal_id','proposals')
  ) AS x(child, col, parent) LOOP
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON %I (id, tenant_id)', r.parent || '_id_tenant_key', r.parent);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = r.child || '_' || r.col || '_in_tenant') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I, tenant_id) REFERENCES %I (id, tenant_id) ON DELETE CASCADE',
                     r.child, r.child || '_' || r.col || '_in_tenant', r.col, r.parent);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['proposal_log','proposal_offers'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.current_tenant_id'', TRUE)::uuid) WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', TRUE)::uuid)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO jarvis_app', t);
  END LOOP;
END $$;
