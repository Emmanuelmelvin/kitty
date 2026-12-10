import type { Db } from './db.js'
import type { Logger } from './logger.js'
import { MAX_AMOUNT_KOBO, toKobo } from './money.js'
import type { Payments } from './payments.js'
import { payRequest } from './payouts.js'
import { refusable, type Result } from './results.js'

/**
 * Where a passed request's money goes: the holder's own bank, or another
 * connected account in the app (never the holder's own). Paying an account
 * goes through the app's Bachs balance on the way, as Bachs requires.
 */
export type Destination = { kind: 'holder_bank' } | { kind: 'account'; accountId: string }

/**
 * `waiting_account` is only for a leave: paying a leaver back waits for their
 * own account, for what couldn't be refunded.
 */
export type RequestStatus = 'voting' | 'passed' | 'failed' | 'paying' | 'paid' | 'payout_failed' | 'waiting_account'

/**
 * A spend, or paying back a member who left (`leave`: `requestedBy` is the
 * leaver, the amount their stake, the destination `{ kind: 'leaver' }`).
 */
export type RequestKind = 'spend' | 'leave'

/** A spending request as one member sees it: counts, never who voted which way. */
export type SpendRequest = {
  id: string
  poolId: string
  kind: RequestKind
  requestedBy: string
  amountKobo: number
  /** The provider's payout (or transfer) fee, set aside with the amount. */
  feeKobo: number
  purpose: string
  destination: Destination | { kind: 'leaver' }
  status: RequestStatus
  /** How many could vote: the active members when it opened. */
  voters: number
  /** How many yeses it needs to pass. */
  need: number
  /** Live while voting; frozen once decided. */
  yes: number
  no: number
  /** When silence starts to count. */
  closesAt: string
  settledAt: string | null
  /** When the money reached its destination. */
  paidAt: string | null
  /** Why the last attempt at paying failed (the provider's words), while it's retried or once it gave up. */
  failureReason: string | null
  createdAt: string
  /** The viewer's own vote, or null when they haven't voted. */
  viewerVote: boolean | null
  viewerCanVote: boolean
}

export type RequestSpendCode =
  | 'not_found'
  | 'not_member'
  | 'amount_bad'
  | 'purpose_bad'
  | 'destination_bad'
  | 'destination_not_ready'
  | 'request_open'
  | 'insufficient_balance'

export type VoteCode = 'not_found' | 'not_voter' | 'closed'

/** What one sweep of `settle()` did with voting requests whose time was up. */
export type RequestSweep = { checked: number; passed: number; failed: number; failedToSettle: number }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Ctx = { db: Db; payments: Payments; log: Logger }

type Row = {
  id: string
  pool_id: string
  kind: RequestKind
  requested_by: string
  amount_kobo: unknown
  fee_kobo: unknown
  purpose: string
  destination: Destination | { kind: 'leaver' }
  status: RequestStatus
  voters: number
  need: number
  yes: unknown
  no: unknown
  closes_at: string
  settled_at: string | null
  paid_at: string | null
  failure_reason: string | null
  created_at: string
  viewer_vote: boolean | null
  viewer_can_vote: boolean
}

function toCount(value: unknown): number {
  const count = Number(value)
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError(`Expected a vote count, got ${String(value)}`)
  return count
}

function toRequest(row: Row): SpendRequest {
  return {
    id: row.id,
    poolId: row.pool_id,
    kind: row.kind,
    requestedBy: row.requested_by,
    amountKobo: toKobo(row.amount_kobo),
    feeKobo: toKobo(row.fee_kobo),
    purpose: row.purpose,
    destination: row.destination,
    status: row.status,
    voters: row.voters,
    need: row.need,
    yes: toCount(row.yes),
    no: toCount(row.no),
    closesAt: row.closes_at,
    settledAt: row.settled_at,
    paidAt: row.paid_at,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    viewerVote: row.viewer_vote,
    viewerCanVote: row.viewer_can_vote,
  }
}

export async function requestSpend(
  ctx: Ctx,
  input: { pool: string; by: string; amountKobo: number; purpose: string; to: Destination },
): Promise<Result<{ request: SpendRequest }, RequestSpendCode>> {
  if (!UUID.test(input.pool)) return { ok: false, code: 'not_found' }
  if (!Number.isSafeInteger(input.amountKobo) || input.amountKobo <= 0 || input.amountKobo > MAX_AMOUNT_KOBO)
    return { ok: false, code: 'amount_bad' }
  const to = destination(input.to)
  if (!to) return { ok: false, code: 'destination_bad' }
  // Checked before the vote, so a destination that can't be paid fails now, not once it passes.
  if (to.kind === 'account' && !(await ctx.payments.canReceiveTransfers(to.accountId)))
    return { ok: false, code: 'destination_not_ready' }
  const opened = await refusable(
    [
      'not_found',
      'not_member',
      'amount_bad',
      'purpose_bad',
      'destination_bad',
      'request_open',
      'insufficient_balance',
    ] as const,
    () =>
      ctx.db.query<{ request: Row }>('select kitty.request_spend($1, $2, $3, $4, $5, $6) as request', [
        input.pool,
        input.by,
        input.amountKobo,
        input.purpose,
        to,
        to.kind === 'account' ? ctx.payments.transferFeeKobo : ctx.payments.payoutFeeKobo,
      ]),
  )
  if (!opened.ok) return opened
  const row = opened.value[0]?.request
  if (!row) throw new Error('kitty.request_spend returned nothing')
  ctx.log.info('kitty spend requested', { requestId: row.id, poolId: input.pool, amountKobo: input.amountKobo })
  if (row.status !== 'voting') ctx.log.info(`kitty spend request ${row.status}`, { requestId: row.id })
  return { ok: true, request: await payIfPassed(ctx, row, input.by) }
}

/** The destination in exactly the shape kitty stores, or null when it isn't one. */
function destination(to: unknown): Destination | null {
  if (typeof to !== 'object' || to === null) return null
  const { kind, accountId } = to as { kind?: unknown; accountId?: unknown }
  if (kind === 'holder_bank') return { kind }
  if (kind === 'account' && typeof accountId === 'string' && accountId.length >= 1 && accountId.length <= 200)
    return { kind, accountId }
  return null
}

export async function vote(
  ctx: Ctx,
  input: { request: string; member: string; yes: boolean | null },
): Promise<Result<{ request: SpendRequest }, VoteCode>> {
  if (!UUID.test(input.request)) return { ok: false, code: 'not_found' }
  const voted = await refusable(['not_found', 'not_voter', 'closed'] as const, () =>
    ctx.db.query<{ request: Row }>('select kitty.vote($1, $2, $3) as request', [
      input.request,
      input.member,
      input.yes,
    ]),
  )
  if (!voted.ok) return voted
  const row = voted.value[0]?.request
  if (!row) throw new Error('kitty.vote returned nothing')
  if (row.status !== 'voting') ctx.log.info(`kitty spend request ${row.status}`, { requestId: row.id })
  return { ok: true, request: await payIfPassed(ctx, row, input.member) }
}

/**
 * A request that has just passed is paid straight away, so nobody waits for
 * the cron. Paying going wrong doesn't undo the vote: it's logged, and the
 * next `settle()` carries on. Returns the request as it stands after.
 */
async function payIfPassed(ctx: Ctx, row: Row, viewer: string): Promise<SpendRequest> {
  if (row.status !== 'passed') return toRequest(row)
  try {
    await payRequest(ctx, row.id)
  } catch (error) {
    ctx.log.error('kitty couldn’t pay a request that just passed; settle() will try again', {
      requestId: row.id,
      error,
    })
  }
  return (await findRequest(ctx.db, row.id, viewer)) ?? toRequest(row)
}

/** One request as `viewer` sees it, or null. */
export async function findRequest(db: Db, id: string, viewer: string): Promise<SpendRequest | null> {
  const [found] = await db.query<{ request: Row | null }>('select kitty.find_request($1, $2) as request', [id, viewer])
  return found?.request ? toRequest(found.request) : null
}

/** Settles a pool's voting request if its time is up. Returns its status after, or null with none voting. */
export async function settlePoolRequests(db: Db, pool: string): Promise<RequestStatus | null> {
  const [row] = await db.query<{ status: RequestStatus | null }>('select kitty.settle_pool_requests($1) as status', [
    pool,
  ])
  return row?.status ?? null
}

/** Settles voting requests whose time is up, across every pool. One failing doesn't stop the rest. */
export async function settleDueRequests(ctx: Ctx, limit = 25): Promise<RequestSweep> {
  const sweep: RequestSweep = { checked: 0, passed: 0, failed: 0, failedToSettle: 0 }
  const pools = await ctx.db.query<{ pool: string }>('select kitty.due_request_pools($1) as pool', [limit])
  for (const { pool } of pools) {
    sweep.checked++
    try {
      const status = await settlePoolRequests(ctx.db, pool)
      if (status === 'passed') sweep.passed++
      else if (status === 'failed') sweep.failed++
      if (status === 'passed' || status === 'failed') ctx.log.info(`kitty spend request ${status}`, { poolId: pool })
    } catch (error) {
      sweep.failedToSettle++
      ctx.log.error('kitty couldn’t settle a spend request', { poolId: pool, error })
    }
  }
  return sweep
}

/** A pool's requests still under way first, then its ten most recent others, as `viewer` sees them. */
export async function poolRequests(db: Db, pool: string, viewer: string): Promise<SpendRequest[]> {
  const [result] = await db.query<{ rows: Row[] }>('select kitty.pool_requests($1, $2) as rows', [pool, viewer])
  return (result?.rows ?? []).map(toRequest)
}
