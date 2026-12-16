-- Customer complaints: received, acknowledged, investigated, resolved, and
-- closed once the customer has been told. Additive only.
CREATE TABLE complaints (
  id                bigserial PRIMARY KEY,
  subject           text NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  description       text CHECK (description IS NULL OR length(description) <= 4000),
  -- What the customer asked for, which is not always what they are given.
  wanted            text CHECK (wanted IS NULL OR length(wanted) <= 1000),
  company_id        bigint REFERENCES companies (id) ON DELETE SET NULL,
  customer          text CHECK (customer IS NULL OR length(customer) <= 200),
  contact_name      text CHECK (contact_name IS NULL OR length(contact_name) <= 200),
  contact_email     text CHECK (contact_email IS NULL OR length(contact_email) <= 320),
  contact_phone     text CHECK (contact_phone IS NULL OR length(contact_phone) <= 50),
  channel           text NOT NULL DEFAULT 'other',
  category          text NOT NULL DEFAULT 'other',
  priority          text NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'high', 'normal', 'low')),
  status            text NOT NULL DEFAULT 'new'
                    CHECK (status IN ('new', 'acknowledged', 'investigating', 'waiting', 'resolved', 'closed')),
  owner_sub         text REFERENCES people (sub),
  ack_due_at        timestamptz NOT NULL,
  due_at            timestamptz NOT NULL,
  acknowledged_at   timestamptz,
  resolved_at       timestamptz,
  closed_at         timestamptz,
  resolution        text CHECK (resolution IS NULL OR length(resolution) <= 4000),
  root_cause        text CHECK (root_cause IS NULL OR length(root_cause) <= 1000),
  reopened          integer NOT NULL DEFAULT 0,
  version           integer NOT NULL DEFAULT 1,
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- Nothing is resolved without saying how.
  CHECK (status NOT IN ('resolved', 'closed') OR resolution IS NOT NULL)
);
CREATE INDEX complaints_status ON complaints (status, due_at);
CREATE INDEX complaints_company ON complaints (company_id);

ALTER TABLE events ADD COLUMN complaint_id bigint REFERENCES complaints (id) ON DELETE CASCADE;
ALTER TABLE events ADD CONSTRAINT events_subject CHECK (num_nonnulls(deal_id, complaint_id) = 1);
CREATE INDEX events_complaint ON events (complaint_id, id DESC);
