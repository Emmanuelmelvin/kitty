import {
  handleWebhook,
  memberContributions,
  settleContribution,
  settleDue,
  startContribution,
  type Contribution,
  type ContributionSweep,
  type SettleContributionCode,
  type StartContributionCode,
  type WebhookCode,
} from './contributions.js'
import type { Db } from './db.js'
import { silentLogger, type Logger } from './logger.js'
import {
  getLeave,
  leave,
  setLeaverAccount,
  type GetLeaveCode,
  type Leave,
  type LeaveCode,
  type OnLeave,
  type SetLeaverAccountCode,
} from './leaving.js'
import { toKobo } from './money.js'
import type { PaymentEvent, Payments } from './payments.js'
import { settlePayouts, type PayoutSweep } from './payouts.js'
import {
  poolRequests,
  requestSpend,
  settleDueRequests,
  settlePoolRequests,
  vote,
  type Destination,
  type RequestSpendCode,
  type RequestSweep,
  type SpendRequest,
  type VoteCode,
} from './requests.js'
import { refusable, type Result } from './results.js'

/** How a pool decides. Fixed when the pool is created. */
export type Rules = {
  /** The share of voters who must say yes, 0.5 to 1. */
  quorum: number
  /** How long a request stays open, 1 to 168 hours. */
  silenceHours: number
  /** How a voter who stays silent until the request closes is counted. */
  silenceCountsAs: 'yes' | 'no'
  /** The smallest contribution, ₦1 to ₦10,000,000, in kobo. */
  minContributionKobo: number
  /**
   * What a member who leaves gets: `refund` their stake back (card payments
   * refunded, the rest paid into their own account), `keep` nothing (their
   * stake is shared out among the rest), or `vote` (the rest decide).
   */
  onLeave: OnLeave
}

export const DEFAULT_RULES: Readonly<Rules> = Object.freeze({
  quorum: 0.8,
  silenceHours: 24,
  silenceCountsAs: 'yes',
  minContributionKobo: 10_000,
  onLeave: 'refund',
})

export type Pool = {
  id: string
  /** The app's own id for what this pool belongs to, like `squad:<uuid>`. */
  ref: string
  holderRef: string
  currency: 'NGN'
  status: 'open'
  /** The app's cut of each contribution, in basis points. */
  feeBps: number
  createdAt: string
  rules: Rules
}

export type PoolMember = {
  memberRef: string
  joinedAt: string
  /** Their part of the balance: the sum of their ledger entries. */
  stakeKobo: number
  isHolder: boolean
}

/** What one member may see of a pool. */
export type PoolView = {
  pool: Pool
  /** What the members still in hold: what a spend can draw on. */
  balanceKobo: number
  /** Leavers' stakes not yet paid back: still in the holder's account, but not the members'. */
  setAsideKobo: number
  /** Active members, in join order. */
  members: PoolMember[]
  viewer: PoolMember
  /** The viewer's own contributions, newest first. */
  contributions: Contribution[]
  /** The open request (if any) first, then the ten most recent others. */
  requests: SpendRequest[]
}

/** What one run of `settle()` did. */
export type SettleReport = { contributions: ContributionSweep; requests: RequestSweep; payouts: PayoutSweep }

export type CreatePoolCode =
  | 'ref_bad'
  | 'ref_taken'
  | 'members_bad'
  | 'member_ref_bad'
  | 'members_duplicate'
  | 'holder_not_member'
  | 'holder_account_bad'
  | 'holder_not_ready'
  | 'rules_bad'

export type AddMemberCode =
  'not_found' | 'not_member' | 'member_ref_bad' | 'already_member' | 'still_leaving' | 'pool_full'

export type GetPoolCode = 'not_found' | 'not_member'

export type KittyConfig = {
  db: Db
  payments: Payments
  /** The app's cut of each contribution, 0 to 1,000 basis points (10%). Default 0. */
  feeBps?: number
  logger?: Logger
}

export interface Kitty {
  /**
   * Creates a pool. The holder must be one of `members` (2 to 50 of them), and
   * their Bachs connected account must be ready and already set to manual
   * payouts: making that account is the app's job.
   */
  createPool(input: {
    ref: string
    holder: { memberRef: string; accountId: string }
    members: string[]
    rules?: Partial<Rules>
  }): Promise<Result<{ pool: Pool }, CreatePoolCode>>

  /**
   * Adds someone to a pool. Any active member can; the newcomer's stake starts
   * at 0. Someone who left can be added back once they're paid back
   * (`still_leaving` until then), and starts again at 0, last in join order.
   */
  addMember(input: { pool: string; by: string; memberRef: string }): Promise<Result<object, AddMemberCode>>

  /**
   * The pool as `viewer` may see it. Only its members can. Settles the
   * viewer's own waiting contributions first, so someone back from paying
   * sees their money.
   */
  getPool(input: { pool: string; viewer: string }): Promise<Result<PoolView, GetPoolCode>>

  /**
   * Starts a contribution and gives back the checkout to send the member to.
   * A member with a checkout still open gets that one back (`resumed`; its
   * amount may differ from the one asked for). `returnUrl` gets
   * `contribution=<id>` added, so the page they come back to can call
   * `settleContribution`.
   */
  startContribution(input: {
    pool: string
    member: string
    amountKobo: number
    returnUrl?: string
    email?: string
  }): Promise<Result<{ contribution: Contribution; checkoutUrl: string; resumed: boolean }, StartContributionCode>>

  /**
   * Asks the provider whether a contribution was paid, and records it. Safe
   * to call any number of times, by anyone: only the provider's answer counts.
   */
  settleContribution(input: {
    contributionId?: string
    checkoutId?: string
  }): Promise<Result<{ contribution: Contribution }, SettleContributionCode>>

  /**
   * Asks to spend from the pool. The members right now become its voters, and
   * asking counts as a yes. Refused while another request is open, or when the
   * balance can't cover the amount plus the provider's payout fee.
   */
  requestSpend(input: {
    pool: string
    by: string
    amountKobo: number
    purpose: string
    to: Destination
  }): Promise<Result<{ request: SpendRequest }, RequestSpendCode>>

  /**
   * The member leaves the pool, and what the pool's `onLeave` rule says
   * happens to their stake starts. Returns the request paying them back (or
   * being voted on), or null when nothing is owed or their stake was shared
   * out. The holder can't leave; nobody can while a spend is open or their own
   * contribution is waiting. `accountId`, their own connected account, is
   * where anything that can't be refunded goes; it can be given later with
   * `setLeaverAccount`.
   */
  leave(input: {
    pool: string
    member: string
    accountId?: string
  }): Promise<Result<{ request: SpendRequest | null }, LeaveCode>>

  /** Gives a leaver's own connected account, for the part of their stake that can't be refunded. */
  setLeaverAccount(input: {
    pool: string
    member: string
    accountId: string
  }): Promise<Result<{ request: SpendRequest }, SetLeaverAccountCode>>

  /** A leaver's own view of being paid back: their latest leave, and what's still owed. */
  getLeave(input: { pool: string; member: string }): Promise<Result<Leave, GetLeaveCode>>

  /** Votes on a request, or takes the vote back with `yes: null`. Settles it straight after. */
  vote(input: {
    request: string
    member: string
    yes: boolean | null
  }): Promise<Result<{ request: SpendRequest }, VoteCode>>

  /**
   * For the app's cron, every few minutes: settles waiting contributions whose
   * webhook may be lost, voting requests whose time is up, and passed
   * requests waiting to be paid (or being paid). `pool` limits the
   * contributions to one pool.
   */
  settle(input?: { pool?: string; limit?: number }): Promise<SettleReport>

  /**
   * Checks and handles a payment webhook. Pass the raw body, before any
   * parsing. Answer `bad_signature` and `bad_json` with 400, `retryLater`
   * with 503, and anything else with 200. `handled: false` means it isn't
   * kitty's, for the app's own routing.
   */
  handleWebhook(input: {
    rawBody: string
    headers: Headers
  }): Promise<Result<{ handled: boolean; retryLater: boolean; event?: PaymentEvent }, WebhookCode>>
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * kitty's engine. Server only: the app signs people in, and every function
 * trusts the `member_ref` it's given as the person acting.
 */
export function createKitty(config: KittyConfig): Kitty {
  const { db, payments } = config
  const log = config.logger ?? silentLogger
  const ctx = { db, payments, log }
  const feeBps = config.feeBps ?? 0
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 1000)
    throw new RangeError(`feeBps must be a whole number from 0 to 1000, got ${feeBps}`)

  async function readView(pool: string, viewer: string) {
    const rows = await db.query<{ view: RawPoolView }>('select kitty.pool_view($1, $2) as view', [pool, viewer])
    const raw = rows[0]?.view
    if (!raw) throw new Error('kitty.pool_view returned nothing')
    return parseView(raw, viewer)
  }

  return {
    async createPool(input) {
      const rules = { ...DEFAULT_RULES, ...input.rules }

      // Ask the provider first: a pool whose holder can't be paid into is no use.
      if (!(await payments.accountReady(input.holder.accountId))) return { ok: false, code: 'holder_not_ready' }

      const created = await refusable(
        [
          'ref_bad',
          'ref_taken',
          'members_bad',
          'member_ref_bad',
          'members_duplicate',
          'holder_not_member',
          'holder_account_bad',
          'rules_bad',
        ] as const,
        () =>
          db.query<{ id: string }>('select kitty.create_pool($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) as id', [
            input.ref,
            input.holder.memberRef,
            input.holder.accountId,
            input.members,
            rules.quorum,
            rules.silenceHours,
            rules.silenceCountsAs,
            rules.minContributionKobo,
            feeBps,
            rules.onLeave,
          ]),
      )
      if (!created.ok) return created
      const id = created.value[0]?.id
      if (!id) throw new Error('kitty.create_pool returned no id')

      log.info('kitty pool created', { poolId: id, members: input.members.length })
      const { pool } = await readView(id, input.holder.memberRef)
      return { ok: true, pool }
    },

    async addMember(input) {
      if (!UUID.test(input.pool)) return { ok: false, code: 'not_found' }
      const added = await refusable(
        ['not_found', 'not_member', 'member_ref_bad', 'already_member', 'still_leaving', 'pool_full'] as const,
        () => db.query('select kitty.add_member($1, $2, $3)', [input.pool, input.by, input.memberRef]),
      )
      if (!added.ok) return added
      log.info('kitty member added', { poolId: input.pool })
      return { ok: true }
    },

    async getPool(input) {
      if (!UUID.test(input.pool)) return { ok: false, code: 'not_found' }
      try {
        await settleDue(ctx, { pool: input.pool, member: input.viewer, limit: 3 })
      } catch (error) {
        // The provider being down shouldn't stop anyone reading their pool.
        log.warn('kitty couldn’t settle before reading a pool', { poolId: input.pool, error })
      }
      // A request whose time is up is decided before anyone looks at it.
      await settlePoolRequests(db, input.pool)
      try {
        await settlePayouts(ctx, { pool: input.pool, limit: 1 })
      } catch (error) {
        log.warn('kitty couldn’t settle a payout before reading a pool', { poolId: input.pool, error })
      }
      const read = await refusable(['not_found', 'not_member'] as const, () => readView(input.pool, input.viewer))
      if (!read.ok) return read
      const contributions = await memberContributions(db, input.pool, input.viewer)
      const requests = await poolRequests(db, input.pool, input.viewer)
      return { ok: true, ...read.value, contributions, requests }
    },

    requestSpend: (input) => requestSpend(ctx, input),

    vote: (input) => vote(ctx, input),

    leave: (input) => leave(ctx, input),

    setLeaverAccount: (input) => setLeaverAccount(ctx, input),

    getLeave: (input) => getLeave(ctx, input),

    startContribution: (input) => startContribution(ctx, input),

    settleContribution: (input) => settleContribution(ctx, input),

    async settle(input = {}) {
      const contributions = await settleDue(ctx, input)
      const requests = await settleDueRequests(ctx, input.limit)
      // After the votes, so a request that just passed is paid in the same run.
      const payouts = await settlePayouts(ctx, { limit: input.limit ?? 25 })
      return { contributions, requests, payouts }
    },

    handleWebhook: (input) => handleWebhook(ctx, input),
  }
}

/** kitty.pool_view's jsonb, before it's checked. */
type RawPoolView = {
  id: string
  ref: string
  holder_ref: string
  currency: 'NGN'
  status: 'open'
  fee_bps: number
  created_at: string
  rules: {
    quorum: unknown
    silence_hours: number
    silence_counts_as: 'yes' | 'no'
    min_contribution_kobo: unknown
    on_leave: OnLeave
  }
  balance_kobo: unknown
  set_aside_kobo: unknown
  members: { member_ref: string; joined_at: string; stake_kobo: unknown }[]
}

function parseView(raw: RawPoolView, viewerRef: string): Omit<PoolView, 'contributions' | 'requests'> {
  const members = raw.members.map((member): PoolMember => ({
    memberRef: member.member_ref,
    joinedAt: member.joined_at,
    stakeKobo: toKobo(member.stake_kobo),
    isHolder: member.member_ref === raw.holder_ref,
  }))
  const viewer = members.find((member) => member.memberRef === viewerRef)
  if (!viewer) throw new Error('kitty.pool_view let in someone who isn’t a member')
  return {
    pool: {
      id: raw.id,
      ref: raw.ref,
      holderRef: raw.holder_ref,
      currency: raw.currency,
      status: raw.status,
      feeBps: raw.fee_bps,
      createdAt: raw.created_at,
      rules: {
        quorum: Number(raw.rules.quorum),
        silenceHours: raw.rules.silence_hours,
        silenceCountsAs: raw.rules.silence_counts_as,
        minContributionKobo: toKobo(raw.rules.min_contribution_kobo),
        onLeave: raw.rules.on_leave,
      },
    },
    balanceKobo: toKobo(raw.balance_kobo),
    setAsideKobo: toKobo(raw.set_aside_kobo),
    members,
    viewer,
  }
}
