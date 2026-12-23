import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { checkBody, volumeName } from './plan.mjs'

/**
 * The users' image, built inside shellsd from `image/`.
 *
 * Built there rather than pulled so that a company running this needs no
 * registry of its own. The tag is a hash of the folder, so an unchanged one is
 * already there and a changed one is a new image; containers made from the old
 * one keep it until they are reset.
 */

const DIR = fileURLToPath(new URL('./image/', import.meta.url))
const REPO = 'beancontainer'

export function imageTag(dir = DIR) {
  const hash = createHash('sha256')
  for (const name of readdirSync(dir).sort()) hash.update(name).update('\0').update(readFileSync(`${dir}/${name}`)).update('\0')
  return `${REPO}:${hash.digest('hex').slice(0, 16)}`
}

export async function ensureImage(docker, { log, dir = DIR }) {
  const tag = imageTag(dir)
  const tags = async () => (await docker.listImages()).flatMap((i) => i.RepoTags ?? [])
  if (!(await tags()).includes(tag)) {
    log(`[proshell] building ${tag}`)
    const stream = await docker.buildImage({ context: dir, src: readdirSync(dir) }, { t: tag, forcerm: true })
    await new Promise((resolve, reject) => {
      docker.modem.followProgress(stream, (err, out) => {
        const failed = err ?? out?.find((l) => l.error)
        if (failed) reject(new Error(failed.message ?? failed.error))
        else resolve()
      })
    })
    log(`[proshell] built ${tag}`)
  }
  // Older ones go once nothing uses them; Docker refuses while something does.
  for (const old of await tags()) {
    if (old.startsWith(`${REPO}:`) && old !== tag) await docker.getImage(old).remove().catch(() => undefined)
  }
  return tag
}

/**
 * Run one container the way users' are run. The build proves nothing about
 * that: it uses the daemon's own runtime and no disk limit, so a host where
 * gVisor or the quota does not work would otherwise look ready.
 */
export async function checkRuntime(docker, { image, limits }) {
  const body = checkBody({ image, limits })
  const old = docker.getContainer(body.name)
  const storage = docker.getVolume(volumeName('check'))
  await old.remove({ force: true }).catch(() => undefined)
  await storage.remove().catch(() => undefined)
  const container = await docker.createContainer(body)
  try {
    await container.start()
    const { StatusCode } = await container.wait()
    if (StatusCode !== 0) throw new Error(`a container ended with ${StatusCode}`)
  } finally {
    await container.remove({ force: true }).catch(() => undefined)
    await storage.remove().catch(() => undefined)
  }
}
