import type { Db } from './db.js'
import type { Logger } from './logger.js'
import { toKobo } from './money.js'
import { PaymentRefused, type PaymentEvent, type Payments, type PayoutStatus } from './payments.js'
import { payRequest } from './payouts.js'
import { findRequest, type SpendRequest } from './requests.js'
import { refusable, type Result } from './results.js'

/** What a pool does with a leaver's stake. Fixed when the pool is created. */
export type OnLeave = 'refund' | 'keep' | 'vote'

export type LeaveCode =
  | 'not_found'
  | 'not_member'
  | 'holder_cannot_leave'
  | 'request_open'
  | 'contribution_pending'
  | 'account_bad'
  | 'account_not_ready'

export type SetLeaverAccountCode = 'not_found' | 'not_leaving' | 'account_bad' | 'account_not_ready'

export type GetLeaveCode = 'not_found' | 'not_leaving'

/** A leaver's view of being paid back. */
export type Leave = {
  /** The leave request: `voting` (pool rule `vote`), `paying`, `waiting_account`, `paid`, or `failed` (voted down). */
  request: SpendRequest
  /** What's still owed to them. */
  owedKobo: number
  /** Whether kitty has their own account, for what can't be refunded. */
  hasAccount: boolean
}

type Ctx = { db: Db; payments: Payments; log: Logger }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REFUND_REFERENCE = /^kitty_refund_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/** The idempotency key (and, for a refund, the provider's reference) for one step of a part. */
export const leaveKey = (partId: string, step: 'out' | 'in' | 'back', attempt: number) =>
  `kitty_leave_${partId}_${step}_${attempt}`
export const refundKey = (partId: string) => `kitty_refund_${partId}`

/** Checks a leaver's own account: shaped right, and able to receive transfers. */
async function checkAccount(
  ctx: Ctx,
  accountId: string | undefined,
): Promise<'account_bad' | 'account_not_ready' | null> {
  if (accountId === undefined) return null
  if (typeof accountId !== 'string' || accountId.length < 1 || accountId.length > 200) return 'account_bad'
  return (await ctx.payments.canReceiveTransfers(accountId)) ? null : 'account_not_ready'
}

/** Pays a leave request now if it's ready, so nobody waits for the cron; going wrong is logged, never thrown. */
async function payNow(ctx: Ctx, requestId: string, member: string): Promise<SpendRequest> {
  try {
    await payRequest(ctx, requestId)
  } catch (error) {
    ctx.log.error('kitty couldn’t start paying a leaver back; settle() will try again', { requestId, error })
  }
  const request = await findRequest(ctx.db, requestId, member)
  if (!request) throw new Error(`kitty: leave request ${requestId} vanished`)
  return request
}

export async function leave(
  ctx: Ctx,
  input: { pool: string; member: string; accountId?: string },
): Promise<Result<{ request: SpendRequest | null }, LeaveCode>> {
  if (!UUID.test(input.pool)) return { ok: false, code: 'not_found' }
  const accountProblem = await checkAccount(ctx, input.accountId)
  if (accountProblem) return { ok: false, code: accountProblem }
  const left = await refusable(
    ['not_found', 'not_member', 'holder_cannot_leave', 'request_open', 'contribution_pending', 'account_bad'] as const,
    () =>
      ctx.db.query<{ request: { id: string; status: string } | null }>('select kitty.leave($1, $2, $3) as request', [
        input.pool,
        input.member,
        input.accountId ?? null,
      ]),
  )
  if (!left.ok) return left
  const row = left.value[0]?.request ?? null
  ctx.log.info('kitty member left', { poolId: input.pool, memberRef: input.member, requestId: row?.id })
  if (!row) return { ok: true, request: null }
  if (row.status !== 'passed') {
    const request = await findRequest(ctx.db, row.id, input.member)
    if (!request) throw new Error(`kitty: leave request ${row.id} vanished`)
    return { ok: true, request }
  }
  return { ok: true, request: await payNow(ctx, row.id, input.member) }
}

export async function setLeaverAccount(
  ctx: Ctx,
  input: { pool: string; member: string; accountId: string },
): Promise<Result<{ request: SpendRequest }, SetLeaverAccountCode>> {
  if (!UUID.test(input.pool)) return { ok: false, code: 'not_found' }
  const accountProblem = await checkAccount(ctx, input.accountId ?? '')
  if (accountProblem) return { ok: false, code: accountProblem }
  const set = await refusable(['not_found', 'not_leaving', 'account_bad'] as const, () =>
    ctx.db.query<{ request: { id: string; status: string } }>(
      'select kitty.set_leaver_account($1, $2, $3) as request',
      [input.pool, input.member, input.accountId],
    ),
  )
  if (!set.ok) return set
  const row = set.value[0]?.request
  if (!row) throw new Error('kitty.set_leaver_account returned nothing')
  ctx.log.info('kitty leaver gave an account', { poolId: input.pool, memberRef: input.member, requestId: row.id })
  if (row.status !== 'passed') {
    const request = await findRequest(ctx.db, row.id, input.member)
    if (!request) throw new Error(`kitty: leave request ${row.id} vanished`)
    return { ok: true, request }
  }
  return { ok: true, request: await payNow(ctx, row.id, input.member) }
}

export async function getLeave(
  ctx: Ctx,
  input: { pool: string; member: string },
): Promise<Result<Leave, GetLeaveCode>> {
  if (!UUID.test(input.pool)) return { ok: false, code: 'not_found' }
  const [found] = await ctx.db.query<{ leave: { id: string; owed_kobo: unknown; has_account: boolean } | null }>(
    'select kitty.find_leave($1, $2) as leave',
    [input.pool, input.member],
  )
  const raw = found?.leave
  if (!raw) return { ok: false, code: 'not_leaving' }
  const request = await findRequest(ctx.db, raw.id, input.member)
  if (!request) return { ok: false, code: 'not_leaving' }
  return { ok: true, request, owedKobo: toKobo(raw.owed_kobo), hasAccount: raw.has_account }
}

/** A leave request as kitty.leave_state gives it. */
export type LeaveState = {
  id: string
  pool_id: string
  status: string
  holder_account_id: string
  leaver: string
  part: {
    id: string
    kind: 'refund' | 'account'
    step: 'out' | 'refund' | 'refunding' | 'in' | 'back'
    tries: number
    amount_kobo: unknown
    charge_id: string | null
    account_id: string | null
    refund_id: string | null
  } | null
}

export type LeaveOutcome = 'paid' | 'pending' | 'no_funds' | 'failed' | 'waiting' | 'idle'

async function step(db: Db, sql: string, params: unknown[]): Promise<LeaveState> {
  const [result] = await db.query<{ state: LeaveState | null }>(sql, params)
  if (!result?.state) throw new Error(`kitty: ${sql} returned nothing`)
  return result.state
}

/** Calls the provider, turning a refusal into its reason. Anything else that goes wrong throws. */
async function refusedOr<T>(call: () => Promise<T>): Promise<T | { refused: string }> {
  try {
    return await call()
  } catch (error) {
    if (!(error instanceof PaymentRefused)) throw error
    return { refused: error.code }
  }
}

/**
 * Pays a claimed leave request back, a part at a time, as far as it goes now.
 * Each step is saved before the next; a step whose answer is lost is replayed
 * with the same key next run. Stops when it's paid, waiting on the provider
 * (a refund under way), waiting for funds or for the leaver's account, or
 * after a refusal that's tried again next run.
 */
export async function advanceLeave(ctx: Ctx, state: LeaveState): Promise<LeaveOutcome> {
  const ids = { requestId: state.id, poolId: state.pool_id }
  for (let guard = 0; guard < 50; guard++) {
    if (state.status === 'paying' && !state.part)
      state = await step(ctx.db, 'select kitty.leave_next($1) as state', [state.id])
    if (state.status === 'paid') {
      ctx.log.info('kitty leaver paid back', ids)
      return 'paid'
    }
    if (state.status === 'waiting_account') {
      ctx.log.info('kitty leaver waits for their own account to be paid the rest', ids)
      return 'waiting'
    }
    const part = state.part
    if (state.status !== 'paying' || !part) return 'idle'

    const amountKobo = toKobo(part.amount_kobo)
    const attempt = part.tries + 1
    const partIds = { ...ids, partId: part.id, step: part.step }
    let id: string | null = null
    let outcome: PayoutStatus | null = null
    let reason: string | null = null

    if (part.step === 'out') {
      const availableKobo = await ctx.payments.availableKobo(state.holder_account_id)
      if (availableKobo < amountKobo) {
        ctx.log.warn('kitty leave waiting: the holder’s account doesn’t hold enough yet', {
          ...partIds,
          availableKobo,
          needKobo: amountKobo,
        })
        return 'no_funds'
      }
      const sent = await refusedOr(() =>
        ctx.payments.transfer({
          key: leaveKey(part.id, 'out', attempt),
          fromAccountId: state.holder_account_id,
          toAccountId: 'platform',
          amountKobo,
          description: 'Paying back a member who left',
        }),
      )
      if ('refused' in sent) reason = sent.refused
      else id = sent.transferId
    } else if (part.step === 'refund') {
      const key = refundKey(part.id)
      const sent = await refusedOr(() =>
        ctx.payments.refund({
          key,
          reference: key,
          paymentId: part.charge_id!,
          amountKobo,
          reason: 'Left the pool',
        }),
      )
      if ('refused' in sent) {
        outcome = 'failed'
        reason = sent.refused
      } else {
        id = sent.refundId
        outcome = sent.status
        reason = sent.failureReason ?? null
      }
    } else if (part.step === 'refunding') {
      const answer = await ctx.payments.getRefund(part.refund_id!)
      outcome = answer.status
      reason = answer.failureReason ?? null
    } else {
      const sent = await refusedOr(() =>
        ctx.payments.transfer({
          key: leaveKey(part.id, part.step === 'in' ? 'in' : 'back', attempt),
          fromAccountId: 'platform',
          toAccountId: part.step === 'in' ? part.account_id! : state.holder_account_id,
          amountKobo,
          description: 'Paying back a member who left',
        }),
      )
      if ('refused' in sent) reason = sent.refused
      else id = sent.transferId
    }

    const saved = await step(ctx.db, 'select kitty.leave_step($1, $2, $3, $4, $5, $6) as state', [
      part.id,
      part.step,
      attempt,
      id,
      outcome,
      reason,
    ])
    const moved = saved.part?.id !== part.id || saved.part.step !== part.step
    if (!moved) {
      if (outcome === 'pending') return 'pending'
      if (part.step === 'back')
        ctx.log.error('kitty couldn’t send a leaver’s money back to the holder; it waits in the app’s balance', {
          ...partIds,
          failureReason: reason,
        })
      else ctx.log.warn('kitty leave step refused; trying again next run', { ...partIds, failureReason: reason })
      return 'failed'
    }
    if (reason && part.step !== 'out')
      ctx.log.warn('kitty couldn’t pay a leaver this way; the money goes back to the holder', {
        ...partIds,
        failureReason: reason,
      })
    state = saved
  }
  throw new Error(`kitty: paying back leave ${state.id} didn’t settle in 50 steps`)
}

/**
 * A refund webhook: finds the part by its `kitty_refund_…` reference and
 * asks the provider, never trusting the payload. Null when it isn't kitty's.
 */
export async function handleRefundEvent(
  ctx: Ctx,
  event: PaymentEvent,
): Promise<{ handled: boolean; retryLater: boolean } | null> {
  const partId = event.reference ? REFUND_REFERENCE.exec(event.reference)?.[1] : undefined
  if (!partId) return null
  const [found] = await ctx.db.query<{ state: LeaveState | null }>('select kitty.find_leave_part($1) as state', [
    partId,
  ])
  const state = found?.state
  if (!state) {
    ctx.log.warn('kitty webhook names a refund this database doesn’t have', { eventId: event.id })
    return null
  }
  if (state.status !== 'paying' || state.part?.id !== partId) return { handled: true, retryLater: false }
  const outcome = await advanceLeave(ctx, state)
  return { handled: true, retryLater: event.kind === 'refund_paid' && outcome === 'pending' }
}
