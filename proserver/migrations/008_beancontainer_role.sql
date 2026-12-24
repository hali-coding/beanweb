-- BeanContainer is given by a role now and not by a policy: a shell is not one
-- more switch to tick, and only someone who can manage roles may hand it out.
UPDATE roles SET capabilities = capabilities || '{container.use}' WHERE id = 'administrator';
UPDATE roles SET description = 'People, their accounts and their groups. Not anyone who manages something here, and no roles.'
  WHERE id = 'user-manager';
INSERT INTO roles (id, name, description, capabilities, built_in, position) VALUES
  ('beancontainer', 'BeanContainer', 'A Linux shell of their own. Manages nothing here.', '{container.use}', true, 5);

-- A group whose policy gave it keeps it. Everyone's cannot: a role is somebody's.
INSERT INTO group_roles (group_id, role_id)
  SELECT group_id, 'beancontainer' FROM policies WHERE group_id IS NOT NULL AND allow_container;
ALTER TABLE policies DROP COLUMN allow_container;
