/**
 * The Pro edition's transport for a package's `bw.api` calls.
 *
 * A package cannot fetch -- its frame carries `connect-src 'none'` -- so the
 * bridge hands the request here, and this sends it on to the Pro server's
 * gateway at `/api/pro/apps/<id>/…`. The gateway checks the session and the
 * user's policy, signs who they are for the service, and forwards it
 * (`proserver/gateway.mjs`). The session cookie goes with the request as it
 * does with every call to the server; the package never sees it, and the
 * gateway strips it before anything reaches the service.
 *
 * Installed by `pro/main.tsx` through `lib/packages/transport.ts`, so nothing
 * here is in the desktop bundle.
 */

import { MAX_API_RESPONSE, type AppTransport } from '@/lib/packages/transport'
import { BASE_URL } from './api'

export const appApi: AppTransport = async (pkgId, request) => {
  let res: Response
  try {
    res = await fetch(`${BASE_URL}/apps/${encodeURIComponent(pkgId)}${request.path}`, {
      method: request.method,
      credentials: 'same-origin',
      headers: {
        'X-BeanWeb': '1',
        ...(request.body !== undefined ? { 'Content-Type': request.contentType ?? 'application/json' } : {}),
      },
      ...(request.body !== undefined ? { body: request.body } : {}),
    })
  } catch {
    throw new Error('The BeanWeb server could not be reached.')
  }
  const body = await res.text()
  if (body.length > MAX_API_RESPONSE) {
    throw new Error(`The service's answer was larger than ${MAX_API_RESPONSE / 1024} KiB.`)
  }
  return {
    status: res.status,
    contentType: res.headers.get('Content-Type') ?? 'application/octet-stream',
    body,
  }
}
