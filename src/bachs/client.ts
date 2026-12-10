// The Bachs API (https://docs.bachs.io). Server only: the secret key never
// reaches a browser. Ported from SquadOut's working integration.

const SANDBOX_URL = 'https://sandbox-api.bachs.io'
const LIVE_URL = 'https://api.bachs.io'

export type BachsConfig = {
  key: string
  baseUrl: string
  sandbox: boolean
  timeoutMs: number
  fetch: typeof fetch
}

export type BachsOptions = {
  /** A secret key: `sk_sandbox_…` while building, `sk_live_…` in production. The API address follows it. */
  apiKey: string
  /** How long to wait for an answer. Default 10 seconds. */
  timeoutMs?: number
  /**
   * Refuse a sandbox key, so test cards can't pay in production. Default:
   * on when `NODE_ENV` is `production`.
   */
  refuseSandbox?: boolean
  /** For tests. */
  fetch?: typeof fetch
}

export function bachsConfig(options: BachsOptions): BachsConfig {
  const key = options.apiKey.trim()
  const sandbox = key.startsWith('sk_sandbox_')
  if (!sandbox && !key.startsWith('sk_live_'))
    throw new Error('The Bachs key isn’t a secret key (sk_sandbox_… or sk_live_…).')
  const refuseSandbox = options.refuseSandbox ?? process.env.NODE_ENV === 'production'
  if (sandbox && refuseSandbox) throw new Error('A Bachs sandbox key can’t be used in production. Use an sk_live_ key.')
  return {
    key,
    baseUrl: sandbox ? SANDBOX_URL : LIVE_URL,
    sandbox,
    timeoutMs: options.timeoutMs ?? 10_000,
    fetch: options.fetch ?? fetch,
  }
}

/** A failed Bachs call. `status` 0 means it never answered (timeout, network). */
export class BachsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(message)
    this.name = 'BachsError'
  }
}

export async function bachsRequest<T>(
  config: BachsConfig,
  path: string,
  init: {
    method?: 'GET' | 'POST'
    body?: unknown
    idempotencyKey?: string
    /** Act as this connected account (`X-Account-Id`): its balance, bank accounts and payouts. */
    accountId?: string
  } = {},
): Promise<T> {
  let response: Response
  try {
    response = await config.fetch(`${config.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${config.key}`,
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init.idempotencyKey ? { 'Idempotency-Key': init.idempotencyKey } : {}),
        ...(init.accountId ? { 'X-Account-Id': init.accountId } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(config.timeoutMs),
    })
  } catch (cause) {
    throw new BachsError(`Bachs didn’t answer: ${cause instanceof Error ? cause.message : String(cause)}`, 0)
  }
  const text = await response.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    // Not JSON: the status says enough.
  }
  if (!response.ok) {
    const error = (body ?? {}) as { detail?: unknown; error_code?: unknown }
    throw new BachsError(
      typeof error.detail === 'string' ? error.detail : `Bachs answered ${response.status}.`,
      response.status,
      typeof error.error_code === 'string' ? error.error_code : null,
    )
  }
  return body as T
}

/**
 * Bachs's money is a decimal string in naira ("4500.00"). Turns it into
 * kobo exactly, without going through a float, or throws.
 */
export function koboFromNaira(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string') throw new TypeError(`Expected a naira amount, got ${typeof value}`)
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text.trim())
  if (!match) throw new TypeError(`Expected a naira amount like "4500.00", got "${text.slice(0, 40)}"`)
  const kobo = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
  if (!Number.isSafeInteger(kobo)) throw new RangeError(`Naira amount ${text} is too large`)
  return kobo
}
