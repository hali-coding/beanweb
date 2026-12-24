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
 *   desktop.unrestricted  every app and every switch, whatever the policies say
 *   apps.admin            is `admin: true` to Pro apps
 */
export const CAPABILITIES = [
  'directory.read',
  'users.manage',
  'groups.manage',
  'policies.manage',
  'roles.manage',
  'audit.read',
  'services.manage',
  'desktop.unrestricted',
  'apps.admin',
]

/** The built-in role that holds all of them. For the command line and BOOTSTRAP_ADMIN. */
export const ADMINISTRATOR = 'administrator'
