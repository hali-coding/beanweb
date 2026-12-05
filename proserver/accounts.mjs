/**
 * Manage the accounts of the `local` sign-in module. There is no sign-up and
 * no admin window for them yet; this is how an account is made, on the
 * server, by someone who can already reach it:
 *
 *   docker compose exec proserver node accounts.mjs add ada --name "Ada L" --groups beanweb-admins
 *   docker compose exec proserver node accounts.mjs passwd ada
 *   docker compose exec proserver node accounts.mjs list
 *
 * A password is asked for twice on a terminal, without echo, or read from the
 * first line of stdin when there is none (`-T`) -- never taken from the
 * command line, where it would land in the shell's history and in `ps`.
 * README.md has every command.
 */

import { createInterface } from 'node:readline'
import { loadConfig } from './config.mjs'
import { createPool, migrate } from './db.mjs'
import { hashPassword, MAX_PASSWORD, normalizeUsername, USERNAME } from './auth/local.mjs'
import * as store from './store.mjs'

const HELP = `usage: node accounts.mjs <command> [options]

  list                                   every account
  add <name> [--name "Display Name"] [--groups a,b]
                                         a new account; asks for its password
  passwd <name>                          a new password; ends the account's sessions
  groups <name> <a,b|->                  replace the groups sent at sign-in ('-' for none)
  rename <name> "Display Name"           change the name shown on the desktop
  unlock <name>                          clear a lockout after too many failures
  remove <name> [--with-desktop]         delete the account and end its sessions;
                                         --with-desktop deletes its files as well

  --provider <id>   which local provider, when AUTH_PROVIDERS has more than one`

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

  const locals = config.providers.filter((p) => p.kind === 'local')
  const provider = opts.provider ? locals.find((p) => p.id === opts.provider) : locals.length === 1 ? locals[0] : null
  if (!provider) {
    throw new Error(
      locals.length
        ? `say which local provider with --provider (${locals.map((p) => p.id).join(', ')})`
        : 'AUTH_PROVIDERS has no provider of kind local',
    )
  }

  const name = normalizeUsername(rawName)
  const needName = () => {
    if (!USERNAME.test(name)) throw new Error('a name is a-z, 0-9, . _ - (up to 64), starting with a letter or digit')
  }
  const missing = (ok) => {
    if (!ok) throw new Error(`no account named ${name}`)
  }
  const newPassword = async () => {
    const pw = await password()
    if (pw.length < provider.minPassword) throw new Error(`a password needs at least ${provider.minPassword} characters`)
    if (pw.length > MAX_PASSWORD) throw new Error(`a password can have at most ${MAX_PASSWORD} characters`)
    return hashPassword(pw)
  }

  switch (command) {
    case 'list': {
      const rows = await store.listLocalAccounts(pool, provider.id)
      if (!rows.length) return ['no accounts']
      return rows.map(
        (r) =>
          `${r.username.padEnd(20)} ${r.display_name.padEnd(24)} groups: ${r.groups.join(',') || '-'}` +
          `  last login: ${r.last_login ? r.last_login.toISOString().slice(0, 16).replace('T', ' ') : 'never'}` +
          (r.failed_count ? `  failures: ${r.failed_count}` : ''),
      )
    }
    case 'add': {
      needName()
      if (await store.findLocalAccount(pool, provider.id, name)) throw new Error(`${name} already exists`)
      const id = await store.createLocalAccount(pool, {
        provider: provider.id,
        username: name,
        displayName: opts.name?.trim() || name[0].toUpperCase() + name.slice(1),
        groups: list(opts.groups),
        passwordHash: await newPassword(),
      })
      if (!id) throw new Error(`${name} already exists`)
      return [`added ${name}`]
    }
    case 'passwd': {
      needName()
      missing(await store.findLocalAccount(pool, provider.id, name))
      await store.updateLocalAccount(pool, { provider: provider.id, username: name, passwordHash: await newPassword() })
      return [`changed the password for ${name}; their sessions have ended`]
    }
    case 'groups': {
      needName()
      if (extra === undefined) throw new Error('give the groups, comma-separated, or - for none')
      const groups = extra === '-' ? [] : list(extra)
      missing(await store.updateLocalAccount(pool, { provider: provider.id, username: name, groups }))
      return [`${name}: groups ${groups.join(',') || '(none)'}, from their next sign-in`]
    }
    case 'rename': {
      needName()
      if (!extra?.trim()) throw new Error('give the display name')
      missing(await store.updateLocalAccount(pool, { provider: provider.id, username: name, displayName: extra.trim() }))
      return [`${name} is now shown as ${extra.trim()}, from their next sign-in`]
    }
    case 'unlock': {
      needName()
      missing(await store.unlockLocalAccount(pool, provider.id, name))
      return [`unlocked ${name}`]
    }
    case 'remove': {
      needName()
      missing(await store.deleteLocalAccount(pool, { provider: provider.id, username: name, withDesktop: !!opts.withDesktop }))
      return [opts.withDesktop ? `removed ${name} and their desktop` : `removed ${name}; their desktop is kept`]
    }
    default:
      throw new Error(`unknown command ${command}\n\n${HELP}`)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let pool
  try {
    const config = loadConfig()
    pool = createPool(config.databaseUrl)
    await migrate(pool)
    for (const line of await run(process.argv.slice(2), { pool, config })) console.log(line)
  } catch (err) {
    console.error('operation failed')
    process.exitCode = 1
  } finally {
    await pool?.end()
  }
}
