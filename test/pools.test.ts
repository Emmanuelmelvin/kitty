import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createKitty, DEFAULT_RULES, type CreatePoolCode, type Kitty } from '../src/engine.js'
import { createMigratedDb, type TestDb } from './helpers/db.js'
import { contribute } from './helpers/flows.js'
import { fakePayments } from './helpers/payments.js'

const SQUAD = ['ada', 'bayo', 'chi', 'dayo', 'ebi']
const FIFTY = Array.from({ length: 50 }, (_, i) => (i === 0 ? 'ada' : `m${i}`))

type CreatePoolInput = Parameters<Kitty['createPool']>[0]

// One database for the file, since booting Postgres is the slow part. Each
// test makes its own pools under its own refs, so tests can't see each other.
let test: TestDb
let payments: ReturnType<typeof fakePayments>
let kitty: Kitty
let refs = 0

beforeAll(async () => {
  test = await createMigratedDb()
})

afterAll(async () => {
  await test.close()
})

beforeEach(() => {
  payments = fakePayments({ notReady: ['acct_not_ready'] })
  kitty = createKitty({ db: test.db, payments })
})

function poolInput(overrides: Partial<CreatePoolInput> = {}): CreatePoolInput {
  return {
    ref: `squad:${++refs}`,
    holder: { memberRef: 'ada', accountId: 'acct_ada' },
    members: SQUAD,
    ...overrides,
  }
}

async function newPool(overrides: Partial<CreatePoolInput> = {}) {
  const created = await kitty.createPool(poolInput(overrides))
  if (!created.ok) throw new Error(`createPool refused: ${created.code}`)
  return created.pool
}

/** A member pays into a pool, all the way to confirmed. */
const credit = (pool: string, member: string, amountKobo: number) =>
  contribute(kitty, payments, pool, member, amountKobo)

describe('createPool', () => {
  it('creates a pool with the default rules', async () => {
    const input = poolInput()
    const created = await kitty.createPool(input)
    if (!created.ok) throw new Error(created.code)
    expect(created.pool).toMatchObject({
      ref: input.ref,
      holderRef: 'ada',
      currency: 'NGN',
      status: 'open',
      feeBps: 0,
      rules: DEFAULT_RULES,
    })
    expect(created.pool.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(payments.readyChecks).toEqual(['acct_ada'])
  })

  it('keeps the rules and fee it was given', async () => {
    kitty = createKitty({ db: test.db, payments, feeBps: 150 })
    const pool = await newPool({
      rules: { quorum: 0.6, silenceCountsAs: 'no', minContributionKobo: 50_000, onLeave: 'vote' },
    })
    expect(pool.feeBps).toBe(150)
    expect(pool.rules).toEqual({
      quorum: 0.6,
      silenceHours: 24,
      silenceCountsAs: 'no',
      minContributionKobo: 50_000,
      onLeave: 'vote',
    })
  })

  it('refuses a holder whose account isn’t ready, before touching the database', async () => {
    const input = poolInput({ holder: { memberRef: 'ada', accountId: 'acct_not_ready' } })
    expect(await kitty.createPool(input)).toEqual({ ok: false, code: 'holder_not_ready' })
    const [count] = await test.db.query<{ n: number }>('select count(*)::int as n from kitty.pools where ref = $1', [
      input.ref,
    ])
    expect(count?.n).toBe(0)
  })

  it('refuses a ref that’s taken', async () => {
    const pool = await newPool()
    expect(await kitty.createPool(poolInput({ ref: pool.ref }))).toEqual({ ok: false, code: 'ref_taken' })
  })

  const refusals: [CreatePoolCode, Partial<CreatePoolInput>][] = [
    ['ref_bad', { ref: '' }],
    ['ref_bad', { ref: 'x'.repeat(201) }],
    ['members_bad', { members: ['ada'] }],
    ['members_bad', { members: [...FIFTY, 'm50'] }],
    ['member_ref_bad', { members: ['ada', ''] }],
    ['members_duplicate', { members: ['ada', 'bayo', 'bayo'] }],
    ['holder_not_member', { members: ['bayo', 'chi'] }],
    ['holder_account_bad', { holder: { memberRef: 'ada', accountId: 'x'.repeat(201) } }],
    ['rules_bad', { rules: { quorum: 0.4 } }],
    ['rules_bad', { rules: { quorum: 1.1 } }],
    ['rules_bad', { rules: { silenceHours: 0 } }],
    ['rules_bad', { rules: { silenceHours: 169 } }],
    ['rules_bad', { rules: { minContributionKobo: 99 } }],
    ['rules_bad', { rules: { silenceCountsAs: 'maybe' as 'yes' } }],
    ['rules_bad', { rules: { onLeave: 'run' as 'keep' } }],
  ]
  it.each(refusals)('refuses with %s', async (code, overrides) => {
    expect(await kitty.createPool(poolInput(overrides))).toEqual({ ok: false, code })
  })

  it('takes 2 and 50 members', async () => {
    await newPool({ members: ['ada', 'bayo'] })
    await newPool({ members: FIFTY })
  })

  it('refuses an app fee outside 0 to 10%', () => {
    expect(() => createKitty({ db: test.db, payments, feeBps: 1001 })).toThrow(RangeError)
    expect(() => createKitty({ db: test.db, payments, feeBps: 1.5 })).toThrow(RangeError)
  })
})

describe('getPool', () => {
  it('shows a member the pool, its members in join order, and an empty balance', async () => {
    const pool = await newPool()
    const view = await kitty.getPool({ pool: pool.id, viewer: 'chi' })
    if (!view.ok) throw new Error(view.code)
    expect(view.pool).toEqual(pool)
    expect(view.balanceKobo).toBe(0)
    expect(view.members.map((member) => member.memberRef)).toEqual(SQUAD)
    expect(view.members.map((member) => member.stakeKobo)).toEqual([0, 0, 0, 0, 0])
    expect(view.members.filter((member) => member.isHolder).map((member) => member.memberRef)).toEqual(['ada'])
    expect(view.viewer).toMatchObject({ memberRef: 'chi', isHolder: false })
  })

  it('works the balance and stakes out from the ledger', async () => {
    const pool = await newPool()
    await credit(pool.id, 'bayo', 1_000_000)
    await credit(pool.id, 'bayo', 250_000)
    await credit(pool.id, 'ebi', 500_000)
    const view = await kitty.getPool({ pool: pool.id, viewer: 'bayo' })
    if (!view.ok) throw new Error(view.code)
    expect(view.balanceKobo).toBe(1_750_000)
    expect(view.viewer.stakeKobo).toBe(1_250_000)
    expect(Object.fromEntries(view.members.map((member) => [member.memberRef, member.stakeKobo]))).toEqual({
      ada: 0,
      bayo: 1_250_000,
      chi: 0,
      dayo: 0,
      ebi: 500_000,
    })
  })

  it('keeps out anyone who isn’t a member', async () => {
    const pool = await newPool()
    expect(await kitty.getPool({ pool: pool.id, viewer: 'stranger' })).toEqual({ ok: false, code: 'not_member' })
  })

  it('says not_found for a missing or malformed pool id', async () => {
    expect(await kitty.getPool({ pool: '00000000-0000-0000-0000-000000000000', viewer: 'ada' })).toEqual({
      ok: false,
      code: 'not_found',
    })
    expect(await kitty.getPool({ pool: 'not-a-uuid', viewer: 'ada' })).toEqual({ ok: false, code: 'not_found' })
  })
})

describe('addMember', () => {
  it('lets any member add someone, who joins last with a stake of 0', async () => {
    const pool = await newPool()
    expect(await kitty.addMember({ pool: pool.id, by: 'dayo', memberRef: 'fola' })).toEqual({ ok: true })
    const view = await kitty.getPool({ pool: pool.id, viewer: 'fola' })
    if (!view.ok) throw new Error(view.code)
    expect(view.members.map((member) => member.memberRef)).toEqual([...SQUAD, 'fola'])
    expect(view.viewer.stakeKobo).toBe(0)
  })

  it.each([
    ['not_member', { by: 'stranger', memberRef: 'fola' }],
    ['already_member', { by: 'ada', memberRef: 'bayo' }],
    ['member_ref_bad', { by: 'ada', memberRef: '' }],
  ] as const)('refuses with %s', async (code, input) => {
    const pool = await newPool()
    expect(await kitty.addMember({ pool: pool.id, ...input })).toEqual({ ok: false, code })
  })

  it('refuses a missing pool', async () => {
    expect(
      await kitty.addMember({ pool: '00000000-0000-0000-0000-000000000000', by: 'ada', memberRef: 'fola' }),
    ).toEqual({ ok: false, code: 'not_found' })
  })

  it('stops at 50 members', async () => {
    const pool = await newPool({ members: FIFTY })
    expect(await kitty.addMember({ pool: pool.id, by: 'ada', memberRef: 'one-too-many' })).toEqual({
      ok: false,
      code: 'pool_full',
    })
  })
})

describe('refusals', () => {
  it('throws, rather than returning, a refusal code the function doesn’t list', async () => {
    // Its own database: this test breaks kitty.pool_view on purpose.
    const own = await createMigratedDb()
    try {
      const ownKitty = createKitty({ db: own.db, payments })
      const created = await ownKitty.createPool(poolInput())
      if (!created.ok) throw new Error(created.code)
      // pool_view never refuses with ref_taken, so it must not come back as a result.
      await own.db.query(
        `create or replace function kitty.pool_view(p_pool uuid, p_viewer text) returns jsonb language plpgsql as $$
         begin perform kitty.refuse('ref_taken'); return null; end $$;`,
      )
      await expect(ownKitty.getPool({ pool: created.pool.id, viewer: 'ada' })).rejects.toMatchObject({
        message: 'ref_taken',
      })
    } finally {
      await own.close()
    }
  })
})
