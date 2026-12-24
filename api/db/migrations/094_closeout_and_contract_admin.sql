-- ════════════════════════════════════════════════════════════════════════════
-- 094 — bonds & insurance, claims, delay damages, warranties, closeout items
-- ════════════════════════════════════════════════════════════════════════════

-- ─── Bonds and insurance ─────────────────────────────────────────────────────
-- "Expired" is derived from expiry_date on read; it is not a stored state.
CREATE TABLE IF NOT EXISTS project_securities (
  id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id     UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind           VARCHAR(30)   NOT NULL
                 CHECK (kind IN ('performance_bond','payment_bond','advance_payment_bond','warranty_bond',
                                 'insurance_liability','insurance_builders_risk','insurance_workers_comp','insurance_professional')),
  provider       VARCHAR(255)  NOT NULL,
  reference      VARCHAR(255)  NOT NULL,
  amount         NUMERIC(18,2) NOT NULL CHECK (amount >= 0),
  effective_date DATE          NOT NULL,
  expiry_date    DATE,
  released_at    TIMESTAMPTZ,
  released_by    UUID          REFERENCES users(id) ON DELETE SET NULL,
  notes          TEXT,
  created_by     UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK (expiry_date IS NULL OR expiry_date >= effective_date)
);
CREATE INDEX IF NOT EXISTS idx_securities_project ON project_securities (tenant_id, project_id, expiry_date);

-- ─── Claims ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS claims (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id      UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  claim_no        INTEGER       NOT NULL,
  direction       VARCHAR(20)   NOT NULL CHECK (direction IN ('to_owner','from_subcontractor')),
  category        VARCHAR(20)   NOT NULL CHECK (category IN ('delay','disruption','scope','payment','other')),
  title           VARCHAR(255)  NOT NULL,
  description     TEXT,
  event_date      DATE          NOT NULL,
  notice_due      DATE,
  notice_date     DATE,
  amount_claimed  NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (amount_claimed >= 0),
  days_claimed    INTEGER       NOT NULL DEFAULT 0 CHECK (days_claimed >= 0),
  status          VARCHAR(20)   NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','submitted','settled','rejected','withdrawn')),
  settled_amount  NUMERIC(18,2) CHECK (settled_amount >= 0),
  settled_days    INTEGER       CHECK (settled_days >= 0),
  decision_notes  TEXT,
  -- Set when the settlement was written up as a change order, so its days are
  -- counted once: through the change order, not here as well.
  change_order_id UUID          REFERENCES change_orders(id) ON DELETE SET NULL,
  decided_by      UUID          REFERENCES users(id) ON DELETE SET NULL,
  decided_at      TIMESTAMPTZ,
  created_by      UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, project_id, claim_no)
);

-- ─── Delay damages ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS delay_damage_terms (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id      UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  completion_date DATE          NOT NULL,
  grace_days      INTEGER       NOT NULL DEFAULT 0 CHECK (grace_days >= 0),
  rate_per_day    NUMERIC(18,2) NOT NULL CHECK (rate_per_day > 0),
  cap_amount      NUMERIC(18,2) CHECK (cap_amount > 0),
  updated_by      UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, project_id)
);

-- ─── Warranties ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS warranties (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID         NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id      UUID         NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item            VARCHAR(255) NOT NULL,
  equipment_tag   VARCHAR(100),
  provider        VARCHAR(255) NOT NULL,
  start_date      DATE         NOT NULL,
  duration_months INTEGER      NOT NULL CHECK (duration_months > 0),
  terms           TEXT,
  created_by      UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_warranties_project ON warranties (tenant_id, project_id);

-- ─── Spare parts, training, manuals ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS closeout_items (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id    UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind          VARCHAR(20)   NOT NULL CHECK (kind IN ('spare_part','training','manual')),
  description   TEXT          NOT NULL,
  reference     VARCHAR(255),                       -- part number, course or document number
  qty_required  NUMERIC(12,2) NOT NULL DEFAULT 1 CHECK (qty_required > 0),
  qty_delivered NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (qty_delivered >= 0),
  due_date      DATE,
  delivered_on  DATE,           -- the latest delivery
  received_by   VARCHAR(255),
  created_by    UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_closeout_items_project ON closeout_items (tenant_id, project_id, kind);

-- A child row's tenant must equal its parent's. Foreign-key checks bypass RLS, so
-- without this a mistaken id could attach a row to another tenant's record.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('project_securities','project_id','projects'),
    ('claims','project_id','projects'),
    ('delay_damage_terms','project_id','projects'),
    ('warranties','project_id','projects'),
    ('closeout_items','project_id','projects')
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
  FOREACH t IN ARRAY ARRAY['project_securities','claims','delay_damage_terms','warranties','closeout_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.current_tenant_id'', TRUE)::uuid) WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', TRUE)::uuid)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO jarvis_app', t);
  END LOOP;
END $$;
