/**
 * What a role can be made of. A role is a row in the database (migration 006):
 * a name and a set of these. **Ask for a capability, never for a role**, and a
 * role an organisation defines itself will need no change here or in app.mjs.
 *
 *   directory.read        see users, groups, roles and policies
 *   users.manage          accounts: make, disable, sign out, passwords, delete
 *   groups.manage         make and delete groups, and who is in them
 *   policies.manage       what everyone, and each group, may do
 *   roles.manage          who holds a role, and anything about those who do
 *   audit.read            the log
 *   services.manage       deploy, update and stop Pro app services
 *   containers.manage     stop anyone's BeanContainer, and how much they may all use
 *   drives.manage         the organisation's S3 drives, and remove anyone's own
 *   desktop.unrestricted  every app and every switch, whatever the policies say
 *   apps.admin            is `admin: true` to Pro apps
 *   container.use         a Linux shell in BeanContainer
 */
export const CAPABILITIES = [
  'directory.read',
  'users.manage',
  'groups.manage',
  'policies.manage',
  'roles.manage',
  'audit.read',
  'services.manage',
  'containers.manage',
  'drives.manage',
  'desktop.unrestricted',
  'apps.admin',
  'container.use',
]

/**
 * What is only for the holder, and puts them above nobody: someone who has these
 * and nothing else can still be helped with a password by a user manager.
 * Giving them out takes `roles.manage`, like any role.
 */
export const PERSONAL = ['container.use']

/** The built-in role that holds all of them. For the command line and BOOTSTRAP_ADMIN. */
export const ADMINISTRATOR = 'administrator'
