-- Policies with names of their own, given to groups, in place of one per group.
--
-- `settings` holds only what a policy decides (policy.mjs has the keys). What is
-- not in it is as in Everyone's, which decides everything. So a policy can now
-- take away as well as give, where a group could only add.
ALTER TABLE policies RENAME TO old_policies;
ALTER INDEX policies_group_id_key RENAME TO old_policies_group_id_key;

CREATE TABLE policies (
  id           bigserial PRIMARY KEY,
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  settings     jsonb NOT NULL DEFAULT '{}',
  everyone     boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX policies_name ON policies (lower(name));
CREATE UNIQUE INDEX policies_everyone ON policies (everyone) WHERE everyone;

CREATE TABLE group_policies (
  group_id   bigint NOT NULL REFERENCES groups (id) ON DELETE CASCADE,
  policy_id  bigint NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, policy_id)
);
CREATE INDEX group_policies_policy ON group_policies (policy_id);

-- Everyone's as migration 006 made it was nobody's decision, and is replaced by
-- an open one. One that somebody has changed stays as they left it.
CREATE TEMP TABLE was ON COMMIT DROP AS
  SELECT *, (apps IS NOT DISTINCT FROM '{tracker,styledit,terminal,preferences}'::text[]
             AND NOT allow_install AND NOT allow_factory_reset AND NOT allow_shutdown
             AND shared_drive = 'none' AND startup IS NULL) AS untouched
  FROM old_policies WHERE group_id IS NULL;

INSERT INTO policies (name, description, everyone, settings)
  SELECT 'Everyone', 'What everyone gets, unless a policy of one of their groups says otherwise.', true,
    CASE WHEN untouched THEN
      '{"apps":"*","allowInstall":true,"allowFactoryReset":true,"allowShutdown":true,"sharedDrive":"write","startup":"own"}'::jsonb
    ELSE jsonb_build_object(
      'apps', coalesce(to_jsonb(apps), '"*"'), 'allowInstall', allow_install, 'allowFactoryReset', allow_factory_reset,
      'allowShutdown', allow_shutdown, 'sharedDrive', shared_drive, 'startup', coalesce(to_jsonb(startup), '"own"'))
    END
  FROM was;

-- A group's own policy becomes one of the same name. It only ever added to
-- Everyone's, so what it gave is written down and what it left alone is not:
-- under the new rule that would be taking it away.
CREATE TEMP TABLE converted ON COMMIT DROP AS
  SELECT p.group_id,
    CASE WHEN lower(g.name) = 'everyone' OR count(*) OVER (PARTITION BY lower(g.name)) > 1
      THEN g.name || ' (' || g.id || ')' ELSE g.name END AS name,
    jsonb_strip_nulls(jsonb_build_object(
      'apps', CASE
        WHEN p.apps IS NULL THEN '"*"'::jsonb
        WHEN NOT was.untouched AND was.apps IS NOT NULL AND NOT p.apps <@ was.apps
          THEN to_jsonb(ARRAY(SELECT DISTINCT unnest(was.apps || p.apps) ORDER BY 1)) END,
      'allowInstall', CASE WHEN p.allow_install THEN true END,
      'allowFactoryReset', CASE WHEN p.allow_factory_reset THEN true END,
      'allowShutdown', CASE WHEN p.allow_shutdown THEN true END,
      'sharedDrive', CASE
        WHEN p.shared_drive = 'write' THEN 'write'
        WHEN p.shared_drive = 'read' AND NOT was.untouched AND was.shared_drive = 'none' THEN 'read' END,
      'startup', to_jsonb(p.startup))) AS settings
  FROM old_policies p JOIN groups g ON g.id = p.group_id CROSS JOIN was;
INSERT INTO policies (name, settings) SELECT name, settings FROM converted WHERE settings <> '{}';
INSERT INTO group_policies (group_id, policy_id)
  SELECT c.group_id, p.id FROM converted c JOIN policies p ON p.name = c.name AND NOT p.everyone;

DROP TABLE old_policies;
