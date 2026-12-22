/**
 * SHA-256, for the hashes in a package's Content-Security-Policy.
 *
 * Written out because `crypto.subtle` is missing where BeanWeb still has to
 * run packages: on a plain-http address, which is what a self-hosted copy on
 * an office network usually has. It is also synchronous, as the document is.
 */

/** The first 32 bits of the fractional parts of `root` of the first primes. */
function constants(count: number, root: (n: number) => number): number[] {
  const out: number[] = []
  for (let n = 2; out.length < count; n++) {
    let prime = true
    for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false
    if (prime) out.push(((root(n) % 1) * 2 ** 32) | 0)
  }
  return out
}
const K = constants(64, Math.cbrt)
const START = constants(8, Math.sqrt)

export function sha256(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text)
  const padded = new Uint8Array(((bytes.length + 72) >> 6) << 6)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 2 ** 29))
  view.setUint32(padded.length - 4, bytes.length << 3)

  const h = Int32Array.from(START)
  const w = new Int32Array(64)
  const turn = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let at = 0; at < padded.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(at + i * 4)
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]
      const b = w[i - 2]
      w[i] =
        w[i - 16] + (turn(a, 7) ^ turn(a, 18) ^ (a >>> 3)) +
        w[i - 7] + (turn(b, 17) ^ turn(b, 19) ^ (b >>> 10))
    }
    let [a, b, c, d, e, f, g, last] = h
    for (let i = 0; i < 64; i++) {
      const t1 = (last + (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
      const t2 = ((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
      last = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    ;[a, b, c, d, e, f, g, last].forEach((v, i) => (h[i] += v))
  }

  const out = new DataView(new ArrayBuffer(32))
  h.forEach((v, i) => out.setInt32(i * 4, v))
  return new Uint8Array(out.buffer)
}
