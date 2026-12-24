-- ════════════════════════════════════════════════════════════════════════════
-- 093 — drawing issue status, HAZOP, JHAs, work permits, toolbox talks,
--       performance guarantees
-- ════════════════════════════════════════════════════════════════════════════

-- ─── Drawing issue status ────────────────────────────────────────────────────
-- Moving a drawing to 'issued_for_construction' releases it to be built from, so
-- it is written only by POST /drawings/:id/issue. NULL means nobody recorded a
-- status, which is the truth for every drawing that predates this column.
ALTER TABLE drawings
  ADD COLUMN IF NOT EXISTS issue_status VARCHAR(30)
    CHECK (issue_status IN ('preliminary','issued_for_review','issued_for_approval','issued_for_construction','as_built')),
  ADD COLUMN IF NOT EXISTS issued_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS issued_at TIMESTAMPTZ,
  -- Every release so far: [{rev, status, by, at}]. A new revision clears the three
  -- columns above, and somebody may already have built from the old one.
  ADD COLUMN IF NOT EXISTS releases JSONB NOT NULL DEFAULT '[]'::jsonb;

-- ─── HAZOP ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS hazop_studies (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID         NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id   UUID         NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title        VARCHAR(255) NOT NULL,
  study_date   DATE,
  facilitator  VARCHAR(255),
  participants TEXT,
  created_by   UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hazop_studies_project ON hazop_studies (tenant_id, project_id);

CREATE TABLE IF NOT EXISTS hazop_items (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID         NOT NULL REFERENCES tenants(id)       ON DELETE CASCADE,
  study_id       UUID         NOT NULL REFERENCES hazop_studies(id) ON DELETE CASCADE,
  node           VARCHAR(255) NOT NULL,
  parameter      VARCHAR(100) NOT NULL,          -- flow, pressure, level, temperature …
  deviation      VARCHAR(100) NOT NULL,          -- no, more, less, reverse …
  cause          TEXT         NOT NULL,
  consequence    TEXT         NOT NULL,
  safeguards     TEXT,
  severity       SMALLINT     NOT NULL CHECK (severity   BETWEEN 1 AND 5),
  likelihood     SMALLINT     NOT NULL CHECK (likelihood BETWEEN 1 AND 5),
  recommendation TEXT,                           -- NULL: existing safeguards judged sufficient
  action_owner   VARCHAR(255),
  due_date       DATE,
  status         VARCHAR(10)  NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  resolution     TEXT,
  closed_by      UUID         REFERENCES users(id) ON DELETE SET NULL,
  closed_at      TIMESTAMPTZ,
  created_by     UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CHECK (status = 'open' OR length(trim(coalesce(resolution,''))) > 0)
);
CREATE INDEX IF NOT EXISTS idx_hazop_items_study ON hazop_items (tenant_id, study_id, status);

-- ─── Job hazard analyses ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS jhas (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID         NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id   UUID         NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task         VARCHAR(255) NOT NULL,
  location     VARCHAR(255),
  work_date    DATE,
  supervisor   VARCHAR(255),
  steps        JSONB        NOT NULL DEFAULT '[]',   -- [{ step, hazard, control }]
  status       VARCHAR(10)  NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved')),
  approved_by  UUID         REFERENCES users(id) ON DELETE SET NULL,
  approved_at  TIMESTAMPTZ,
  created_by   UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_jhas_project ON jhas (tenant_id, project_id, work_date DESC);

-- ─── Work permits ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS work_permits (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID         NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id   UUID         NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  permit_no    INTEGER      NOT NULL,
  permit_type  VARCHAR(30)  NOT NULL
               CHECK (permit_type IN ('hot_work','confined_space','excavation','work_at_height','electrical_isolation','lifting','general')),
  description  TEXT         NOT NULL,
  location     VARCHAR(255) NOT NULL,
  holder       VARCHAR(255) NOT NULL,
  precautions  TEXT,
  valid_from   TIMESTAMPTZ  NOT NULL,
  valid_to     TIMESTAMPTZ  NOT NULL,
  jha_id       UUID         REFERENCES jhas(id) ON DELETE SET NULL,
  status       VARCHAR(10)  NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','issued','closed','rejected')),
  decided_by   UUID         REFERENCES users(id) ON DELETE SET NULL,
  decided_at   TIMESTAMPTZ,
  closed_by    UUID         REFERENCES users(id) ON DELETE SET NULL,
  closed_at    TIMESTAMPTZ,
  created_by   UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, project_id, permit_no),
  CHECK (valid_to > valid_from)
);

-- ─── Toolbox talks ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS toolbox_talks (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID         NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id     UUID         NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  topic          VARCHAR(255) NOT NULL,
  held_on        DATE         NOT NULL,
  presenter      VARCHAR(255) NOT NULL,
  attendee_count INTEGER      NOT NULL CHECK (attendee_count > 0),
  attendees      TEXT,
  notes          TEXT,
  created_by     UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_toolbox_project ON toolbox_talks (tenant_id, project_id, held_on DESC);

-- ─── Performance guarantees ──────────────────────────────────────────────────
-- Pass/fail is derived from the measurement on read and never stored, so it can
-- never disagree with the numbers beside it.
CREATE TABLE IF NOT EXISTS performance_guarantees (
  id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID          NOT NULL REFERENCES tenants(id)  ON DELETE CASCADE,
  project_id       UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parameter        VARCHAR(255)  NOT NULL,
  unit             VARCHAR(50)   NOT NULL,
  guaranteed_value NUMERIC(18,4) NOT NULL,
  direction        VARCHAR(3)    NOT NULL CHECK (direction IN ('min','max')),
  tolerance_pct    NUMERIC(5,2)  NOT NULL DEFAULT 0 CHECK (tolerance_pct BETWEEN 0 AND 100),
  measured_value   NUMERIC(18,4),
  test_date        DATE,
  test_conditions  TEXT,
  created_by       UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK (measured_value IS NULL OR test_date IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_perf_guarantees_project ON performance_guarantees (tenant_id, project_id);

-- A child row's tenant must equal its parent's. Foreign-key checks bypass RLS, so
-- without this a mistaken id could attach a row to another tenant's record.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('hazop_studies','project_id','projects'),
    ('jhas','project_id','projects'),
    ('work_permits','project_id','projects'),
    ('toolbox_talks','project_id','projects'),
    ('performance_guarantees','project_id','projects'),
    ('hazop_items','study_id','hazop_studies')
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
  FOREACH t IN ARRAY ARRAY['hazop_studies','hazop_items','jhas','work_permits','toolbox_talks','performance_guarantees'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.current_tenant_id'', TRUE)::uuid) WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', TRUE)::uuid)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO jarvis_app', t);
  END LOOP;
END $$;
