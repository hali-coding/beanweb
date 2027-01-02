-- Drives: S3 buckets shown as folders in the root of the desktop. One with an
-- owner is that person's alone; one without is the organisation's, and is given
-- to everyone or to groups.
--
-- Both halves of the key are encrypted (vault.mjs) with a key that is not in
-- this database. `key_id` says which one.
CREATE TABLE drives (
  id           uuid PRIMARY KEY,
  owner_id     bigint REFERENCES users (id) ON DELETE CASCADE,
  name         text NOT NULL,
  endpoint     text NOT NULL,
  region       text NOT NULL,
  bucket       text NOT NULL,
  -- '' or 'some/folder/'.
  prefix       text NOT NULL DEFAULT '',
  path_style   boolean NOT NULL,
  read_only    boolean NOT NULL,
  -- Whether the bucket refuses to write over a newer version, as found by the
  -- test every save runs. Without that a drive is only ever read.
  safe_writes  boolean NOT NULL,
  key_id       text NOT NULL,
  access_key   bytea NOT NULL,
  secret_key   bytea NOT NULL,
  -- What everyone may do with an organisation's drive, a guest excepted.
  everyone     text NOT NULL DEFAULT 'none' CHECK (everyone IN ('none', 'read', 'write')),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX drives_shared_name ON drives (lower(name)) WHERE owner_id IS NULL;
CREATE UNIQUE INDEX drives_own_name ON drives (owner_id, lower(name)) WHERE owner_id IS NOT NULL;

CREATE TABLE drive_groups (
  drive_id  uuid NOT NULL REFERENCES drives (id) ON DELETE CASCADE,
  group_id  bigint NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  access    text NOT NULL CHECK (access IN ('read', 'write')),
  PRIMARY KEY (drive_id, group_id)
);
CREATE INDEX drive_groups_group ON drive_groups (group_id);

UPDATE roles SET capabilities = capabilities || '{drives.manage}' WHERE id = 'administrator';
-- Everyone's policy decides every setting, so it needs this one too.
UPDATE policies SET settings = settings || '{"allowOwnDrives":true}' WHERE everyone;
