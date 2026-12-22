/**
 * The HTML a package's iframe is given.
 *
 * Assembled here rather than in the component so it can be asserted on in a
 * test -- jsdom never runs an iframe's scripts, so the *content* of the
 * document is the only part of the sandbox the suite can actually check.
 *
 * Everything is inlined. The guest is on an opaque origin and there is no
 * server route serving package files, so it cannot fetch anything of its own;
 * `srcdoc` is the only way its code reaches it.
 */

import { decodeText } from './archive'
import TOKENS from '@/styles/tokens.css?raw'
import WIDGETS from '@/styles/widgets.css?raw'
import type { Theme } from '@/lib/theme'
import KIT_CSS from './guest/kit.css?raw'
import KIT from './guest/kit.js?raw'
import SHIM from './guest/shim.js?raw'
import { sha256 } from './sha256'
import type { PackageFiles, PackageManifest } from './types'

/**
 * The guest's own Content-Security-Policy.
 *
 * The sandbox attribute stops a package *reading* BeanWeb's data. This stops it
 * *sending* anything anywhere -- without it, a package granted `fs` could read
 * the user's files in its folder and POST them off, and the isolation would
 * have bought nothing. `default-src 'none'` denies by default and the rest is
 * the shortest list that still lets a page draw itself.
 *
 * Scripts are named by their hashes rather than let in with `'unsafe-inline'`,
 * and that is what closes WebRTC, which no directive covers. A frame a package
 * makes inside its own inherits this policy and starts with a constructor of
 * its own, so *any* script that could run there would be a way out. The only
 * ones that can are the ones below, and every one of them starts with `GUARD`.
 */
const policy = (scripts: readonly string[]) => [
  "default-src 'none'",
  `script-src ${scripts.length ? scripts.join(' ') : "'none'"}`,
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "form-action 'none'",
].join('; ')

/**
 * What every script of a package starts with, and without a line break, so that
 * line numbers in an error stay the author's. It stops the script if it did
 * not work. Never let a script into the policy without it.
 *
 * It says `this` and not `window`: a package can replay its own script, hash
 * and all, as a module in a frame of its own, and a `function window(){}`
 * further down would there be what `window` meant here. Nothing can redefine
 * `this`, and in a module it is undefined, so the guard throws.
 */
export const GUARD =
  'delete this.RTCPeerConnection;delete this.webkitRTCPeerConnection;' +
  "if('RTCPeerConnection'in this||'webkitRTCPeerConnection'in this)throw new Error('WebRTC is not available to a package.');"

/** Script text as the HTML parser will hand it on, which is what is hashed. */
const asParsed = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD')

/**
 * Whether a script opens with 'use strict', past any comments. One comment at a
 * time, never as one expression: that takes for ever over a line of slashes.
 */
const isStrict = (source: string): boolean => {
  const skip = /\s+|\/\/.*|\/\*[^]*?\*\//y
  let at = 0
  while (skip.test(source)) at = skip.lastIndex
  return /^(['"])use strict\1/.test(source.slice(at, at + 12))
}

const hashOf = (text: string) => `'sha256-${btoa(String.fromCharCode(...sha256(text)))}'`

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * Close a `</script>` appearing inside the package's own source.
 *
 * The entry script is dropped into a `<script>` element as text, so the parser
 * ends the block at the first `</script` in it -- inside a string literal or a
 * comment just the same -- and the rest of the program becomes markup. Breaking
 * the sequence is the standard fix and changes nothing about what runs.
 */
const escapeScript = (s: string): string => s.replace(/<\/(script)/gi, '<\\/$1')

/** Whether a package is given the widget kit, and with it the desktop's theme. */
export const usesKit = (manifest: Pick<PackageManifest, 'format'>): boolean => manifest.format >= 2

/** A plain page for a package whose entry script is missing or unreadable. */
export function buildErrorDocument(message: string): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy([])}">
<style>body{font:12px system-ui,sans-serif;margin:0;padding:16px;color:#333}</style>
<p>${escapeHtml(message)}</p>`
}

/**
 * The document for one package.
 *
 * A package may ship its own `index.html`, in which case the shim and the entry
 * script are injected into it; otherwise it gets a bare page. Either way the
 * CSP and the shim come first, so a package cannot displace them by shipping a
 * document of its own.
 */
export function buildDocument(
  manifest: PackageManifest,
  files: PackageFiles,
  theme: Theme = 'light',
): string {
  const entry = files[manifest.entry]
  if (!entry) return buildErrorDocument(`This package has no "${manifest.entry}".`)

  /*
   * The desktop's own stylesheets, and only for a package that says it is
   * written for them. An older one has a look of its own that these would half
   * overwrite -- and in the dark, black text it chose on grey it did not.
   */
  const kit = usesKit(manifest)
  const css = kit
    ? `${TOKENS}\n${WIDGETS}\n${KIT_CSS}`
    : 'html,body{margin:0;height:100%}body{font:12px system-ui,sans-serif}'

  const hashes: string[] = []
  const guarded = (source: string) => {
    // Behind the guard a 'use strict' is only a string, so it is said again.
    const text = (isStrict(source) ? "'use strict';" : '') + GUARD + asParsed(source)
    hashes.push(hashOf(text))
    return text
  }
  const shim = guarded(escapeScript(SHIM) + (kit ? `\n;${escapeScript(KIT)}` : ''))

  /*
   * A package's own markup goes in unsanitised, and that is correct: it is
   * alone on an opaque origin with nothing of BeanWeb's to reach. What keeps it
   * honest is the frame and the policy, not the markup -- contrast
   * `lib/draw/svg.ts`, where foreign markup is rendered into *this* page and so
   * must be scrubbed. Its own `<script>` elements are guarded and let in like
   * the entry; an `onclick="…"` is not, and does not run.
   */
  let page = files['index.html'] ? decodeText(files['index.html']) : ''
  if (/<script/i.test(page)) {
    const parsed = new DOMParser().parseFromString(`<!doctype html><html><head></head><body>${page}`, 'text/html')
    parsed.querySelectorAll('script').forEach((el) => {
      // Anything else in a script element is data, or a module, which the guard
      // would refuse anyway. It is left as it is, and does not run.
      if (!/^((text|application)\/javascript)?$/i.test((el.getAttribute('type') ?? '').trim())) return
      el.textContent = guarded(el.textContent ?? '')
    })
    page = parsed.body.innerHTML
  }
  const main = guarded(escapeScript(decodeText(entry)))

  const head =
    `<!doctype html><html${kit ? ` data-theme="${theme}"` : ''}><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${policy(hashes)}">` +
    `<title>${escapeHtml(manifest.name)}</title>` +
    `<style>${css}</style>` +
    `<script>${shim}</script></head>`

  /*
   * `<body>` is written out explicitly and the entry script goes inside it,
   * last. Without the tag the parser keeps every leading `<meta>`, `<style>`
   * and `<script>` in the head, and a package whose first line touches
   * `document.body` -- which is most of them -- gets null. Found by running one
   * in a real browser; jsdom never executes an iframe's scripts, so nothing in
   * the suite could have caught it.
   */
  return `${head}<body>${page}<script>${main}</script></body></html>`
}
