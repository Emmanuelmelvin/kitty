import type { Db } from './db.js'
import type { Logger } from './logger.js'
import { toKobo } from './money.js'
import { PaymentRefused, type PaymentEvent, type Payments, type PayoutStatus } from './payments.js'
import type { RequestStatus } from './requests.js'

/** What one sweep of `settle()` did with passed requests waiting to be paid. */
export type PayoutSweep = {
  checked: number
  /** Paid out, and written into the ledger. */
  paid: number
  /** Sent, and the provider hasn't finished it yet. */
  pending: number
  /** Not tried: the holder's account doesn't hold enough yet. */
  noFunds: number
  /** An attempt failed; it's tried again next run, up to 3 times. */
  failed: number
  /** Out of attempts: `payout_failed`, for the app's admin. */
  gaveUp: number
  /** Couldn't ask the provider (an outage, say); tried again next run with the same key. */
  errors: number
}

/** Where one go at paying a request left it. */
type Outcome = 'paid' | 'pending' | 'no_funds' | 'failed' | 'gave_up' | 'idle'

/** The idempotency key, and the provider's reference, for one attempt at paying a request. */
export const payoutKey = (requestId: string, attempt: number) => `kitty_payout_${requestId}_${attempt}`

const PAYOUT_REFERENCE = /^kitty_payout_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_\d+$/i

type Ctx = { db: Db; payments: Payments; log: Logger }

/** A request as kitty.payout_json gives it: what paying needs, never shown to members. */
type State = {
  id: string
  pool_id: string
  status: RequestStatus
  amount_kobo: unknown
  fee_kobo: unknown
  purpose: string
  attempts: number
  payout_id: string | null
  holder_account_id: string
}

async function one(db: Db, sql: string, params: unknown[]): Promise<State> {
  const [result] = await db.query<{ state: State | null }>(sql, params)
  if (!result?.state) throw new Error(`kitty: ${sql} returned nothing`)
  return result.state
}

function outcomeOf(status: RequestStatus): Outcome {
  if (status === 'paid') return 'paid'
  if (status === 'paying') return 'pending'
  if (status === 'payout_failed') return 'gave_up'
  return 'idle'
}

/**
 * Takes one step, or a few, towards paying a request out to the holder's
 * bank. A `passed` request is only claimed once the holder's account holds
 * the amount plus the fee, so a payout that would fail for lack of funds is
 * never sent and no key is spent on it. A `paying` one is asked about (or,
 * when the last call's answer was lost, sent again with the same key).
 */
async function advance(ctx: Ctx, state: State): Promise<Outcome> {
  const amountKobo = toKobo(state.amount_kobo)
  const feeKobo = toKobo(state.fee_kobo)
  const ids = { requestId: state.id, poolId: state.pool_id }

  if (state.status === 'passed') {
    const availableKobo = await ctx.payments.availableKobo(state.holder_account_id)
    if (availableKobo < amountKobo + feeKobo) {
      ctx.log.warn('kitty payout waiting: the holder’s account doesn’t hold enough yet', {
        ...ids,
        availableKobo,
        needKobo: amountKobo + feeKobo,
      })
      return 'no_funds'
    }
    // Someone else may have claimed it first; then this carries on from where they are.
    state = await one(ctx.db, 'select kitty.claim_payout($1) as state', [state.id])
  }
  if (state.status !== 'paying') return outcomeOf(state.status)

  const attempt = state.attempts
  let payoutId = state.payout_id
  let answer: { status: PayoutStatus; failureReason?: string }
  if (payoutId) {
    answer = await ctx.payments.getPayout(state.holder_account_id, payoutId)
  } else {
    const key = payoutKey(state.id, attempt)
    try {
      const sent = await ctx.payments.payout({
        key,
        reference: key,
        accountId: state.holder_account_id,
        amountKobo,
        narration: state.purpose,
      })
      payoutId = sent.payoutId
      answer = sent
    } catch (error) {
      if (!(error instanceof PaymentRefused)) throw error
      answer = { status: 'failed', failureReason: error.code }
    }
  }

  const saved = await one(ctx.db, 'select kitty.record_payout($1, $2, $3, $4, $5) as state', [
    state.id,
    attempt,
    payoutId,
    answer.status,
    answer.failureReason ?? null,
  ])
  if (saved.status === 'paid') ctx.log.info('kitty request paid', { ...ids, amountKobo, feeKobo, payoutId })
  else if (saved.status === 'payout_failed')
    ctx.log.error('kitty payout failed for the last time: the app’s admin must look', {
      ...ids,
      attempt,
      failureReason: answer.failureReason,
    })
  else if (saved.status === 'passed') {
    ctx.log.warn('kitty payout failed; trying again next run', { ...ids, attempt, failureReason: answer.failureReason })
    return 'failed'
  }
  return outcomeOf(saved.status)
}

/** Advances one request's payment, if it's waiting to be paid. Returns its status after. */
export async function payRequest(ctx: Ctx, requestId: string): Promise<RequestStatus | null> {
  const [found] = await ctx.db.query<{ state: State | null }>('select kitty.find_payout($1, null) as state', [
    requestId,
  ])
  const state = found?.state
  if (!state) return null
  if (state.status === 'passed' || state.status === 'paying') await advance(ctx, state)
  const [after] = await ctx.db.query<{ state: State }>('select kitty.find_payout($1, null) as state', [requestId])
  return after?.state.status ?? null
}

/**
 * Advances passed and paying requests: one pool's (when a member reads it)
 * or every pool's (the cron). One failing doesn't stop the rest.
 */
export async function settlePayouts(ctx: Ctx, options: { pool?: string; limit?: number } = {}): Promise<PayoutSweep> {
  const sweep: PayoutSweep = { checked: 0, paid: 0, pending: 0, noFunds: 0, failed: 0, gaveUp: 0, errors: 0 }
  const rows = await ctx.db.query<{ state: State }>('select kitty.due_payouts($1, $2) as state', [
    options.pool ?? null,
    options.limit ?? 25,
  ])
  for (const { state } of rows) {
    sweep.checked++
    try {
      const outcome = await advance(ctx, state)
      if (outcome === 'paid') sweep.paid++
      else if (outcome === 'pending') sweep.pending++
      else if (outcome === 'no_funds') sweep.noFunds++
      else if (outcome === 'failed') sweep.failed++
      else if (outcome === 'gave_up') sweep.gaveUp++
    } catch (error) {
      sweep.errors++
      ctx.log.error('kitty couldn’t settle a payout', { requestId: state.id, poolId: state.pool_id, error })
    }
  }
  return sweep
}

/**
 * A payout webhook: finds the request by its `kitty_payout_…` reference (or
 * by payout id) and asks the provider, never trusting the payload. Only a
 * request still `paying` is touched: one the provider failed is retried by
 * the next sweep, not from here. Null when the event isn't kitty's.
 */
export async function handlePayoutEvent(
  ctx: Ctx,
  event: PaymentEvent,
): Promise<{ handled: boolean; retryLater: boolean } | null> {
  const byReference = event.reference ? PAYOUT_REFERENCE.exec(event.reference)?.[1] : undefined
  if (event.reference && !byReference) return null
  if (!byReference && !event.payoutId) return null
  const [found] = await ctx.db.query<{ state: State | null }>('select kitty.find_payout($1, $2) as state', [
    byReference ?? null,
    event.payoutId,
  ])
  const state = found?.state
  if (!state) {
    if (byReference) ctx.log.warn('kitty webhook names a request this database doesn’t have', { eventId: event.id })
    return null
  }
  if (state.status !== 'paying') return { handled: true, retryLater: false }
  if (event.payoutId && state.payout_id && state.payout_id !== event.payoutId) {
    // About an earlier attempt's payout: this one is asked about on its own.
    ctx.log.info('kitty webhook is about an earlier payout', { requestId: state.id, eventId: event.id })
    return { handled: true, retryLater: false }
  }
  const outcome = await advance(ctx, state)
  return { handled: true, retryLater: event.kind === 'payout_paid' && outcome === 'pending' }
}
