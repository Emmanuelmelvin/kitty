import type { Db } from './db.js'
import type { Logger } from './logger.js'
import { MAX_AMOUNT_KOBO, toKobo } from './money.js'
import type { PaymentEvent, Payments } from './payments.js'
import { handleRefundEvent } from './leaving.js'
import { handlePayoutEvent } from './payouts.js'
import { refusable, type Result } from './results.js'

export type ContributionStatus = 'pending' | 'confirmed' | 'expired'

export type Contribution = {
  id: string
  poolId: string
  memberRef: string
  amountKobo: number
  /** The app's cut, taken before the money lands in the pool. */
  platformFeeKobo: number
  /** What lands in the pool, and so what the member's stake grows by. */
  netKobo: number
  status: ContributionStatus
  /** Where to send the member to pay. Only while it's `pending`. */
  checkoutUrl: string | null
  expiresAt: string
  confirmedAt: string | null
  createdAt: string
}

export type StartContributionCode = 'not_found' | 'not_member' | 'amount_bad' | 'holder_not_ready'
export type SettleContributionCode = 'not_found' | 'checkout_mismatch'
export type WebhookCode = 'bad_signature' | 'bad_json'

/** What one sweep of `settle()` did with waiting contributions. */
export type ContributionSweep = { checked: number; confirmed: number; expired: number; waiting: number; failed: number }

/** How long a checkout stays open at the provider. The row waits five minutes more, so the checkout ends first. */
export const CHECKOUT_MINUTES = 30

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REFERENCE = /^kitty_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/** The checkout reference for a contribution: how a webhook finds its way back. */
export const contributionReference = (id: string) => `kitty_${id}`
/** The idempotency key for a contribution's checkout. */
export const contributionKey = (id: string) => `kitty_contribution_${id}`

type Ctx = { db: Db; payments: Payments; log: Logger }

/** A contribution row as kitty.contribution_json gives it. */
type Row = {
  id: string
  pool_id: string
  member_ref: string
  amount_kobo: unknown
  platform_fee_kobo: unknown
  net_kobo: unknown
  status: ContributionStatus
  checkout_id: string | null
  checkout_url: string | null
  payment_id: string | null
  expires_at: string
  confirmed_at: string | null
  created_at: string
}

export function toContribution(row: Row): Contribution {
  return {
    id: row.id,
    poolId: row.pool_id,
    memberRef: row.member_ref,
    amountKobo: toKobo(row.amount_kobo),
    platformFeeKobo: toKobo(row.platform_fee_kobo),
    netKobo: toKobo(row.net_kobo),
    status: row.status,
    checkoutUrl: row.status === 'pending' ? row.checkout_url : null,
    expiresAt: row.expires_at,
    confirmedAt: row.confirmed_at,
    createdAt: row.created_at,
  }
}

async function one(db: Db, sql: string, params: unknown[]): Promise<Row> {
  const [result] = await db.query<{ row: Row }>(sql, params)
  if (!result?.row) throw new Error(`kitty: ${sql} returned nothing`)
  return result.row
}

/** Adds `contribution=<id>` to the app's return URL, so the page it lands on can settle it. */
function withContribution(returnUrl: string | undefined, id: string): string | undefined {
  if (!returnUrl) return undefined
  const url = new URL(returnUrl)
  url.searchParams.set('contribution', id)
  return url.toString()
}

export async function startContribution(
  ctx: Ctx,
  input: { pool: string; member: string; amountKobo: number; returnUrl?: string; email?: string },
): Promise<Result<{ contribution: Contribution; checkoutUrl: string; resumed: boolean }, StartContributionCode>> {
  if (!UUID.test(input.pool)) return { ok: false, code: 'not_found' }
  if (!Number.isSafeInteger(input.amountKobo) || input.amountKobo <= 0 || input.amountKobo > MAX_AMOUNT_KOBO)
    return { ok: false, code: 'amount_bad' }

  // A waiting checkout may have been paid since: find out before starting again.
  await settleDue(ctx, { pool: input.pool, member: input.member, limit: 3 })

  const started = await refusable(['not_found', 'not_member', 'amount_bad'] as const, () =>
    ctx.db.query<{ started: { contribution: Row; resumed: boolean; holder_account_id: string } }>(
      'select kitty.start_contribution($1, $2, $3) as started',
      [input.pool, input.member, input.amountKobo],
    ),
  )
  if (!started.ok) return started
  const answer = started.value[0]?.started
  if (!answer) throw new Error('kitty.start_contribution returned nothing')
  const row = answer.contribution

  if (row.checkout_url) {
    return { ok: true, contribution: toContribution(row), checkoutUrl: row.checkout_url, resumed: answer.resumed }
  }

  // No checkout yet: a new contribution, or one whose checkout call failed last time.
  if (!(await ctx.payments.accountReady(answer.holder_account_id))) {
    await one(ctx.db, 'select kitty.expire_contribution($1) as row', [row.id])
    ctx.log.warn('kitty contribution refused: the holder’s account isn’t ready', { poolId: input.pool })
    return { ok: false, code: 'holder_not_ready' }
  }
  const returnUrl = withContribution(input.returnUrl, row.id)
  const checkout = await ctx.payments.createCheckout({
    key: contributionKey(row.id),
    reference: contributionReference(row.id),
    amountKobo: toKobo(row.amount_kobo),
    destinationAccountId: answer.holder_account_id,
    platformFeeKobo: toKobo(row.platform_fee_kobo),
    expiresInMinutes: CHECKOUT_MINUTES,
    ...(returnUrl ? { returnUrl } : {}),
    ...(input.email ? { email: input.email } : {}),
  })
  await ctx.db.query('select kitty.attach_checkout($1, $2, $3)', [row.id, checkout.checkoutId, checkout.checkoutUrl])
  ctx.log.info('kitty contribution started', {
    contributionId: row.id,
    poolId: input.pool,
    amountKobo: row.amount_kobo,
  })

  const saved = await one(ctx.db, 'select kitty.find_contribution($1, null) as row', [row.id])
  return { ok: true, contribution: toContribution(saved), checkoutUrl: checkout.checkoutUrl, resumed: answer.resumed }
}

/**
 * Asks the provider about one contribution and records what it says. Only a
 * checkout the provider reports `completed`, for this contribution's
 * reference, amount and currency, confirms it.
 */
async function settleRow(
  ctx: Ctx,
  row: Row,
  checkoutHint: string | null,
): Promise<Result<{ contribution: Contribution }, SettleContributionCode>> {
  if (row.status === 'confirmed') return { ok: true, contribution: toContribution(row) }

  const checkoutId = row.checkout_id ?? checkoutHint
  if (!checkoutId) {
    // Never got a checkout: once its time is up, nobody can pay it.
    if (row.status === 'pending' && Date.parse(row.expires_at) <= Date.now())
      row = await one(ctx.db, 'select kitty.expire_contribution($1) as row', [row.id])
    return { ok: true, contribution: toContribution(row) }
  }

  const checkout = await ctx.payments.getCheckout(checkoutId)
  const amountKobo = toKobo(row.amount_kobo)
  if (checkout.reference !== contributionReference(row.id)) {
    ctx.log.error('kitty checkout belongs to something else', { contributionId: row.id, checkoutId })
    return { ok: false, code: 'checkout_mismatch' }
  }

  if (checkout.status === 'completed') {
    if (checkout.amountKobo !== amountKobo || checkout.currency !== 'NGN') {
      ctx.log.error('kitty checkout paid a different amount', {
        contributionId: row.id,
        checkoutId,
        expectedKobo: amountKobo,
        paidKobo: checkout.amountKobo,
        currency: checkout.currency,
      })
      return { ok: false, code: 'checkout_mismatch' }
    }
    const confirmed = await one(ctx.db, 'select kitty.confirm_contribution($1, $2, $3) as row', [
      row.id,
      checkoutId,
      checkout.paymentId,
    ])
    // A settle racing this one may have confirmed it first; the SQL credits it once either way.
    ctx.log.info('kitty contribution confirmed', { contributionId: row.id, poolId: row.pool_id, amountKobo })
    return { ok: true, contribution: toContribution(confirmed) }
  }

  if ((checkout.status === 'expired' || checkout.status === 'cancelled') && row.status === 'pending') {
    row = await one(ctx.db, 'select kitty.expire_contribution($1) as row', [row.id])
    ctx.log.info('kitty contribution expired unpaid', { contributionId: row.id })
  }
  return { ok: true, contribution: toContribution(row) }
}

export async function settleContribution(
  ctx: Ctx,
  input: { contributionId?: string; checkoutId?: string },
): Promise<Result<{ contribution: Contribution }, SettleContributionCode>> {
  const id = input.contributionId
  if (id !== undefined && !UUID.test(id)) return { ok: false, code: 'not_found' }
  if (id === undefined && !input.checkoutId) return { ok: false, code: 'not_found' }
  const [found] = await ctx.db.query<{ row: Row | null }>('select kitty.find_contribution($1, $2) as row', [
    id ?? null,
    input.checkoutId ?? null,
  ])
  if (!found?.row) return { ok: false, code: 'not_found' }
  if (input.checkoutId && found.row.checkout_id && found.row.checkout_id !== input.checkoutId) {
    ctx.log.error('kitty checkout doesn’t match its contribution', { contributionId: found.row.id })
    return { ok: false, code: 'checkout_mismatch' }
  }
  return settleRow(ctx, found.row, input.checkoutId ?? null)
}

/**
 * Settles waiting contributions that are worth asking about (their time ran
 * out, or their checkout is old enough that a webhook may have been lost).
 * One failing doesn't stop the rest.
 */
export async function settleDue(
  ctx: Ctx,
  options: { pool?: string; member?: string; limit?: number } = {},
): Promise<ContributionSweep> {
  const sweep: ContributionSweep = { checked: 0, confirmed: 0, expired: 0, waiting: 0, failed: 0 }
  const rows = await ctx.db.query<{ row: Row }>('select kitty.due_contributions($1, $2, $3) as row', [
    options.pool ?? null,
    options.member ?? null,
    options.limit ?? 25,
  ])
  for (const { row } of rows) {
    sweep.checked++
    try {
      const settled = await settleRow(ctx, row, null)
      if (!settled.ok) sweep.failed++
      else if (settled.contribution.status === 'confirmed') sweep.confirmed++
      else if (settled.contribution.status === 'expired') sweep.expired++
      else sweep.waiting++
    } catch (error) {
      sweep.failed++
      ctx.log.error('kitty couldn’t settle a contribution', { contributionId: row.id, error })
    }
  }
  return sweep
}

/** A member's own contributions to a pool, newest first. */
export async function memberContributions(db: Db, pool: string, member: string): Promise<Contribution[]> {
  const [result] = await db.query<{ rows: Row[] }>('select kitty.member_contributions($1, $2) as rows', [pool, member])
  return (result?.rows ?? []).map(toContribution)
}

/**
 * Handles a webhook delivery. `handled: false` means it isn't kitty's: the
 * app routes it on. `retryLater` means the provider said "paid" but the
 * checkout (or payout) doesn't show it yet: answer with an error status so
 * it's sent again.
 */
export async function handleWebhook(
  ctx: Ctx,
  input: { rawBody: string; headers: Headers },
): Promise<Result<{ handled: boolean; retryLater: boolean; event?: PaymentEvent }, WebhookCode>> {
  const parsed = ctx.payments.parseWebhook(input.rawBody, input.headers)
  if (!parsed.ok) {
    ctx.log.warn('kitty webhook refused', { code: parsed.code })
    return parsed
  }
  const { event } = parsed
  const ignore = { ok: true as const, handled: false, retryLater: false, event }
  if (event.kind === 'other') return ignore
  if (event.kind === 'payout_paid' || event.kind === 'payout_failed') {
    const payout = await handlePayoutEvent(ctx, event)
    return payout ? { ok: true, ...payout, event } : ignore
  }
  if (event.kind === 'refund_paid' || event.kind === 'refund_failed') {
    const refund = await handleRefundEvent(ctx, event)
    return refund ? { ok: true, ...refund, event } : ignore
  }

  // By its reference, or (some events carry none) by its checkout.
  const byReference = event.reference ? REFERENCE.exec(event.reference)?.[1] : undefined
  if (event.reference && !byReference) return ignore
  if (!byReference && !event.checkoutId) return ignore
  const [found] = await ctx.db.query<{ row: Row | null }>('select kitty.find_contribution($1, $2) as row', [
    byReference ?? null,
    event.checkoutId,
  ])
  if (!found?.row) {
    if (byReference)
      ctx.log.warn('kitty webhook names a contribution this database doesn’t have', { eventId: event.id })
    return ignore
  }
  if (event.checkoutId && found.row.checkout_id && found.row.checkout_id !== event.checkoutId) {
    ctx.log.error('kitty webhook checkout doesn’t match its contribution', {
      contributionId: found.row.id,
      eventId: event.id,
    })
    return { ok: true, handled: true, retryLater: false, event }
  }

  const settled = await settleRow(ctx, found.row, event.checkoutId)
  const stillWaiting = settled.ok && settled.contribution.status === 'pending'
  return { ok: true, handled: true, retryLater: event.kind === 'checkout_paid' && stillWaiting, event }
}
