import { createHmac, timingSafeEqual } from 'node:crypto'
import type { PaymentEvent } from '../payments.js'

/** Deliveries signed longer ago (or further ahead) than this are refused as replays: Bachs's own default. */
const SIGNATURE_TOLERANCE_S = 300

/**
 * True when a delivery came from Bachs: an HMAC-SHA256 of
 * `"{timestamp}.{raw body}"` with the endpoint's signing secret. Reads
 * `X-Bachs-Signature-V2` (`t=…,v1=…`; any `v1` may match, which keeps
 * deliveries verifying while a secret is rotated), or else the older
 * `X-Bachs-Timestamp` + `X-Bachs-Signature` pair.
 */
export function verifyBachsSignature(rawBody: string, headers: Headers, secret: string, now = Date.now()): boolean {
  let timestamp: string | null = null
  let signatures: string[] = []

  const v2 = headers.get('x-bachs-signature-v2')
  if (v2) {
    for (const part of v2.split(',')) {
      const [key, ...rest] = part.trim().split('=')
      const value = rest.join('=')
      if (key === 't') timestamp = value
      if (key === 'v1' && value) signatures.push(value)
    }
  } else {
    timestamp = headers.get('x-bachs-timestamp')
    const v1 = headers.get('x-bachs-signature')
    signatures = v1 ? [v1] : []
  }

  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || signatures.length === 0) return false
  if (Math.abs(now / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_S) return false

  const expected = Buffer.from(createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex'))
  return signatures.some((signature) => {
    const given = Buffer.from(signature.trim())
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}

/** Events that may finish a payment. Either can come first; both settle it once. */
const PAID = new Set(['checkout.completed', 'collection.succeeded'])
const EXPIRED = new Set(['checkout.expired'])

/** The event kitty cares about for each Bachs event type it reads. */
function kindOf(type: string): PaymentEvent['kind'] {
  if (PAID.has(type)) return 'checkout_paid'
  if (EXPIRED.has(type)) return 'checkout_expired'
  if (type === 'payout.paid') return 'payout_paid'
  if (type === 'payout.failed') return 'payout_failed'
  if (type === 'refund.paid') return 'refund_paid'
  if (type === 'refund.failed') return 'refund_failed'
  return 'other'
}

/** Reads a verified delivery's body into the engine's terms. */
export function parseBachsEvent(rawBody: string): { ok: true; event: PaymentEvent } | { ok: false; code: 'bad_json' } {
  let body: { id?: unknown; type?: unknown; data?: unknown }
  try {
    body = JSON.parse(rawBody)
  } catch {
    return { ok: false, code: 'bad_json' }
  }
  if (typeof body !== 'object' || body === null || typeof body.type !== 'string') return { ok: false, code: 'bad_json' }
  const data = (typeof body.data === 'object' && body.data !== null ? body.data : {}) as Record<string, unknown>
  return {
    ok: true,
    event: {
      id: typeof body.id === 'string' ? body.id : null,
      kind: kindOf(body.type),
      type: body.type,
      checkoutId: typeof data.checkout_id === 'string' ? data.checkout_id : null,
      // Payout events name the payout `withdrawal_id`, not `id`.
      payoutId: typeof data.withdrawal_id === 'string' ? data.withdrawal_id : null,
      reference: typeof data.reference === 'string' ? data.reference : null,
    },
  }
}
