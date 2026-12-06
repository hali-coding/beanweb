import {
  INNER_NETWORK,
  LABEL_APP,
  LABEL_ROLE,
  appEnv,
  containerBody,
  containerName,
  migrateName,
  passwordFor,
  refuse,
  sameSpec,
  tailText,
} from './plan.mjs'

/**
 * Making appsd match `app_backends`. One pass reads every row and, for each,
 * does the least that brings the running container in line with what an
 * admin asked for -- then writes back what is actually true.
 *
 * An update or a rollback is the same sequence, and its order is the safety:
 *
 *   1. check the image again (allowlist, digest);
 *   2. provision the role and schema, idempotently;
 *   3. pull the new image;
 *   4. snapshot the schema, if anything was deployed before;
 *   5. run the new image's `migrate` as a one-off job -- the old container is
 *      still serving the whole time;
 *   6. only if that exits 0, swap: remove the old container, start the new
 *      one, wait for its health check;
 *   7. if the new one never becomes healthy, put the old one back.
 *
 * So a failed migration or a broken build costs a `failed` status and a log
 * excerpt for the admin, never the version that was working. A failed request
 * is tried once per admin request (`generation` vs `attempted`), not on every
 * pass.
 *
 * Everything outside is injected -- Docker, the database, the snapshot, the
 * health probe, the clock -- so the whole sequence tests against fakes.
 */

export async function reconcileAll(deps) {
  const rows = await deps.store.rows()
  for (const row of rows) {
    try {
      await reconcileOne(row, deps)
    } catch (err) {
      // One app's trouble must not stop the others being reconciled.
      deps.log(`[deployer] ${row.app_id}: ${err.message}`)
    }
  }
  await cleanup(rows, deps)
}

export async function reconcileOne(row, deps) {
  const { docker, store, log } = deps
  const name = containerName(row.slug)
  const fresh = row.attempted < row.generation

  if (row.desired === 'stopped') {
    if (await docker.inspectContainer(name)) {
      await docker.stopContainer(name)
      await docker.removeContainer(name)
      log(`[deployer] ${row.app_id}: stopped`)
    }
    if (fresh || row.status !== 'stopped') {
      await store.record(row, { status: 'stopped', detail: null })
    }
    return
  }

  const wanted = row.desired_spec
  const current = row.current_spec

  if (current && sameSpec(wanted, current)) {
    // Nothing to deploy: make sure what is deployed is running.
    const healed = await ensureRunning(row, current, deps)
    if (fresh || row.status !== 'running' || healed) {
      await store.record(row, { status: 'running', detail: null })
    }
    return
  }

  if (!fresh) {
    // A change that already failed: keep the old one serving until an admin
    // asks again.
    if (current) await ensureRunning(row, current, deps)
    return
  }

  await deploy(row, deps)
}

/** Recreate the serving container if it is missing or not running. True if it had to. */
async function ensureRunning(row, spec, deps) {
  const { docker } = deps
  const name = containerName(row.slug)
  const info = await docker.inspectContainer(name)
  if (info && info.State?.Running && info.Config?.Image === spec.image) return false
  if (info) await docker.removeContainer(name)
  await ensureNetwork(deps)
  if (spec.database) await deps.provision(row.slug, passwordFor(deps.secret, row.slug))
  await startServe(row, spec, deps)
  return true
}

async function ensureNetwork({ docker }) {
  if (!(await docker.inspectNetwork(INNER_NETWORK))) await docker.createNetwork(INNER_NETWORK)
}

function envFor(row, spec, deps) {
  return appEnv({
    appId: row.app_id,
    slug: row.slug,
    spec,
    gatewaySecret: row.gateway_secret,
    database: spec.database ? { url: deps.databaseUrl, password: passwordFor(deps.secret, row.slug) } : null,
  })
}

async function startServe(row, spec, deps) {
  const name = containerName(row.slug)
  await deps.docker.createContainer(
    name,
    containerBody({
      appId: row.app_id,
      slug: row.slug,
      spec,
      hostPort: row.host_port,
      env: envFor(row, spec, deps),
      role: 'serve',
      limits: deps.limits,
    }),
  )
  await deps.docker.startContainer(name)
}

async function deploy(row, deps) {
  const { docker, store, log } = deps
  const wanted = row.desired_spec
  const current = row.current_spec
  const name = containerName(row.slug)
  const fail = async (why, detail = '') => {
    log(`[deployer] ${row.app_id} ${wanted?.version}: ${why}`)
    await store.record(row, { status: 'failed', detail: tailText([why, detail].filter(Boolean).join('\n')) })
  }

  const refused = refuse(wanted, row.slug, deps)
  if (refused) return fail(`refused: ${refused}`)

  log(`[deployer] ${row.app_id}: deploying ${wanted.version} (${wanted.image})`)
  try {
    await ensureNetwork(deps)
    if (wanted.database) await deps.provision(row.slug, passwordFor(deps.secret, row.slug))
    await docker.pull(wanted.image, deps.registryAuth)
  } catch (err) {
    return fail('could not prepare the deploy', err.message)
  }

  if (wanted.database && current?.database) {
    try {
      const file = await deps.snapshot(row.slug, current.version)
      log(`[deployer] ${row.app_id}: snapshot ${file}`)
    } catch (err) {
      // Never migrate without the way back.
      return fail('could not snapshot the database before migrating', err.message)
    }
  }

  if (wanted.database) {
    const job = migrateName(row.slug, row.generation)
    await docker.removeContainer(job)
    try {
      await docker.createContainer(
        job,
        containerBody({
          appId: row.app_id,
          slug: row.slug,
          spec: wanted,
          hostPort: row.host_port,
          env: envFor(row, wanted, deps),
          role: 'migrate',
          limits: deps.limits,
        }),
      )
      await docker.startContainer(job)
      const code = await docker.waitContainer(job, deps.migrateTimeoutMs)
      const output = await docker.logs(job).catch(() => '')
      if (code !== 0) return fail(`the migration failed (exit ${code}); the running version was left alone`, output)
    } catch (err) {
      return fail('the migration could not run; the running version was left alone', err.message)
    } finally {
      await docker.removeContainer(job).catch(() => undefined)
    }
  }

  // The swap: the old container goes only now.
  await docker.stopContainer(name)
  await docker.removeContainer(name)
  try {
    await startServe(row, wanted, deps)
    if (!(await deps.healthy(row.host_port, wanted.health))) throw new Error('it never answered its health check')
  } catch (err) {
    const output = await docker.logs(name).catch(() => '')
    await docker.removeContainer(name).catch(() => undefined)
    if (current) {
      try {
        await startServe(row, current, deps)
      } catch (restoreErr) {
        log(`[deployer] ${row.app_id}: could not restore ${current.version}: ${restoreErr.message}`)
      }
    }
    return fail(`version ${wanted.version} did not start (${err.message})${current ? `; ${current.version} was put back` : ''}`, output)
  }

  const previous = current && current.image !== wanted.image ? current : row.previous_spec
  await store.record(row, { status: 'running', detail: null, current: wanted, previous })
  log(`[deployer] ${row.app_id}: running ${wanted.version}`)
}

/**
 * Remove what no row accounts for -- the container of an app whose row is
 * gone, a migrate job left behind by a crash -- and every image no row
 * names. Safe to be thorough: appsd holds nothing but BeanWeb's apps.
 */
async function cleanup(rows, { docker, log }) {
  const byApp = new Map(rows.map((r) => [r.app_id, r]))
  for (const c of (await docker.listContainers(LABEL_APP)) ?? []) {
    const name = (c.Names?.[0] ?? '').replace(/^\//, '')
    const row = byApp.get(c.Labels?.[LABEL_APP])
    const stray =
      !row || c.Labels?.[LABEL_ROLE] === 'migrate' || (c.Labels?.[LABEL_ROLE] === 'serve' && name !== containerName(row.slug))
    // A migrate job that is still running belongs to a deploy in progress.
    if (stray && !(c.Labels?.[LABEL_ROLE] === 'migrate' && c.State === 'running')) {
      await docker.removeContainer(name || c.Id)
      log(`[deployer] removed stray container ${name || c.Id}`)
    }
  }
  const keep = new Set(
    rows.flatMap((r) => [r.desired_spec?.image, r.current_spec?.image, r.previous_spec?.image]).filter(Boolean),
  )
  for (const img of (await docker.listImages()) ?? []) {
    const digests = img.RepoDigests ?? []
    if (digests.some((d) => keep.has(d))) continue
    // An image a container still uses refuses to go; that is fine.
    await docker.removeImage(img.Id).catch(() => undefined)
  }
}
