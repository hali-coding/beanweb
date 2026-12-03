-- BeanWeb Pro, first schema. Applied once, in order, by db.mjs; never edit a
-- migration that has shipped -- add the next number instead.

CREATE TABLE users (
  id            bigserial PRIMARY KEY,
  provider      text NOT NULL,
  subject       text NOT NULL,
  username      text NOT NULL,
  display_name  text NOT NULL,
  email         text,
  -- Granted by another admin through the API. Admins named in config
  -- (ADMIN_GROUPS, ADMIN_SUBJECTS) are admins whatever this says.
  is_admin      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, subject)
);

CREATE TABLE groups (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- A membership is either the identity provider's (replaced on every sign-in
-- from the groups claim) or an admin's (left alone by sign-in).
CREATE TABLE user_groups (
  user_id   bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  group_id  bigint NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  source    text NOT NULL CHECK (source IN ('idp', 'local')),
  PRIMARY KEY (user_id, group_id, source)
);

-- What a group's members may do. Policies are unioned across a user's groups,
-- on top of the configured defaults; see policy.mjs.
CREATE TABLE group_policy (
  group_id             bigint PRIMARY KEY REFERENCES groups (id) ON DELETE CASCADE,
  apps                 text[],              -- NULL means every app
  allow_install        boolean NOT NULL DEFAULT false,
  allow_factory_reset  boolean NOT NULL DEFAULT false,
  allow_shutdown       boolean NOT NULL DEFAULT false,
  startup              text[],              -- NULL leaves the user's own list
  priority             integer NOT NULL DEFAULT 100,  -- lowest wins for startup
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- Only a hash of the token is kept: a database dump does not hand anyone a
-- live session.
CREATE TABLE sessions (
  token_hash   text PRIMARY KEY,
  user_id      bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen    timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expiry ON sessions (expires_at);

-- The client's records, one row per storage key (beanweb.fs.v1, …). `version`
-- is what If-Match is checked against.
CREATE TABLE user_state (
  user_id     bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  key         text NOT NULL,
  value       text NOT NULL,
  version     integer NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE TABLE user_payloads (
  user_id     bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  package_id  text NOT NULL,
  bytes       bytea NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, package_id)
);
