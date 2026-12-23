-- BeanContainer: a Linux container of one's own, for the users a policy gives
-- one to. The containers themselves are in shellsd; nothing about them is kept
-- here but who may have one, and whose is to be thrown away.

-- A switch like the others, and off until a group turns it on. Not a matter of
-- the app list: `apps` NULL means every app, and is not meant to hand out a
-- shell with it.
ALTER TABLE group_policy ADD COLUMN allow_container boolean NOT NULL DEFAULT false;

-- Whose container is to be removed because the user is gone. Written by a
-- trigger, so every way of deleting a user is covered (the admin API, and
-- accounts.mjs, which runs without the server), and emptied by the server when
-- the broker has done it, however long that is down.
CREATE TABLE container_removals (
  user_id   bigint NOT NULL,
  provider  text NOT NULL,
  subject   text NOT NULL,
  added_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider, subject)
);

CREATE FUNCTION container_removal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('INSERT INTO %I.container_removals (user_id, provider, subject) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', TG_TABLE_SCHEMA)
    USING OLD.id, OLD.provider, OLD.subject;
  RETURN OLD;
END $$;

CREATE TRIGGER users_container_removal AFTER DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION container_removal();
