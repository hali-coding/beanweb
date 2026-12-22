import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONNECTION_ALLOWLIST } from '@/lib/packages/connections'

const ROOT = join(__dirname, '..')
const read = (...path: string[]) => readFileSync(join(ROOT, ...path), 'utf8')
const sites = readdirSync(join(ROOT, 'deploy', 'nginx')).map((f) => ['deploy', 'nginx', f])

describe('the Connection-Allowlist header', () => {
  it.each([['docker', 'nginx.conf'], ...sites])('is sent as written by %s/%s %s', (...path) => {
    expect(read(...path.filter(Boolean))).toContain(`add_header Connection-Allowlist '${CONNECTION_ALLOWLIST}' always;`)
  })

  it('names every host the page itself goes to', () => {
    // A link or a call to a host that is not here is blocked in Chrome, and
    // nothing in jsdom would say so.
    const files = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f))
    const hosts = new Set(
      files.flatMap((f) => [...read('src', f).matchAll(/https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)].map((m) => m[1])),
    )
    hosts.delete('www.w3.org') // SVG's namespace, which is a name and not a place.
    for (const host of hosts) expect(CONNECTION_ALLOWLIST, host).toContain(`"https://${host}"`)
    expect(hosts).toContain('github.com')
  })
})
