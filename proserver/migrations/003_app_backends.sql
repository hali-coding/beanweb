-- Pro apps (docs/pro-apps.md): the services the organisation runs for the
-- packages that come with one. proserver writes what an admin asked for;
-- prodeployer/ is the only thing that acts on it, and writes back what it did.
--
-- A spec is the manifest's backend block plus the package version it came
-- from: {"image","version","port","database","health","schemaVersion"}. It is
-- read from the catalogue on disk, never from the browser.
CREATE TABLE app_backends (
  app_id          text PRIMARY KEY,
  -- Names the database role and schema (app_<slug>) and the container.
  slug            text NOT NULL UNIQUE,
  -- The port the service is published on inside appsd, reached by the gateway.
  host_port       integer NOT NULL UNIQUE,
  -- What the admin asked for.
  desired         text NOT NULL CHECK (desired IN ('running', 'stopped')),
  desired_spec    jsonb NOT NULL,
  -- What is actually deployed, and what it replaced (the rollback target).
  current_spec    jsonb,
  previous_spec   jsonb,
  status          text NOT NULL CHECK (status IN ('pending', 'running', 'failed', 'stopped')),
  status_detail   text,
  -- Bumped by every admin request; the deployer records the one it last
  -- attempted, so a failed deploy is not retried every reconcile until an
  -- admin asks again.
  generation      integer NOT NULL DEFAULT 1,
  attempted       integer NOT NULL DEFAULT 0,
  -- Signs the identity the gateway hands this service. Handed to the
  -- container, never to a browser.
  gateway_secret  text NOT NULL,
  requested_by    bigint REFERENCES users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
