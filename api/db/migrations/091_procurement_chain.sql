-- ════════════════════════════════════════════════════════════════════════════
-- 091_procurement_chain.sql — RFQ → leveled quotes → PO → FAT → delivery
-- ════════════════════════════════════════════════════════════════════════════
-- An equipment RFQ is a bid package with package_type='equipment'; there is no
-- second RFQ table. Awarding it raises a purchase order instead of a subcontract.
-- Every column added to an existing table is nullable or defaulted, so existing
-- rows are valid without a backfill.
-- ════════════════════════════════════════════════════════════════════════════

-- ─── Bid packages: equipment RFQs and long-lead flag ─────────────────────────
ALTER TABLE bid_packages
  ADD COLUMN IF NOT EXISTS package_type     VARCHAR(20) NOT NULL DEFAULT 'subcontract'
    CHECK (package_type IN ('subcontract','equipment')),
  ADD COLUMN IF NOT EXISTS required_on_site DATE,
  ADD COLUMN IF NOT EXISTS long_lead        BOOLEAN NOT NULL DEFAULT FALSE,
  -- The last rescinded award, if any. The package itself goes back to 'closed'.
  ADD COLUMN IF NOT EXISTS rescinded_reason TEXT,
  ADD COLUMN IF NOT EXISTS rescinded_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS rescinded_at     TIMESTAMPTZ;

-- ─── Bid evaluation ──────────────────────────────────────────────────────────
-- compliant is NULL until someone has checked it: "not checked" is not "failed".
ALTER TABLE bid_submissions
  ADD COLUMN IF NOT EXISTS compliant        BOOLEAN,
  ADD COLUMN IF NOT EXISTS compliance_notes TEXT,
  ADD COLUMN IF NOT EXISTS technical_score  NUMERIC(5,2) CHECK (technical_score BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS delivery_weeks   INTEGER CHECK (delivery_weeks >= 0),
  ADD COLUMN IF NOT EXISTS exclusions       TEXT,
  ADD COLUMN IF NOT EXISTS ranking          VARCHAR(20) CHECK (ranking IN ('preferred','runner_up'));

-- One preferred bidder and one runner-up per package.
CREATE UNIQUE INDEX IF NOT EXISTS uq_bid_submissions_ranking
  ON bid_submissions (bid_package_id, ranking) WHERE ranking IS NOT NULL;

-- Leveling: signed adjustments that make prices comparable like for like.
CREATE TABLE IF NOT EXISTS bid_leveling_items (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bid_submission_id UUID          NOT NULL REFERENCES bid_submissions(id) ON DELETE CASCADE,
  category          VARCHAR(20)   NOT NULL
                    CHECK (category IN ('scope_gap','exclusion','freight','tax','commercial','other')),
  description       TEXT          NOT NULL,
  amount            NUMERIC(18,2) NOT NULL,
  created_by        UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_bid_leveling_submission ON bid_leveling_items (tenant_id, bid_submission_id);

-- Price history. Round 1 is the original bid; later rounds are best-and-final offers.
CREATE TABLE IF NOT EXISTS bid_offers (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bid_submission_id UUID          NOT NULL REFERENCES bid_submissions(id) ON DELETE CASCADE,
  round             INTEGER       NOT NULL CHECK (round >= 1),
  amount            NUMERIC(18,2) NOT NULL CHECK (amount >= 0),
  notes             TEXT,
  created_by        UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (bid_submission_id, round)
);

-- ─── Purchase orders raised by an award ──────────────────────────────────────
ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS bid_submission_id UUID REFERENCES bid_submissions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS long_lead         BOOLEAN NOT NULL DEFAULT FALSE;
-- One live order per winning bid. A cancelled order does not count, so an award
-- can be rescinded and made again.
CREATE UNIQUE INDEX IF NOT EXISTS uq_purchase_orders_bid_submission
  ON purchase_orders (bid_submission_id) WHERE bid_submission_id IS NOT NULL AND status <> 'cancelled';

-- ─── Expediting milestones ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS po_milestones (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  purchase_order_id UUID         NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  kind              VARCHAR(30)  NOT NULL
                    CHECK (kind IN ('drawings_submitted','drawings_approved','fabrication_start','fat','ready_to_ship','shipped','delivered')),
  planned_date      DATE,
  forecast_date     DATE,
  actual_date       DATE,
  result            VARCHAR(20)  CHECK (result IN ('pass','fail','waived')),
  notes             TEXT,
  history           JSONB        NOT NULL DEFAULT '[]',   -- failed or waived results a later test replaced
  updated_by        UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (purchase_order_id, kind),
  -- Only a factory acceptance test has a verdict, and a waiver needs its reason.
  CHECK (result IS NULL OR kind = 'fat'),
  CHECK (result IS DISTINCT FROM 'waived' OR length(trim(coalesce(notes,''))) > 0)
);

-- An order is delivered by recording its delivery step, so orders that are still
-- open need one. The other steps are added only if someone asks to track them.
INSERT INTO po_milestones (tenant_id, purchase_order_id, kind)
SELECT tenant_id, id, 'delivered' FROM purchase_orders
 WHERE status NOT IN ('delivered','invoiced','closed','cancelled')
ON CONFLICT DO NOTHING;

-- ─── Vendor prequalification ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS vendor_prequalifications (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  vendor_id        UUID         NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  annual_revenue   NUMERIC(18,2),
  bonding_capacity NUMERIC(18,2),
  emr              NUMERIC(5,2) CHECK (emr >= 0),     -- experience modification rate
  trir             NUMERIC(6,2) CHECK (trir >= 0),    -- total recordable incident rate
  years_experience INTEGER      CHECK (years_experience >= 0),
  reference_projects TEXT,
  status           VARCHAR(20)  NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','qualified','conditional','rejected')),
  decision_notes   TEXT,
  expires_on       DATE,
  decided_by       UUID         REFERENCES users(id) ON DELETE SET NULL,
  decided_at       TIMESTAMPTZ,
  created_by       UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vendor_prequal_vendor ON vendor_prequalifications (tenant_id, vendor_id, created_at DESC);

-- A child row's tenant must equal its parent's. Foreign-key checks bypass RLS, so
-- without this a mistaken id could attach a row to another tenant's record.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('bid_leveling_items','bid_submission_id','bid_submissions'),
    ('bid_offers','bid_submission_id','bid_submissions'),
    ('po_milestones','purchase_order_id','purchase_orders'),
    ('vendor_prequalifications','vendor_id','vendors')
  ) AS x(child, col, parent) LOOP
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON %I (id, tenant_id)', r.parent || '_id_tenant_key', r.parent);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = r.child || '_' || r.col || '_in_tenant') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I, tenant_id) REFERENCES %I (id, tenant_id) ON DELETE CASCADE',
                     r.child, r.child || '_' || r.col || '_in_tenant', r.col, r.parent);
    END IF;
  END LOOP;
END $$;

-- ─── Row-Level Security ──────────────────────────────────────────────────────
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['bid_leveling_items','bid_offers','po_milestones','vendor_prequalifications'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.current_tenant_id'', TRUE)::uuid) WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', TRUE)::uuid)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO jarvis_app', t);
  END LOOP;
END $$;
