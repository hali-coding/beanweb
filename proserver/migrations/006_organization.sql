-- The organisation: roles, an Everyone policy, accounts that can be turned off,
-- and a log of who changed what.
--
-- A fresh start, on purpose. Admin flags, groups, memberships and group
-- policies are dropped and not converted. People, their desktops, local names
-- and passwords, the shared drive and app services are untouched. The first
-- Administrator comes from BOOTSTRAP_ADMIN or from `accounts.mjs rescue`.

DROP TABLE group_policy;
DROP TABLE user_groups;
DROP TABLE groups;

ALTER TABLE users
  DROP COLUMN is_admin,
  ADD COLUMN disabled_at timestamptz,
  -- Null until the first sign-in: a local account is a user from the start.
  ALTER COLUMN last_login DROP NOT NULL,
  ALTER COLUMN last_login DROP DEFAULT;

-- An account's groups are ordinary memberships now, so it needs its user row
-- before anyone has signed in with it.
ALTER TABLE local_accounts DROP COLUMN groups;
INSERT INTO users (provider, subject, username, display_name)
  SELECT provider, id::text, username, display_name FROM local_accounts
  ON CONFLICT (provider, subject) DO NOTHING;

CREATE TABLE groups (
  id           bigserial PRIMARY KEY,
  name         text NOT NULL UNIQUE,
  -- Some identity providers send an id for a name (Entra ID); this is where a
  -- person writes down which group it is.
  description  text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- A membership is either the identity provider's (replaced on every sign-in
-- from the groups claim) or ours (left alone by sign-in).
CREATE TABLE user_groups (
  user_id   bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  group_id  bigint NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  source    text NOT NULL CHECK (source IN ('idp', 'local')),
  PRIMARY KEY (user_id, group_id, source)
);
CREATE INDEX user_groups_group ON user_groups (group_id);

-- A role is a name for a set of capabilities (roles.mjs). The server only ever
-- asks about capabilities, so a role an organisation makes itself would be one
-- more row here and nothing else. The built-in ones are not to be edited.
CREATE TABLE roles (
  id            text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{0,63}$'),
  name          text NOT NULL UNIQUE,
  description   text NOT NULL DEFAULT '',
  capabilities  text[] NOT NULL,
  built_in      boolean NOT NULL DEFAULT false,
  position      integer NOT NULL DEFAULT 100
);
INSERT INTO roles (id, name, description, capabilities, built_in, position) VALUES
  ('administrator', 'Administrator', 'Everything, including who holds a role.',
   '{directory.read,users.manage,groups.manage,policies.manage,roles.manage,audit.read,services.manage,desktop.unrestricted,apps.admin}', true, 1),
  ('user-manager', 'User manager', 'People, their accounts and which groups they are in.',
   '{directory.read,users.manage,groups.manage}', true, 2),
  ('policy-manager', 'Policy manager', 'What each group may do.',
   '{directory.read,policies.manage}', true, 3),
  ('auditor', 'Auditor', 'Sees everything here, the log included, and changes nothing.',
   '{directory.read,audit.read}', true, 4);

CREATE TABLE user_roles (
  user_id  bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role_id  text NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);
CREATE TABLE group_roles (
  group_id  bigint NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  role_id   text NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, role_id)
);

-- What people may do: one row for everyone (group_id NULL), which each group's
-- own row can only widen. See policy.mjs.
CREATE TABLE policies (
  group_id             bigint UNIQUE NULLS NOT DISTINCT REFERENCES groups (id) ON DELETE CASCADE,
  apps                 text[],              -- NULL means every app
  allow_install        boolean NOT NULL DEFAULT false,
  allow_factory_reset  boolean NOT NULL DEFAULT false,
  allow_shutdown       boolean NOT NULL DEFAULT false,
  allow_container      boolean NOT NULL DEFAULT false,
  shared_drive         text NOT NULL DEFAULT 'none' CHECK (shared_drive IN ('none', 'read', 'write')),
  startup              text[],              -- NULL leaves the user's own list
  priority             integer NOT NULL DEFAULT 100,  -- lowest wins for startup
  updated_at           timestamptz NOT NULL DEFAULT now()
);
INSERT INTO policies (group_id, apps) VALUES (NULL, '{tracker,styledit,terminal,preferences}');

-- Written in the transaction of the change it describes. The names are kept
-- as they were: the log outlives the people in it.
CREATE TABLE audit_log (
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  actor_id  bigint REFERENCES users (id) ON DELETE SET NULL,
  actor     text NOT NULL,
  action    text NOT NULL,
  target    text NOT NULL DEFAULT '',
  detail    jsonb
);
