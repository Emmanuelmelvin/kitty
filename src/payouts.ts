import type { Db } from './db.js'
import type { Logger } from './logger.js'
import { toKobo } from './money.js'
import { PaymentRefused, type PaymentEvent, type Payments, type PayoutStatus } from './payments.js'
import { advanceLeave, type LeaveState } from './leaving.js'
import type { Destination, RequestKind, RequestStatus } from './requests.js'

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
  /** Out of attempts: `payout_failed`, for the app's admin (for a transfer, once the money is back with the holder). */
  gaveUp: number
  /** Leavers paid back as far as refunds go, waiting for their own account for the rest. */
  waitingForAccount: number
  /** Couldn't ask the provider (an outage, say); tried again next run with the same key. */
  errors: number
}

/** Where one go at paying a request left it. */
type Outcome = 'paid' | 'pending' | 'no_funds' | 'failed' | 'gave_up' | 'waiting' | 'idle'

/** The idempotency key, and the provider's reference, for one attempt at paying a request. */
export const payoutKey = (requestId: string, attempt: number) => `kitty_payout_${requestId}_${attempt}`

/**
 * The idempotency keys for paying a request into another account: `out`
 * (holder → platform) per attempt, then `in` (platform → destination) and,
 * if that keeps being refused, `back` (platform → holder), per try.
 */
export const transferKey = (requestId: string, leg: 'out' | 'in' | 'back', n: number) =>
  `kitty_transfer_${requestId}_${leg}_${n}`

const PAYOUT_REFERENCE = /^kitty_payout_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_\d+$/i

type Ctx = { db: Db; payments: Payments; log: Logger }

/** A request as kitty.payout_json gives it: what paying needs, never shown to members. */
type State = {
  id: string
  pool_id: string
  kind: RequestKind
  status: RequestStatus
  amount_kobo: unknown
  fee_kobo: unknown
  purpose: string
  destination: Destination
  attempts: number
  payout_id: string | null
  transfer_out_id: string | null
  transfer_id: string | null
  transfer_back_id: string | null
  failure_reason: string | null
  /** The transfer to make next, and which try at it: null for the holder's bank. */
  transfer_leg: 'out' | 'in' | 'back' | null
  transfer_try: number | null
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
  if (status === 'waiting_account') return 'waiting'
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

  if (state.kind === 'leave') {
    // Each part checks the holder's funds for itself: the whole stake needn't be there at once.
    if (state.status === 'passed') state = await one(ctx.db, 'select kitty.claim_payout($1) as state', [state.id])
    if (state.status !== 'paying') return outcomeOf(state.status)
    const [found] = await ctx.db.query<{ state: LeaveState }>('select kitty.find_payout($1, null) as state', [state.id])
    if (!found?.state) throw new Error(`kitty: leave request ${state.id} vanished`)
    return advanceLeave(ctx, found.state)
  }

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
  if (state.destination.kind === 'account') return advanceTransfer(ctx, state, state.destination.accountId)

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

/** Calls `transfer`, turning a refusal into its reason. Anything else that goes wrong throws. */
async function tryTransfer(
  ctx: Ctx,
  input: Parameters<Payments['transfer']>[0],
): Promise<{ transferId: string } | { refused: string }> {
  try {
    return await ctx.payments.transfer(input)
  } catch (error) {
    if (!(error instanceof PaymentRefused)) throw error
    return { refused: error.code }
  }
}

/**
 * Pays a claimed request into another account, in as many steps as go
 * through now: out of the holder's account into the platform's, then on to
 * the destination. Each transfer is saved before the next, so a crash in
 * between carries on from the same step, with the same key, next run. When
 * the destination keeps refusing, the money goes back to the holder and the
 * request ends `payout_failed`, with nothing gone from the pool. The database
 * says which transfer comes next (`transfer_leg`) and which try it is.
 */
async function advanceTransfer(ctx: Ctx, state: State, accountId: string): Promise<Outcome> {
  const amountKobo = toKobo(state.amount_kobo)
  const ids = { requestId: state.id, poolId: state.pool_id }

  while (state.status === 'paying' && state.transfer_leg && state.transfer_try !== null) {
    const leg = state.transfer_leg
    const n = state.transfer_try
    const sent = await tryTransfer(ctx, {
      key: transferKey(state.id, leg, n),
      fromAccountId: leg === 'out' ? state.holder_account_id : 'platform',
      toAccountId: leg === 'out' ? 'platform' : leg === 'in' ? accountId : state.holder_account_id,
      amountKobo,
      description: state.purpose,
    })
    const transferId = 'transferId' in sent ? sent.transferId : null
    const refused = 'refused' in sent ? sent.refused : null
    const saved =
      leg === 'out'
        ? transferId
          ? await one(ctx.db, 'select kitty.record_transfer_out($1, $2, $3) as state', [state.id, n, transferId])
          : await one(ctx.db, 'select kitty.refuse_transfer_out($1, $2, $3) as state', [state.id, n, refused])
        : await one(ctx.db, 'select kitty.record_transfer($1, $2, $3, $4, $5) as state', [
            state.id,
            leg,
            n,
            transferId,
            refused,
          ])

    // Only when two runs paid the same request at once and the provider
    // answered them differently: money moved that the request doesn't show.
    if (transferId && ![saved.transfer_out_id, saved.transfer_id, saved.transfer_back_id].includes(transferId))
      ctx.log.error('kitty made a transfer it couldn’t record: the app’s admin must look', {
        ...ids,
        leg,
        try: n,
        transferId,
        amountKobo,
      })

    if (saved.status === 'paid') {
      ctx.log.info('kitty request paid', { ...ids, amountKobo, transferId: saved.transfer_id })
      return 'paid'
    }
    if (saved.status === 'payout_failed') {
      ctx.log.error('kitty couldn’t pay the request into the destination account: the app’s admin must look', {
        ...ids,
        failureReason: saved.failure_reason,
        // Set when the money went to the platform and was sent back to the holder.
        transferBackId: saved.transfer_back_id,
      })
      return 'gave_up'
    }
    if (saved.status === 'passed') {
      ctx.log.warn('kitty transfer out of the holder’s account failed; trying again next run', {
        ...ids,
        attempt: n,
        failureReason: refused,
      })
      return 'failed'
    }
    if (saved.status !== 'paying') return outcomeOf(saved.status)

    if (transferId) {
      ctx.log.info('kitty moved a request’s money out of the holder’s account', { ...ids, transferId })
    } else if (leg === 'back') {
      ctx.log.error('kitty couldn’t send a request’s money back to the holder; it waits in the app’s balance', {
        ...ids,
        try: n,
        failureReason: refused,
      })
      return 'failed'
    } else {
      ctx.log.warn('kitty transfer into the destination account failed', { ...ids, try: n, failureReason: refused })
      // Out of tries: the money goes back at once rather than wait in the app's balance for the next run.
      if (saved.transfer_leg !== 'back') return 'failed'
    }
    state = saved
  }
  return outcomeOf(state.status)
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
  const sweep: PayoutSweep = {
    checked: 0,
    paid: 0,
    pending: 0,
    noFunds: 0,
    failed: 0,
    gaveUp: 0,
    waitingForAccount: 0,
    errors: 0,
  }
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
      else if (outcome === 'waiting') sweep.waitingForAccount++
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
