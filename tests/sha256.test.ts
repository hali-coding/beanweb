import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { sha256 } from '@/lib/packages/sha256'

it('agrees with a real one, at every length around a block and past ascii', () => {
  const samples = [...Array(140).keys()].map((n) => 'a'.repeat(n))
  samples.push('h\u00e9llo \u{1f600}', 'x'.repeat(100_003))
  for (const s of samples) {
    expect(Buffer.from(sha256(s)).toString('hex')).toBe(createHash('sha256').update(s).digest('hex'))
  }
})
