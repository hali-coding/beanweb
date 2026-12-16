-- The organisation's shared drive: one tree of folders and text files that
-- everyone whose policy allows it sees at /shared on their desktop. Unlike
-- user_state, which is one blob per person, this is a row per file, because
-- two people working on two files must not be each other's conflict.

-- One row. Every change takes it FOR UPDATE and the next revision, so changes
-- happen one after another and revision order is commit order: "everything
-- after the last revision I saw" can never skip one still being committed.
CREATE TABLE shared_drive (
  id        boolean PRIMARY KEY DEFAULT true CHECK (id),
  revision  bigint NOT NULL DEFAULT 0,
  -- The newest deletion forgotten. Whoever last looked before it has to be
  -- sent everything again, or would never hear what went.
  purged    bigint NOT NULL DEFAULT 0
);
INSERT INTO shared_drive DEFAULT VALUES;

CREATE TABLE shared_nodes (
  -- Absolute within the drive, '/Reports/q3.txt'. The root is not a row.
  path           text PRIMARY KEY CHECK (path LIKE '/_%' AND octet_length(path) <= 1024),
  kind           text NOT NULL CHECK (kind IN ('dir', 'text')),
  content        text,
  -- The drive's revision when this row last changed. What If-Match names.
  version        bigint NOT NULL,
  -- A deleted row stays a while, without its content, so that a desktop asking
  -- what changed hears about it. Purged in time (store.mjs).
  deleted        boolean NOT NULL DEFAULT false,
  -- The name is kept beside the id: whose edit it was outlives their account.
  modified_by    bigint REFERENCES users (id) ON DELETE SET NULL,
  modified_name  text NOT NULL,
  modified_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shared_nodes_version ON shared_nodes (version);

-- Unioned like the rest of a policy: a group can only widen the default
-- (DEFAULT_SHARED_DRIVE).
ALTER TABLE group_policy
  ADD COLUMN shared_drive text NOT NULL DEFAULT 'none' CHECK (shared_drive IN ('none', 'read', 'write'));
