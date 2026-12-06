-- Mini CRM, first schema. Lives in the app's own schema (search_path is set
-- by db.mjs); never edit a migration that has shipped -- add the next number.
CREATE TABLE companies (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  website     text CHECK (website IS NULL OR length(website) <= 500),
  created_by  text NOT NULL,           -- the identity's sub
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX companies_name ON companies (lower(name));

CREATE TABLE contacts (
  id          bigserial PRIMARY KEY,
  company_id  bigint NOT NULL REFERENCES companies (id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  title       text CHECK (title IS NULL OR length(title) <= 200),
  email       text CHECK (email IS NULL OR length(email) <= 320),
  phone       text CHECK (phone IS NULL OR length(phone) <= 50),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contacts_company ON contacts (company_id);
