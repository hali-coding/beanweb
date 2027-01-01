-- Seeing to everyone's BeanContainer: stopping one, and how much they may use.
UPDATE roles SET capabilities = capabilities || '{containers.manage}' WHERE id = 'administrator';

-- One row. NULL is the server's own setting: CONTAINER_MEMORY, CONTAINER_MAX_RUNNING.
CREATE TABLE container_limits (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  memory_mb  integer CHECK (memory_mb > 0),
  running    integer CHECK (running > 0)
);
INSERT INTO container_limits DEFAULT VALUES;
