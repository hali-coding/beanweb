-- The sales pipeline. Additive only, like 002: version 1.0 of the service
-- keeps working against this schema, so a rollback is safe.

-- Everyone who has opened the CRM, so work can be assigned to a colleague. The
-- service only ever learns who is asking right now -- the gateway has no user
-- list to offer -- so it remembers them as they come. Seeded with the authors
-- of the notes already here.
CREATE TABLE people (
  sub           text PRIMARY KEY,      -- the identity's sub
  display_name  text NOT NULL,
  last_seen     timestamptz NOT NULL DEFAULT now()
);
INSERT INTO people (sub, display_name, last_seen)
SELECT DISTINCT ON (author_sub) author_sub, author_name, created_at
  FROM notes ORDER BY author_sub, created_at DESC;

CREATE TABLE deals (
  id                bigserial PRIMARY KEY,
  title             text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description       text CHECK (description IS NULL OR length(description) <= 4000),
  -- A lead arrives before its company is in the CRM, so who it is from is a
  -- name first and a link once there is something to link to. Deleting a
  -- company leaves its deals, with the name.
  company_id        bigint REFERENCES companies (id) ON DELETE SET NULL,
  customer          text CHECK (customer IS NULL OR length(customer) <= 200),
  contact_name      text CHECK (contact_name IS NULL OR length(contact_name) <= 200),
  contact_email     text CHECK (contact_email IS NULL OR length(contact_email) <= 320),
  contact_phone     text CHECK (contact_phone IS NULL OR length(contact_phone) <= 50),
  source            text NOT NULL DEFAULT 'other',
  stage             text NOT NULL DEFAULT 'incoming'
                    CHECK (stage IN ('incoming', 'qualified', 'proposal', 'negotiation', 'won', 'lost')),
  value             numeric(14, 2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  currency          text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  expected_close    date,
  next_step         text CHECK (next_step IS NULL OR length(next_step) <= 200),
  next_step_due     date,
  owner_sub         text REFERENCES people (sub),
  lost_reason       text,
  lost_note         text CHECK (lost_note IS NULL OR length(lost_note) <= 1000),
  stage_changed_at  timestamptz NOT NULL DEFAULT now(),
  last_activity_at  timestamptz NOT NULL DEFAULT now(),
  closed_at         timestamptz,
  -- Bumped by every edit; a PATCH names the one it was based on.
  version           integer NOT NULL DEFAULT 1,
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- The one thing a lost deal is still good for.
  CHECK (stage <> 'lost' OR lost_reason IS NOT NULL)
);
CREATE INDEX deals_stage ON deals (stage, last_activity_at DESC);
CREATE INDEX deals_company ON deals (company_id);

-- What happened, in order: comments people wrote and changes the service
-- recorded. Never edited or deleted on its own; it goes with what it is about.
CREATE TABLE events (
  id           bigserial PRIMARY KEY,
  deal_id      bigint REFERENCES deals (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('comment', 'change')),
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  author_sub   text NOT NULL,
  author_name  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_deal ON events (deal_id, id DESC);
