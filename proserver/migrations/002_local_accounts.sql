-- Accounts for the `local` sign-in module: a name and a password held here,
-- for a BeanWeb without an identity provider. A local account signs in as an
-- ordinary `users` row (provider = the module's id, subject = this id), so
-- everything past sign-in -- sessions, groups, policy, the desktop -- is the
-- same as for anyone from Okta.
CREATE TABLE local_accounts (
  id              bigserial PRIMARY KEY,
  provider        text NOT NULL,
  username        text NOT NULL,              -- lower case; see auth/local.mjs
  display_name    text NOT NULL,
  -- Sent as the identity's groups on every sign-in, as an identity provider's
  -- claim would be. Memberships an admin adds through the API stay as well.
  groups          text[] NOT NULL DEFAULT '{}',
  password_hash   text NOT NULL,              -- scrypt$<logN>$<r>$<p>$<salt>$<key>
  -- Consecutive failures, for the lockout. Reset by a successful sign-in.
  failed_count    integer NOT NULL DEFAULT 0,
  last_failed_at  timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, username)
);
