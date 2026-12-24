-- A local name belongs to one user. Removing an account keeps its desktop as a
-- user nobody can sign in as, and making the account again used to add a second
-- user of the same name beside it. Those older ones step aside here: nothing of
-- theirs is deleted, and "~" is not allowed in a name, so none can clash.
UPDATE users u
SET username = u.username || '~' || u.id,
    display_name = u.display_name || ' (removed)'
WHERE NOT EXISTS (SELECT 1 FROM local_accounts a WHERE a.provider = u.provider AND a.id::text = u.subject)
  AND u.provider IN (SELECT provider FROM local_accounts)
  -- Whoever has the account keeps the name, or else the newest does.
  AND EXISTS (
    SELECT 1 FROM users o
    WHERE o.provider = u.provider AND o.username = u.username AND o.id <> u.id
      AND (o.id > u.id OR EXISTS (SELECT 1 FROM local_accounts a WHERE a.provider = o.provider AND a.id::text = o.subject))
  );
