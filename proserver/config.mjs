/**
 * Configuration, read from the environment once at startup.
 *
 * A pure function of `env` so the tests can build any configuration without
 * touching `process.env`. Everything that can be wrong is reported at once,
 * with the variable's name, and the server refuses to start rather than
 * running half-configured: a sign-in provider missing its secret is a
 * provider nobody can use, and finding that out from a user is too late.
 *
 * Providers are named in `AUTH_PROVIDERS` and configured with variables
 * prefixed by their id in upper case -- `AUTH_PROVIDERS=okta,kiosk` reads
 * `AUTH_OKTA_*` and `AUTH_KIOSK_*`. README.md has the full reference.
 */

import { existsSync, readFileSync } from 'node:fs'
import { parseVaultKey } from './vault.mjs'

/**
 * Whether this build has BeanContainer. An image built with
 * `WITH_BEANCONTAINER=false` lacks the file, so no setting can bring it back.
 */
export const HAS_CONTAINERS = existsSync(new URL('./containers.mjs', import.meta.url))

const list = (v) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

const bool = (v, fallback) => {
  if (v === undefined || v === '') return fallback
  if (/^(1|true|yes|on)$/i.test(v)) return true
  if (/^(0|false|no|off)$/i.test(v)) return false
  throw new Error(`expected true or false, got "${v}"`)
}

const int = (v, fallback) => {
  if (v === undefined || v === '') return fallback
  const n = Number(v)
  if (!Number.isInteger(n) || n < 0) throw new Error(`expected a whole number, got "${v}"`)
  return n
}

const ID = /^[a-z][a-z0-9-]{0,31}$/

/** `id=url,id=url`: the static service upstreams, for development and the tests. */
const upstreams = (v) => {
  const out = new Map()
  for (const pair of list(v)) {
    const i = pair.indexOf('=')
    const id = pair.slice(0, i).trim()
    const url = pair.slice(i + 1).trim()
    if (i < 1 || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) throw new Error(`"${pair}" is not id=url`)
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new Error(`"${url}" is not a URL`)
    }
    if (parsed.protocol !== 'http:' || parsed.pathname !== '/' || parsed.search) {
      throw new Error(`"${url}" must be a plain http://host:port`)
    }
    out.set(id, parsed.origin)
  }
  return out
}

/** `18000-18999`. */
const range = (v, fallback) => {
  if (v === undefined || v === '') return fallback
  const m = /^(\d{2,5})-(\d{2,5})$/.exec(v.trim())
  if (!m || Number(m[1]) > Number(m[2]) || Number(m[2]) > 65535) throw new Error(`expected e.g. 18000-18999, got "${v}"`)
  return [Number(m[1]), Number(m[2])]
}

/** `http://rustfs:9000,https://s3.office.example`. */
const origins = (v) =>
  list(v).map((text) => {
    let url
    try {
      url = new URL(text)
    } catch {
      throw new Error(`"${text}" is not a URL`)
    }
    if (!/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`) throw new Error(`"${text}" must be only http(s)://host:port`)
    return url.origin
  })

/**
 * DRIVES_KEY, then DRIVES_KEY_PREVIOUS, each also as a file (`_FILE`), for a
 * mounted secret. Only the keys there are: none at all means no drives.
 */
export function readDriveKeys(env) {
  return ['DRIVES_KEY', 'DRIVES_KEY_PREVIOUS'].flatMap((name) => {
    try {
      const text = env[name] || (env[`${name}_FILE`] ? readFileSync(env[`${name}_FILE`], 'utf8') : '')
      return text ? [parseVaultKey(text)] : []
    } catch (err) {
      throw new Error(`${name}: ${err.message}`)
    }
  })
}

const reader = (env, problems) => (name, fn) => {
  try {
    return fn(env[name])
  } catch (e) {
    problems.push(`${name}: ${e.message}`)
    return undefined
  }
}

function readProviders(env, problems) {
  const read = reader(env, problems)
  const providers = []
  const ids = list(env.AUTH_PROVIDERS)
  if (!ids.length) problems.push('AUTH_PROVIDERS: required, e.g. okta or okta,kiosk')
  for (const id of ids) {
    if (!ID.test(id)) {
      problems.push(`AUTH_PROVIDERS: "${id}" is not a valid id (a-z, 0-9, -)`)
      continue
    }
    const P = `AUTH_${id.toUpperCase().replace(/-/g, '_')}_`
    const get = (name) => env[P + name]
    const kind = get('KIND') ?? (id === 'kiosk' || id === 'guest' ? 'anonymous' : id === 'local' ? 'local' : '')
    const common = {
      id,
      kind,
      label: get('LABEL'),
      /** Signing in is refused unless the user is in one of these groups. */
      requireGroups: list(get('REQUIRE_GROUPS')),
      /**
       * Email domains whose people sign in here: the login screen asks for a
       * name first, and `ada@example.com` goes to the provider that lists
       * `example.com`. See `chooseProvider` in auth/index.mjs.
       */
      domains: list(get('DOMAINS')).map((d) => d.toLowerCase().replace(/^@/, '')),
    }
    if (kind === 'oidc') {
      for (const name of ['ISSUER', 'CLIENT_ID', 'CLIENT_SECRET']) {
        if (!get(name)) problems.push(`${P}${name}: required for an oidc provider`)
      }
      providers.push({
        ...common,
        label: common.label ?? `Log in with ${id[0].toUpperCase()}${id.slice(1)}`,
        issuer: get('ISSUER'),
        clientId: get('CLIENT_ID'),
        clientSecret: get('CLIENT_SECRET'),
        scopes: get('SCOPES') ?? 'openid profile email',
        groupsClaim: get('GROUPS_CLAIM') ?? 'groups',
        /** Only for a local development issuer on plain http. */
        allowInsecure: read(P + 'ALLOW_INSECURE', (v) => bool(v, false)),
      })
    } else if (kind === 'anonymous') {
      providers.push({
        ...common,
        label: common.label ?? 'Continue as Guest',
        username: get('USERNAME') ?? id,
        displayName: get('DISPLAY_NAME') ?? 'Guest',
        groups: get('GROUPS') === undefined ? [id] : list(get('GROUPS')),
        // Off by default: every visitor is the same user, and a public URL
        // where strangers share one persisted disk is not a default anyone
        // should get without asking for it.
        persist: read(P + 'PERSIST', (v) => bool(v, false)),
      })
    } else if (kind === 'local') {
      providers.push({
        ...common,
        label: common.label ?? 'Log In',
        /** Failures in a row before the account refuses every attempt... */
        maxAttempts: read(P + 'MAX_ATTEMPTS', (v) => int(v, 5)) || 5,
        /** ...until this long after the last one. */
        lockMinutes: read(P + 'LOCK_MINUTES', (v) => int(v, 15)),
        /**
         * The shortest password that can be set; not checked at sign-in. Not
         * named after passwords, or CodeQL takes the number for one when an
         * error message says it.
         */
        minLength: read(P + 'MIN_PASSWORD', (v) => int(v, 10)),
      })
    } else {
      problems.push(`${P}KIND: "${kind || '(unset)'}" -- expected oidc, local or anonymous`)
    }
  }
  return providers
}

/**
 * `BOOTSTRAP_ADMIN`: `group:beanweb-admins`, or a provider and the id it knows a
 * person by, `okta:00u1abcd`. Never a name, which people can change.
 */
const firstAdmin = (v) => {
  if (v === undefined || v === '') return null
  const i = v.indexOf(':')
  const [kind, id] = [v.slice(0, i).trim(), v.slice(i + 1).trim()]
  if (i < 1 || !id) throw new Error(`expected group:<name> or <provider>:<subject>, got "${v}"`)
  return kind === 'group' ? { group: id } : { provider: kind, subject: id }
}

/** Read once, now kept in the database. Named at startup, so nobody wonders why they do nothing. */
export const RETIRED = [
  'ADMIN_GROUPS', 'ADMIN_SUBJECTS', 'DEFAULT_APPS', 'DEFAULT_ALLOW_INSTALL', 'DEFAULT_ALLOW_FACTORY_RESET',
  'DEFAULT_ALLOW_SHUTDOWN', 'DEFAULT_ALLOW_CONTAINER', 'DEFAULT_SHARED_DRIVE', 'DEFAULT_STARTUP',
]

/**
 * All that accounts.mjs needs: the database, and who may sign in how. Anything
 * else that is wrong must not stand in the way of a rescue.
 */
export function loadAccountsConfig(env = process.env) {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set')
  const ignored = []
  return {
    databaseUrl: env.DATABASE_URL,
    providers: readProviders(env, ignored),
    bootstrapAdmin: reader(env, ignored)('BOOTSTRAP_ADMIN', firstAdmin) ?? null,
  }
}

export function loadConfig(env = process.env) {
  const problems = []
  const read = reader(env, problems)

  const publicOrigin = env.PUBLIC_ORIGIN ?? ''
  let origin
  try {
    origin = new URL(publicOrigin)
    if (origin.origin !== publicOrigin.replace(/\/$/, '')) throw new Error()
  } catch {
    problems.push('PUBLIC_ORIGIN: required, the address users open, e.g. https://beanweb-pro.halicode.com')
  }

  const sessionSecret = env.SESSION_SECRET ?? ''
  if (sessionSecret.length < 32) problems.push('SESSION_SECRET: required, at least 32 characters')

  if (!env.DATABASE_URL) problems.push('DATABASE_URL: required, e.g. postgres://beanweb:…@db:5432/beanweb')

  const providers = readProviders(env, problems)

  const config = {
    port: read('PORT', (v) => int(v, 8090)),
    host: env.HOST || '0.0.0.0',
    publicOrigin: origin?.origin ?? '',
    secureCookies: origin?.protocol === 'https:',
    sessionSecret,
    databaseUrl: env.DATABASE_URL,
    providers,
    /**
     * With exactly this provider -- one of kind `anonymous` -- a visitor with
     * no session is signed in on their first request, and the login screen
     * never shows. Defaults to the sole provider when it is anonymous.
     */
    autoLogin:
      env.AUTH_AUTO_LOGIN ??
      (providers.length === 1 && providers[0].kind === 'anonymous' ? providers[0].id : null),
    /**
     * Where a name the login screen cannot place goes: no domain claims it and
     * no local account has it. Defaults to the local provider if there is one
     * -- so a typo gets "did not match" rather than a trip to Okta -- and
     * otherwise to the first provider that asks who you are.
     */
    defaultProvider:
      env.AUTH_DEFAULT ||
      (providers.find((p) => p.kind === 'local') ?? providers.find((p) => p.kind !== 'anonymous'))?.id ||
      null,
    sessionHours: read('SESSION_HOURS', (v) => int(v, 12)),
    idleMinutes: read('SESSION_IDLE_MINUTES', (v) => int(v, 120)),
    /** Made Administrator at sign-in while there is none: `{ group }` or `{ provider, subject }`. */
    bootstrapAdmin: read('BOOTSTRAP_ADMIN', firstAdmin) ?? null,
    quota: {
      stateBytes: read('STATE_QUOTA_BYTES', (v) => int(v, 16 * 1024 * 1024)),
      payloadBytes: read('PAYLOAD_QUOTA_BYTES', (v) => int(v, 64 * 1024 * 1024)),
      /** The whole shared drive, for everyone together. Every desktop holds a copy while it is open. */
      sharedBytes: read('SHARED_QUOTA_BYTES', (v) => int(v, 16 * 1024 * 1024)),
    },
    /** BeanContainer (proshell/README.md). Nobody has one until this is on. */
    containers: {
      enabled: read('BEANCONTAINER', (v) => bool(v, false)),
      /** The broker, and the secret requests to it are signed with. */
      url: env.CONTAINER_URL || 'http://proshell:8096',
      secret: env.CONTAINER_SECRET ?? '',
    },
    /** S3 drives (drives.mjs). Nobody has one until there is a key to encrypt theirs with. */
    drives: {
      keys: [],
      /** Endpoints that need not be public, or https. */
      allowedEndpoints: read('DRIVES_ALLOWED_ENDPOINTS', origins) ?? [],
      /** For one person. A test is a request to wherever they say. */
      testsPerMinute: 20,
    },
    /** Pro apps (docs/pro-apps.md). Everything here is off until configured. */
    apps: {
      /** Whether admins may deploy app services from Coffee Shop. */
      deploy: read('APP_DEPLOY', (v) => bool(v, false)),
      /** The catalogue folder coffeeshop/ scans, mounted read-only: where specs come from. */
      catalogueDir: env.CATALOGUE_DIR || '',
      /** Images may come only from these prefixes, e.g. ghcr.io/acme/beanweb-app- */
      imagePrefixes: list(env.APP_IMAGE_PREFIXES),
      /** Where the deployed services are published: the appsd container. */
      host: env.APPS_HOST || 'appsd',
      portRange: read('APP_PORT_RANGE', (v) => range(v, [18000, 18999])),
      /** Services run by hand rather than deployed: development and the tests. */
      upstreams: read('APP_UPSTREAMS', (v) => upstreams(v)) ?? new Map(),
      upstreamSecret: env.APP_UPSTREAM_SECRET ?? '',
    },
  }

  try {
    config.drives.keys = readDriveKeys(env)
    // Otherwise the old one would quietly go on being used.
    if (config.drives.keys.length && !env.DRIVES_KEY && !env.DRIVES_KEY_FILE) problems.push('DRIVES_KEY: required with DRIVES_KEY_PREVIOUS')
  } catch (err) {
    problems.push(err.message)
  }
  if (config.containers.enabled && !HAS_CONTAINERS) {
    problems.push('BEANCONTAINER: this server was built without it (WITH_BEANCONTAINER=false)')
  } else if (config.containers.enabled && config.containers.secret.length < 32) {
    problems.push('CONTAINER_SECRET: required when BEANCONTAINER is on, at least 32 characters')
  }
  if (config.apps.deploy) {
    if (!config.apps.catalogueDir) problems.push('CATALOGUE_DIR: required when APP_DEPLOY is on')
    if (!config.apps.imagePrefixes.length) {
      problems.push('APP_IMAGE_PREFIXES: required when APP_DEPLOY is on, e.g. ghcr.io/acme/beanweb-app-')
    }
  }
  if (config.apps.upstreams.size && config.apps.upstreamSecret.length < 32) {
    problems.push('APP_UPSTREAM_SECRET: required with APP_UPSTREAMS, at least 32 characters')
  }

  if (config.autoLogin && !providers.some((p) => p.id === config.autoLogin && p.kind === 'anonymous')) {
    problems.push(`AUTH_AUTO_LOGIN: "${config.autoLogin}" is not an anonymous provider in AUTH_PROVIDERS`)
  }

  const first = config.bootstrapAdmin?.provider
  if (first && !providers.some((p) => p.id === first && p.kind !== 'anonymous')) {
    problems.push(`BOOTSTRAP_ADMIN: "${first}" is not an oidc or local provider in AUTH_PROVIDERS`)
  }

  if (env.AUTH_DEFAULT && !providers.some((p) => p.id === env.AUTH_DEFAULT && p.kind !== 'anonymous')) {
    problems.push(`AUTH_DEFAULT: "${env.AUTH_DEFAULT}" is not an oidc or local provider in AUTH_PROVIDERS`)
  }

  if (problems.length) {
    const err = new Error(`BeanWeb Pro is not configured:\n  ${problems.join('\n  ')}`)
    err.problems = problems
    throw err
  }
  return config
}
