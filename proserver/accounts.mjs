/**
 * People from the command line, by someone who can already reach the server:
 * local accounts, and the way back in when the Organization window has been used
 * to lock everyone out.
 *
 *   docker compose exec proserver node accounts.mjs add ada --name "Ada L" --role administrator
 *   docker compose exec proserver node accounts.mjs passwd ada
 *   docker compose exec proserver node accounts.mjs rescue ada
 *
 * `docker compose run --rm proserver node accounts.mjs ...` does the same when
 * the server will not start. Changes go through directory.mjs like the window's,
 * and into the same log as `cli`, but without its rules about who may do what.
 *
 * A password is asked for twice on a terminal, without echo, or read from the
 * first line of stdin when there is none (`-T`) -- never taken from the
 * command line, where it would land in the shell's history and in `ps`.
 * README.md has every command.
 */

import { createInterface } from 'node:readline'
import { loadAccountsConfig } from './config.mjs'
import { createPool, migrate } from './db.mjs'
import { hashPassword, normalizeUsername, passwordProblem, USERNAME } from './auth/local.mjs'
import * as directory from './directory.mjs'
import { OPEN } from './policy.mjs'
import { ADMINISTRATOR } from './roles.mjs'
import * as store from './store.mjs'

const HELP = `usage: node accounts.mjs <command> [options]

Local accounts:
  list                                   every account
  add <name> [--name "Display Name"] [--groups a,b] [--role r] [--restore]
                                         a new account; asks for its password.
                                         --restore gives it the desktop a removed
                                         account of that name left
  passwd <name>                          a new password; ends the account's sessions
  groups <name> <a,b|->                  replace the groups given here ('-' for none)
  rename <name> "Display Name"           change the name shown on the desktop
  unlock <name>                          clear a lockout after too many failures
  remove <name> [--with-desktop]         delete the account and end its sessions;
                                         --with-desktop deletes its files as well,
                                         also those of an account already removed.
                                         A kept desktop keeps its name

Anyone, however they sign in. <who> is a name, an email address, or either
with the provider in front when two share it (okta:ada@example.com):
  users                                  everyone who has signed in or has an account
  disable <who>                          end their sessions and refuse to sign them in
  enable <who>
  signout <who>                          end their sessions
  roles                                  the roles there are
  grant <who|group:name> <role>
  revoke <who|group:name> <role>
  policies                               the policies there are, and who gets each
  assign <group> <policy>                give a group a policy
  unassign <group> <policy>              take it away again

When the Organization window has been used to lock people out:
  rescue <who>                           make them a working Administrator: enabled,
                                         unlocked, with the role and, for a local
                                         account, a new password. Makes the account
                                         if there is none
  reset-policy <policy>                  "everyone" is wide open again, as at first;
                                         any other decides nothing any more

  --provider <id>   which local provider, when AUTH_PROVIDERS has more than one
  --force           go ahead even if nobody is left who can manage roles`

const list = (v) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

/** Pull `--flag value` and `--switch` out of argv. */
function parseArgs(argv) {
  const args = []
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--with-desktop') opts.withDesktop = true
    else if (a === '--force') opts.force = true
    else if (a === '--restore') opts.restore = true
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a.startsWith('--')) {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`)
      opts[a.slice(2)] = argv[++i]
    } else args.push(a)
  }
  return { args, opts }
}

/** Read a password: twice and hidden on a terminal, else one line of stdin. */
export async function readPassword(input = process.stdin, output = process.stderr) {
  if (!input.isTTY) {
    const rl = createInterface({ input, terminal: false })
    for await (const line of rl) {
      rl.close()
      return line
    }
    return ''
  }
  const ask = (q) =>
    new Promise((resolve) => {
      const rl = createInterface({ input, output, terminal: true })
      rl._writeToOutput = (s) => {
        if (s.startsWith(q)) output.write(q)
      }
      rl.question(q, (answer) => {
        output.write('\n')
        rl.close()
        resolve(answer)
      })
    })
  const first = await ask('Password: ')
  const second = await ask('Again: ')
  if (first !== second) throw new Error('the two passwords were not the same')
  return first
}

/**
 * The commands, given a pool and a config so the tests can drive them.
 * Returns the lines to print; throws an Error whose message is for the user.
 */
export async function run(argv, { pool, config, password = readPassword }) {
  const { args, opts } = parseArgs(argv)
  const [command, rawName, extra] = args
  if (!command || opts.help) return [HELP]

  const by = { cli: true, name: 'cli', config, force: !!opts.force }
  const locals = config.providers.filter((p) => p.kind === 'local')

  /* --- local accounts --- */

  const localProvider = () => {
    const provider = opts.provider ? locals.find((p) => p.id === opts.provider) : locals.length === 1 ? locals[0] : null
    if (provider) return provider
    throw new Error(
      locals.length
        ? `say which local provider with --provider (${locals.map((p) => p.id).join(', ')})`
        : 'AUTH_PROVIDERS has no provider of kind local',
    )
  }
  const localName = (raw = rawName) => {
    const name = normalizeUsername(raw)
    if (!USERNAME.test(name)) throw new Error('a name is a-z, 0-9, . _ - (up to 64), starting with a letter or digit')
    return name
  }
  const account = async () => {
    const name = localName()
    const user = await directory.findLocalUser(pool, localProvider().id, name)
    if (!user) throw new Error(`no account named ${name}`)
    return user
  }
  /** One already removed, for deleting what it left. `~` is in the names migration 007 gave. */
  const removedAccount = async () => {
    const name = normalizeUsername(rawName)
    const { id } = localProvider()
    if (await directory.findLocalUser(pool, id, name)) return null
    return directory.findKeptUser(pool, id, name)
  }
  const newPassword = async (provider) => {
    const pw = await password()
    const problem = passwordProblem(pw, provider)
    if (problem) throw new Error(problem)
    return hashPassword(pw)
  }
  const create = async (provider, name, more = {}) =>
    directory.createLocalUser(pool, by, {
      provider: provider.id,
      username: name,
      displayName: opts.name?.trim() || name[0].toUpperCase() + name.slice(1),
      groupNames: list(opts.groups),
      passwordHash: await newPassword(provider),
      ...more,
    })

  /* --- anyone --- */

  const everyone = () => directory.listUsers(pool)
  const matching = async (raw) => {
    const who = String(raw ?? '').trim().toLowerCase()
    if (!who) throw new Error('say who')
    const names = (u) => [u.username, u.email, u.subject].filter(Boolean).map((n) => n.toLowerCase())
    const users = (await everyone()).filter((u) => names(u).some((n) => n === who || `${u.provider}:${n}` === who))
    // A name is what people type; someone else's id that looks like it is not them.
    const byName = users.filter((u) => names(u).slice(0, u.email ? 2 : 1).some((n) => n === who || `${u.provider}:${n}` === who))
    let found = byName.length ? byName : users
    // What `remove` leaves behind is a desktop, not another person.
    if (found.length > 1) found = found.filter((u) => u.account || !locals.some((p) => p.id === u.provider))
    if (found.length > 1) {
      throw new Error(`more than one user is called that; say which: ${found.map((u) => `${u.provider}:${u.subject}`).join(', ')}`)
    }
    return found[0] ?? null
  }
  const person = async (raw = rawName) => {
    const user = await matching(raw)
    if (!user) throw new Error(`nobody here is called ${raw}; "users" lists everyone who has signed in`)
    return user
  }
  const group = async (name) => {
    const found = (await directory.listGroups(pool)).find((g) => g.name === name)
    if (!found) throw new Error(`there is no group named ${name}`)
    return found
  }
  const policy = async (name) => {
    const found = (await directory.listPolicies(pool)).find((p) => p.name.toLowerCase() === name.toLowerCase())
    if (!found) throw new Error(`there is no policy named ${name}`)
    return found
  }
  const when = (d) => (d ? d.toISOString().slice(0, 16).replace('T', ' ') : 'never')

  switch (command) {
    case 'list': {
      const rows = await store.listLocalAccounts(pool, localProvider().id)
      if (!rows.length) return ['no accounts']
      return rows.map(
        (r) =>
          `${r.username.padEnd(20)} ${r.display_name.padEnd(24)} groups: ${r.groups.join(',') || '-'}` +
          `  last login: ${when(r.last_login)}` +
          (r.failed_count ? `  failures: ${r.failed_count}` : '') +
          (r.disabled_at ? '  disabled' : ''),
      )
    }
    case 'add': {
      const name = localName()
      const provider = localProvider()
      if (await store.findLocalAccount(pool, provider.id, name)) throw new Error(`${name} already exists`)
      const kept = await directory.findKeptUser(pool, provider.id, name)
      if (kept && !opts.restore) {
        throw new Error(
          `a removed account named ${name} left its desktop; --restore gives it to the new account, "remove ${name} --with-desktop" deletes it`,
        )
      }
      if (!kept && opts.restore) throw new Error(`no removed account named ${name} left a desktop`)
      await create(provider, name, { roles: list(opts.role), ...(kept ? { restore: true, displayName: opts.name?.trim() || kept.display_name } : {}) })
      return [kept ? `added ${name}, with the desktop that was kept` : `added ${name}`]
    }
    case 'passwd': {
      const user = await account()
      await directory.setPassword(pool, by, user.id, await newPassword(localProvider()))
      return [`changed the password for ${user.username}; their sessions have ended`]
    }
    case 'groups': {
      const user = await account()
      if (extra === undefined) throw new Error('give the groups, comma-separated, or - for none')
      const groups = extra === '-' ? [] : list(extra)
      await directory.setLocalGroups(pool, by, user.id, groups)
      return [`${user.username}: groups ${groups.join(',') || '(none)'}, from the next time they load their desktop`]
    }
    case 'rename': {
      const user = await account()
      if (!extra?.trim()) throw new Error('give the display name')
      await directory.renameUser(pool, by, user.id, extra.trim())
      return [`${user.username} is now shown as ${extra.trim()}, from the next time they load their desktop`]
    }
    case 'unlock': {
      const user = await account()
      await directory.unlockUser(pool, by, user.id)
      return [`unlocked ${user.username}`]
    }
    case 'remove': {
      const user = (opts.withDesktop && (await removedAccount())) || (await account())
      await directory[opts.withDesktop ? 'deleteUser' : 'removeAccount'](pool, by, user.id)
      return [opts.withDesktop ? `removed ${user.username} and their desktop` : `removed ${user.username}; their desktop is kept`]
    }

    case 'users': {
      const users = await everyone()
      if (!users.length) return ['nobody has signed in yet']
      return users.map((u) => {
        const roles = [...new Set([...u.roles, ...u.groups.flatMap((g) => g.roles)])]
        return (
          `${`${u.provider}:${u.username}`.padEnd(28)} ${u.displayName.padEnd(24)} roles: ${roles.join(',') || '-'}` +
          `  groups: ${u.groups.map((g) => g.name).join(',') || '-'}  last login: ${when(u.lastLogin)}` +
          (u.disabled ? '  disabled' : '')
        )
      })
    }
    case 'enable':
    case 'disable': {
      const user = await person()
      await directory.setDisabled(pool, by, user.id, command === 'disable')
      return [command === 'disable' ? `${user.username} is disabled; their sessions have ended` : `${user.username} may sign in again`]
    }
    case 'signout': {
      const user = await person()
      return [`${user.username}: ended ${await directory.signOutUser(pool, by, user.id)} session(s)`]
    }
    case 'roles':
      return (await directory.listRoles(pool)).map((r) => `${r.id.padEnd(18)} ${r.description}`)
    case 'grant':
    case 'revoke': {
      if (!extra) throw new Error('say which role; "roles" lists them')
      const isGroup = rawName.startsWith('group:')
      const target = isGroup ? await group(rawName.slice(6)) : await person()
      const changed = await directory.setRole(pool, by, isGroup ? 'group' : 'user', target.id, extra, command === 'grant')
      const name = target.username ?? `the group ${target.name}`
      if (command === 'grant') return [changed ? `${name} now has the role ${extra}` : `${name} already had the role ${extra}`]
      return [changed ? `${name} no longer has the role ${extra}` : `${name} did not have the role ${extra} directly`]
    }

    case 'rescue': {
      const user = await matching(rawName)
      const provider = user && config.providers.find((p) => p.id === user.provider)
      if (provider?.kind === 'anonymous') throw new Error('that is the guest, and anyone may sign in as one')

      // Someone with a password here, or who is about to have one.
      if (!user || user.account || provider?.kind === 'local') {
        if (!user && !locals.length) {
          throw new Error(`nobody called ${rawName} has signed in, and there is no local provider to make an account with`)
        }
        const at = provider ?? localProvider()
        // The groups a sign-in is refused without.
        const groupNames = at.requireGroups.slice(0, 1)
        const name = user?.username ?? localName(rawName.startsWith(`${at.id}:`) ? rawName.slice(at.id.length + 1) : rawName)
        if (!user?.account) {
          await create(at, name, {
            roles: [ADMINISTRATOR],
            groupNames: [...groupNames, ...list(opts.groups)],
            ...(user ? { restore: true, displayName: opts.name?.trim() || user.displayName } : {}),
          })
          return [`made the account ${name}, an Administrator`]
        }
        await directory.setPassword(pool, by, user.id, await newPassword(at))
        if (groupNames.length && !user.groups.some((g) => at.requireGroups.includes(g.name))) {
          const ours = user.groups.filter((g) => g.sources.includes('local')).map((g) => g.name)
          await directory.setLocalGroups(pool, by, user.id, [...ours, ...groupNames])
        }
      }
      await directory.setDisabled(pool, by, user.id, false)
      await directory.setRole(pool, by, 'user', user.id, ADMINISTRATOR, true)
      const out = [`${user.username} is an Administrator and may sign in${user.account ? ' with the new password' : ''}`]
      if (!provider) out.push(`warning: ${user.provider} is not in AUTH_PROVIDERS, so there is no way for them to sign in`)
      return out
    }
    case 'policies': {
      const names = new Map((await directory.listGroups(pool)).map((g) => [g.id, g.name]))
      return (await directory.listPolicies(pool)).map(
        (p) => `${p.name}  ${p.everyone ? 'everyone' : `groups: ${p.groups.map((id) => names.get(id)).join(', ') || '-'}`}  ${JSON.stringify(p.settings)}`,
      )
    }
    case 'assign':
    case 'unassign': {
      if (!rawName || !extra) throw new Error('say which group, and which policy')
      const [target, given, on] = [await group(rawName), await policy(extra), command === 'assign']
      const changed = await directory.setGroupPolicy(pool, by, target.id, given.id, on)
      return [`${target.name} ${changed ? 'now' : 'already'} ${on ? 'has' : 'does not have'} the policy ${given.name}`]
    }
    case 'reset-policy': {
      if (!rawName) throw new Error('say which policy, or everyone')
      const target = await policy(rawName)
      await directory.updatePolicy(pool, by, target.id, { settings: target.everyone ? OPEN : {} })
      return [target.everyone ? "Everyone's policy is wide open, as it was at first" : `${target.name} decides nothing any more`]
    }
    default:
      throw new Error(`unknown command ${command}\n\n${HELP}`)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let pool
  try {
    const config = loadAccountsConfig()
    pool = createPool(config.databaseUrl)
    await migrate(pool)
    for (const line of await run(process.argv.slice(2), { pool, config })) console.log(line)
  } catch (err) {
    // An unreachable database is an AggregateError, whose own message is empty.
    console.error(err.message || err.code || String(err))
    process.exitCode = 1
  } finally {
    await pool?.end()
  }
}
