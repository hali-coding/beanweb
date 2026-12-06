-- Notes on a company: added in its own migration, and additive only, so the
-- code before it keeps working against the schema after it (expand/contract,
-- docs/pro-apps.md).
CREATE TABLE notes (
  id           bigserial PRIMARY KEY,
  company_id   bigint NOT NULL REFERENCES companies (id) ON DELETE CASCADE,
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  author_sub   text NOT NULL,
  author_name  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notes_company ON notes (company_id, created_at DESC);
