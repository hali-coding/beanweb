import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3'
import { BEHIND_FAILED, HttpError } from './http.mjs'
import { AddressRefused, parseEndpoint, publicLookup } from './outbound.mjs'
import { MAX_SHARED_FILE, sharedName, sharedText } from './shared.mjs'

/**
 * A bucket, or a folder of one, as a drive: the only code that talks to S3.
 *
 * Paths are the desktop's (`/notes/a.txt`) and have been checked by then; keys
 * are the prefix and the rest. What a bucket answers is not trusted: a key
 * outside the prefix, or one that could not be a name here, is left out.
 *
 * S3 has no folders, and two things follow. A folder is a prefix, kept while
 * empty by an object named `folder/`. And only files are renamed, and only
 * empty folders deleted: either would be a request per object in there, and
 * could stop half way.
 *
 * Nothing thrown from here carries the server's own words, which can quote the
 * access key or say what answers on a port. Why there was no connection is told
 * in ours: only a public address, or one allowed by name, gets that far.
 */

export const PAGE = 1000
const MAX_KEY = 1024

const agents = {
  public: new HttpsAgent({ keepAlive: true, maxSockets: 32, lookup: publicLookup }),
  https: new HttpsAgent({ keepAlive: true, maxSockets: 32 }),
  http: new HttpAgent({ keepAlive: true, maxSockets: 32 }),
}

/** Idle connections would keep a server that is stopping from exiting. */
export const closeIdle = () => Object.values(agents).forEach((agent) => agent.destroy())

const UNREACHABLE = 'The storage server did not answer as an S3 server should. Check the endpoint.'
const REASONS = {
  NoSuchBucket: 'There is no such bucket on that server.',
  PermanentRedirect: 'That bucket is in another region, or needs another endpoint.',
  AuthorizationHeaderMalformed: 'That bucket is in another region.',
  IllegalLocationConstraintException: 'That bucket is in another region.',
  InvalidAccessKeyId: 'The storage server does not accept this key.',
  SignatureDoesNotMatch: 'The storage server does not accept this key.',
  AccessDenied: 'The storage server does not allow this key to do that.',
  Forbidden: 'The storage server does not allow this key to do that.',
  Unauthorized: 'The storage server does not accept this key.',
  RequestTimeTooSkewed: "This server's clock is wrong, so the storage server refuses it.",
  EntityTooLarge: 'That file is too large for the storage server.',
  // What R2 says to a key that is too long or too short.
  InvalidArgument: 'The storage server refused the request. Check that each key is whole and in its own field.',
  InvalidRegionName: 'The storage server does not know that region.',
  TooManyRequests: 'The storage server is busy. Try again in a moment.',
  SlowDown: 'The storage server is busy. Try again in a moment.',
  ServiceUnavailable: 'The storage server is busy. Try again in a moment.',
}

const statusOf = (err) => err?.$metadata?.httpStatusCode
const isConflict = (err) => statusOf(err) === 412 || err?.name === 'ConditionalRequestConflict'
const isThrottled = (err) => statusOf(err) === 429 || err?.name === 'SlowDown'
const isMissing = (err) => statusOf(err) === 404 && err?.name !== 'NoSuchBucket'

/** Why there was no connection, for what the person can do something about. */
function connectionTrouble({ code } = {}) {
  if (typeof code !== 'string') return null
  if (['ENOTFOUND', 'EAI_AGAIN', 'ENODATA'].includes(code)) return 'No server of that name could be found. Check the endpoint.'
  if (code === 'EPROTO' || code.startsWith('ERR_SSL_')) return 'The server there does not answer over https. Check the endpoint and its port.'
  if (/CERT|^UNABLE_TO_/.test(code)) return "The storage server's certificate is not one this server trusts, or is for another name."
  return null
}

/** Whatever went wrong, as a sentence for the person. */
function told(err) {
  if (err instanceof HttpError) return err
  if (err instanceof AddressRefused) return new HttpError(400, err.message)
  const reason = connectionTrouble(err) ?? REASONS[err?.name] ?? (statusOf(err) === 403 ? REASONS.AccessDenied : statusOf(err) === 301 ? REASONS.PermanentRedirect : UNREACHABLE)
  return new HttpError(BEHIND_FAILED, reason)
}

const TYPES = {
  css: 'text/css', csv: 'text/csv', htm: 'text/html', html: 'text/html', js: 'text/javascript', json: 'application/json',
  md: 'text/markdown', svg: 'image/svg+xml', xml: 'application/xml',
}
const typeFor = (key) => {
  const type = TYPES[key.slice(key.lastIndexOf('.') + 1).toLowerCase()] ?? 'text/plain'
  return type.startsWith('text/') ? `${type}; charset=utf-8` : type
}

/**
 * `settings` is `{ endpoint, region, bucket, prefix, pathStyle }` and `keys`
 * `{ accessKeyId, secretAccessKey }`.
 */
export function openBucket(settings, keys, { allowedEndpoints, requestMs = 20_000 }) {
  const { bucket, prefix } = settings
  // Again, and not only when it was saved: what is allowed may have changed.
  let parsed
  try {
    parsed = parseEndpoint(settings.endpoint, allowedEndpoints)
  } catch (err) {
    throw new HttpError(400, err.message)
  }
  const client = new S3Client({
    endpoint: parsed.endpoint,
    region: settings.region,
    // An endpoint allowed by name is not checked as it is connected to, so the bucket may not change the name.
    forcePathStyle: settings.pathStyle || parsed.allowed,
    credentials: keys,
    maxAttempts: 2,
    // Not every S3 server knows the newer checksums.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    // A redirect is not followed: this handler never does, and the SDK is not asked to.
    followRegionRedirects: false,
    requestHandler: {
      httpAgent: agents.http,
      httpsAgent: parsed.allowed ? agents.https : agents.public,
      connectionTimeout: 5000,
      requestTimeout: requestMs,
      throwOnRequestTimeout: true,
      socketTimeout: requestMs,
    },
  })
  const send = (command) => client.send(command)

  const keyOf = (path) => {
    const key = prefix + path.slice(1)
    // One byte for the `/` of a folder.
    if (Buffer.byteLength(key) >= MAX_KEY) throw new HttpError(400, 'That path is too long for this drive.')
    return key
  }
  const head = async (path) => {
    try {
      return await send(new HeadObjectCommand({ Bucket: bucket, Key: keyOf(path) }))
    } catch (err) {
      if (isMissing(err)) return null
      throw err
    }
  }
  const folderAt = async (path) =>
    (await send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${keyOf(path)}/`, MaxKeys: 1 }))).KeyCount > 0
  /** What is there, as the desktop's conflict. */
  const conflict = async (path) => {
    if (await folderAt(path)) return { conflict: { version: 0, by: null, kind: 'dir' } }
    const there = await head(path)
    return { conflict: there ? { version: there.ETag, by: null, kind: 'text' } : { version: 0, by: null, kind: null } }
  }
  const fileNode = (path, etag, size, modified) => ({ path, kind: 'text', version: etag, size, modified: modified.getTime() })

  const remove = async (key, etag) => {
    const params = { Bucket: bucket, Key: key }
    try {
      await send(new DeleteObjectCommand({ ...params, IfMatch: etag }))
    } catch (err) {
      // Some servers do everything but this. What it holds was compared a moment ago.
      if (statusOf(err) !== 501) throw err
      await send(new DeleteObjectCommand(params))
    }
  }

  const ops = {
    /** One page of what is in a folder. `next` is the token for the one after. */
    async list(path, token) {
      const base = path === '/' ? prefix : `${keyOf(path)}/`
      const page = await send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: base, Delimiter: '/', MaxKeys: PAGE, ContinuationToken: token || undefined }),
      )
      const nodes = []
      let skipped = 0
      const add = (key, node) => {
        // The folder's own marker.
        if (key === base) return
        const name = key?.startsWith(base) ? key.slice(base.length) : ''
        try {
          nodes.push(node(`${path === '/' ? '' : path}/${sharedName(name)}`))
        } catch {
          skipped += 1
        }
      }
      for (const p of page.CommonPrefixes ?? []) add(p.Prefix?.replace(/\/$/, ''), (at) => ({ path: at, kind: 'dir', version: 0, modified: 0 }))
      for (const o of page.Contents ?? []) add(o.Key, (at) => fileNode(at, o.ETag, o.Size ?? 0, o.LastModified ?? new Date(0)))
      return { nodes, skipped, next: page.IsTruncated ? page.NextContinuationToken : null }
    },

    /** A file's text and the version it is. */
    async read(path) {
      let object
      try {
        object = await send(new GetObjectCommand({ Bucket: bucket, Key: keyOf(path) }))
      } catch (err) {
        if (isMissing(err)) throw new HttpError(404, 'That is no longer on this drive.')
        throw err
      }
      const tooLarge = () => {
        object.Body.destroy()
        return new HttpError(413, `That file is larger than ${MAX_SHARED_FILE / 1024 / 1024} MB, so it can only be downloaded.`)
      }
      if (object.ContentLength > MAX_SHARED_FILE) throw tooLarge()
      const chunks = []
      let size = 0
      for await (const chunk of object.Body) {
        size += chunk.length
        if (size > MAX_SHARED_FILE) throw tooLarge()
        chunks.push(chunk)
      }
      let content
      try {
        content = sharedText(Buffer.concat(chunks))
      } catch {
        throw new HttpError(415, 'That is not a text file, so it can only be downloaded.')
      }
      return { node: { ...fileNode(path, object.ETag, size, object.LastModified ?? new Date()), content } }
    },

    /** The file as it is, as a stream, with its length. */
    async download(path, signal) {
      try {
        const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: keyOf(path) }), { abortSignal: signal })
        return { body: object.Body, size: object.ContentLength }
      } catch (err) {
        if (isMissing(err)) throw new HttpError(404, 'That is no longer on this drive.')
        throw err
      }
    },

    /** `version` is the one the text was based on, and 0 makes a new file. */
    async write(path, content, version) {
      const key = keyOf(path)
      const body = Buffer.from(content)
      let keep = { ContentType: typeFor(key) }
      if (version) {
        // Writing an object replaces everything about it, so that goes along.
        const there = await head(path)
        if (there?.ETag !== version) return conflict(path)
        keep = {
          ContentType: there.ContentType, CacheControl: there.CacheControl, ContentDisposition: there.ContentDisposition,
          ContentLanguage: there.ContentLanguage, Metadata: there.Metadata,
        }
      } else if (await folderAt(path)) return conflict(path)
      try {
        const done = await send(
          new PutObjectCommand({ ...keep, Bucket: bucket, Key: key, Body: body, ...(version ? { IfMatch: version } : { IfNoneMatch: '*' }) }),
        )
        return { node: fileNode(path, done.ETag, body.length, new Date()) }
      } catch (err) {
        if (isConflict(err) || isMissing(err)) return conflict(path)
        throw err
      }
    },

    async mkdir(path) {
      if ((await head(path)) || (await folderAt(path))) return conflict(path)
      await send(new PutObjectCommand({ Bucket: bucket, Key: `${keyOf(path)}/`, Body: Buffer.alloc(0) }))
      return { node: { path, kind: 'dir', version: 0, modified: Date.now() } }
    },

    /** A file, to another name in the same folder. */
    async rename(path, name) {
      const target = `${path.slice(0, path.lastIndexOf('/'))}/${name}`
      const there = await head(path)
      if (!there) {
        if (await folderAt(path)) throw new HttpError(400, 'A folder on this kind of drive cannot be renamed.')
        throw new HttpError(404, 'That is no longer on this drive.')
      }
      if (target === path) return { ok: true }
      // Asked first, as not every server minds a copy's If-None-Match.
      if ((await head(target)) || (await folderAt(target))) return conflict(target)
      const copy = {
        Bucket: bucket, Key: keyOf(target), CopySourceIfMatch: there.ETag,
        CopySource: `${bucket}/${keyOf(path).split('/').map(encodeURIComponent).join('/')}`,
      }
      try {
        await send(new CopyObjectCommand({ ...copy, IfNoneMatch: '*' })).catch((err) => {
          if (statusOf(err) !== 501) throw err
          return send(new CopyObjectCommand(copy))
        })
      } catch (err) {
        // Either condition: the target has been made since, or the file changed.
        if (isConflict(err)) return conflict((await head(target)) ? target : path)
        throw err
      }
      try {
        await remove(keyOf(path), there.ETag)
      } catch {
        throw new HttpError(BEHIND_FAILED, `It was copied to "${name}", but the one under the old name could not be deleted.`)
      }
      return { ok: true }
    },

    /** A file as it was at `version`, or an empty folder. */
    async remove(path, version) {
      const there = await head(path)
      if (there) {
        // Compared here as well, as not every server minds a deletion's If-Match.
        if (there.ETag !== version) return conflict(path)
        try {
          await remove(keyOf(path), version)
        } catch (err) {
          if (isConflict(err)) return conflict(path)
          throw err
        }
        return { ok: true }
      }
      const marker = `${keyOf(path)}/`
      const inside = await send(new ListObjectsV2Command({ Bucket: bucket, Prefix: marker, MaxKeys: 2 }))
      if (!inside.KeyCount) throw new HttpError(404, 'That is no longer on this drive.')
      if (inside.Contents.some((o) => o.Key !== marker)) throw new HttpError(409, 'Only an empty folder can be deleted from this kind of drive.')
      await send(new DeleteObjectCommand({ Bucket: bucket, Key: marker }))
      return { ok: true }
    },

    /**
     * Whether it works, and what can be done with it: `safe` to change, `denied`
     * to this key, or `unsafe`, when the server does not refuse a write over a
     * newer version. Finding out takes writing a small file and deleting it.
     */
    async test({ write }) {
      await send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, Delimiter: '/', MaxKeys: 1 }))
      if (!write) return { writes: 'denied' }
      const params = { Bucket: bucket, Key: `${prefix}.beanweb-test-${randomUUID()}` }
      // R2 takes one write a second to one key, and this makes several. Taken for an
      // answer, that would make the drive read only, or leave the file there.
      const patiently = async (command) => {
        for (let tries = 1; ; tries++) {
          try {
            return await send(command())
          } catch (err) {
            if (!isThrottled(err) || tries === 4) throw err
            await sleep(1100)
          }
        }
      }
      const put = (Body, condition) => patiently(() => new PutObjectCommand({ ...params, Body: Buffer.from(Body), ...condition }))
      const refuses = (attempt) => attempt.then(() => false, (err) => {
        if (isThrottled(err)) throw err
        return isConflict(err)
      })
      let made
      try {
        made = await put('one', { IfNoneMatch: '*' })
      } catch (err) {
        if (statusOf(err) === 403) return { writes: 'denied' }
        if (statusOf(err) === 501 || statusOf(err) === 400) return { writes: 'unsafe' }
        throw err
      }
      let safe
      try {
        safe =
          (await refuses(put('two', { IfNoneMatch: '*' }))) &&
          (await refuses(put('two', { IfMatch: '"00000000000000000000000000000000"' }))) &&
          (await put('two', { IfMatch: made.ETag }).then(() => true, (err) => {
            if (isThrottled(err)) throw err
            return false
          }))
      } finally {
        await patiently(() => new DeleteObjectCommand(params)).catch(() => {
          throw new HttpError(BEHIND_FAILED, `The test file "${params.Key}" could not be deleted and is still in the bucket. The key has to be allowed to delete, or the drive read only.`)
        })
      }
      return { writes: safe ? 'safe' : 'unsafe' }
    },
  }
  // One place where what the server said is turned into what the person is told.
  const guarded = Object.fromEntries(
    Object.entries(ops).map(([name, run]) => [
      name,
      async (...args) => {
        try {
          return await run(...args)
        } catch (err) {
          const out = told(err)
          // Only ever names, and only if they look like one: the other server may have chosen them.
          if (!(err instanceof HttpError)) console.error(`[proserver] s3 ${name}: ${[err?.name, err?.code].filter((w) => /^\w{1,60}$/.test(w ?? '')).join(' ') || 'failed'} ${statusOf(err) ?? ''}`)
          throw out
        }
      },
    ]),
  )
  // Nothing to close: the sockets belong to `agents`, and destroying the client would end everyone's.
  return guarded
}
