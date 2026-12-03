/**
 * Everyone is the same configured guest. The way to run BeanWeb as a kiosk
 * without accounts: with this as the only provider, visitors are signed in on
 * their first request and never see a login screen (`AUTH_AUTO_LOGIN`).
 *
 * Sessions do not persist a desktop unless `AUTH_<ID>_PERSIST=true`: every
 * visitor shares the one user, and a shared disk on a public address is
 * something to opt in to, not something to be given.
 */
export function createAnonymousProvider(p) {
  const identity = {
    provider: p.id,
    subject: p.username,
    username: p.username,
    displayName: p.displayName,
    groups: p.groups,
  }
  return {
    id: p.id,
    kind: 'auto',
    label: p.label,
    persist: p.persist,
    authenticate: async () => ({ ...identity, groups: [...identity.groups] }),
  }
}
