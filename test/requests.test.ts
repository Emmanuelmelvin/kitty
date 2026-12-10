import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createKitty, type Kitty, type Pool, type Rules } from '../src/engine.js'
import type { Destination, SpendRequest } from '../src/requests.js'
import { createMigratedDb, type TestDb } from './helpers/db.js'
import { contribute } from './helpers/flows.js'
import { fakePayments, type FakePayments } from './helpers/payments.js'

const SQUAD = ['ada', 'bayo', 'chi', 'dayo', 'ebi']
const FEE = 5_000

// One database for the file; each test makes its own pool.
let test: TestDb
let payments: FakePayments
let kitty: Kitty
let pool: Pool
let refs = 0

beforeAll(async () => {
  test = await createMigratedDb()
})

afterAll(async () => {
  await test.close()
})

beforeEach(async () => {
  payments = fakePayments()
  // These tests are about voting: with nothing in the holder's account at the
  // provider, a passed request stays `passed`. Paying is test/payouts.test.ts.
  payments.setAvailable('acct_ada', 0)
  kitty = createKitty({ db: test.db, payments })
  pool = await fundedPool()
})

/** A pool of five (quorum 80%, so 4 yeses pass) holding ₦10,000 unless told otherwise. */
async function fundedPool(options: { members?: string[]; rules?: Partial<Rules>; fundKobo?: number } = {}) {
  const created = await kitty.createPool({
    ref: `requests:${++refs}`,
    holder: { memberRef: 'ada', accountId: 'acct_ada' },
    members: options.members ?? SQUAD,
    ...(options.rules ? { rules: options.rules } : {}),
  })
  if (!created.ok) throw new Error(created.code)
  const fund = options.fundKobo ?? 1_000_000
  if (fund > 0) await contribute(kitty, payments, created.pool.id, 'bayo', fund)
  return created.pool
}

async function ask(by = 'bayo', amountKobo = 450_000, purpose = 'Beach house, Saturday', on = pool) {
  const asked = await kitty.requestSpend({ pool: on.id, by, amountKobo, purpose, to: { kind: 'holder_bank' } })
  if (!asked.ok) throw new Error(`requestSpend refused: ${asked.code}`)
  return asked.request
}

async function cast(request: SpendRequest, member: string, yes: boolean | null) {
  const voted = await kitty.vote({ request: request.id, member, yes })
  if (!voted.ok) throw new Error(`vote refused: ${voted.code}`)
  return voted.request
}

/** Moves a request's deadline into the past, as if its time ran out. */
async function timeUp(request: SpendRequest) {
  await test.db.query("update kitty.requests set closes_at = now() - interval '1 second' where id = $1", [request.id])
}

async function requestsSeenBy(viewer: string, on = pool) {
  const read = await kitty.getPool({ pool: on.id, viewer })
  if (!read.ok) throw new Error(read.code)
  return read.requests
}

describe('requestSpend', () => {
  it('opens a vote among today’s members, counting the asker as a yes', async () => {
    const request = await ask('bayo', 450_000, '  Beach house, Saturday  ')
    expect(request).toMatchObject({
      poolId: pool.id,
      requestedBy: 'bayo',
      amountKobo: 450_000,
      feeKobo: FEE,
      purpose: 'Beach house, Saturday',
      destination: { kind: 'holder_bank' },
      status: 'voting',
      voters: 5,
      need: 4,
      yes: 1,
      no: 0,
      settledAt: null,
      viewerVote: true,
      viewerCanVote: true,
    })
    const hours = (Date.parse(request.closesAt) - Date.parse(request.createdAt)) / 3_600_000
    expect(hours).toBeCloseTo(24, 5)
  })

  it('needs the quorum rounded up', async () => {
    const sixty = await fundedPool({ rules: { quorum: 0.6 } })
    // 60% of 5 is 3.
    expect((await ask('bayo', 10_000, 'Snacks', sixty)).need).toBe(3)
    const half = await fundedPool({ members: ['ada', 'bayo', 'chi'], rules: { quorum: 0.5 } })
    // 50% of 3 is 1.5, so 2.
    expect((await ask('bayo', 10_000, 'Snacks', half)).need).toBe(2)
  })

  it('passes at once when the asker’s yes is already enough', async () => {
    const pair = await fundedPool({ members: ['ada', 'bayo'], rules: { quorum: 0.5 } })
    const request = await ask('bayo', 10_000, 'Suya', pair)
    expect(request).toMatchObject({ status: 'passed', need: 1, yes: 1, no: 0 })
    expect(request.settledAt).not.toBeNull()
  })

  it('can spend everything but the payout fee, and no more', async () => {
    expect(
      (
        await kitty.requestSpend({
          pool: pool.id,
          by: 'bayo',
          amountKobo: 1_000_000 - FEE + 1,
          purpose: 'All of it',
          to: { kind: 'holder_bank' },
        })
      ).ok,
    ).toBe(false)
    expect(await ask('bayo', 1_000_000 - FEE, 'All of it')).toMatchObject({ amountKobo: 995_000 })
  })

  it.each([
    ['insufficient_balance', { amountKobo: 1_000_000 }],
    ['amount_bad', { amountKobo: 0 }],
    ['amount_bad', { amountKobo: 10.5 }],
    ['amount_bad', { amountKobo: 1_000_000_001 }],
    ['purpose_bad', { purpose: '' }],
    ['purpose_bad', { purpose: '   ' }],
    ['purpose_bad', { purpose: 'x'.repeat(121) }],
    ['destination_bad', { to: { kind: 'account', accountId: '' } }],
    ['destination_bad', { to: { kind: 'account', accountId: 'x'.repeat(201) } }],
    ['destination_bad', { to: { kind: 'card' } as unknown as Destination }],
    ['destination_bad', { to: null as unknown as Destination }],
    // The holder's own account: the money is already there.
    ['destination_bad', { to: { kind: 'account', accountId: 'acct_ada' } }],
    ['not_member', { by: 'stranger' }],
    ['not_found', { pool: '00000000-0000-0000-0000-000000000000' }],
    ['not_found', { pool: 'nope' }],
  ] as const)('refuses with %s', async (code, overrides) => {
    const input = {
      pool: pool.id,
      by: 'bayo',
      amountKobo: 10_000,
      purpose: 'Snacks',
      to: { kind: 'holder_bank' as const },
      ...overrides,
    }
    expect(await kitty.requestSpend(input)).toEqual({ ok: false, code })
  })

  it('takes a purpose of exactly 120 characters', async () => {
    expect((await ask('bayo', 10_000, 'x'.repeat(120))).purpose).toHaveLength(120)
  })

  it('allows one open request per pool, until it’s decided', async () => {
    const first = await ask()
    expect(
      await kitty.requestSpend({
        pool: pool.id,
        by: 'chi',
        amountKobo: 10_000,
        purpose: 'Drinks',
        to: { kind: 'holder_bank' },
      }),
    ).toEqual({ ok: false, code: 'request_open' })

    // Passed but not yet paid still blocks: the money is spoken for.
    for (const member of ['chi', 'dayo', 'ebi']) await cast(first, member, true)
    expect(
      await kitty.requestSpend({
        pool: pool.id,
        by: 'chi',
        amountKobo: 10_000,
        purpose: 'Drinks',
        to: { kind: 'holder_bank' },
      }),
    ).toEqual({ ok: false, code: 'request_open' })
  })

  it('frees the pool once a request fails', async () => {
    const first = await ask()
    await cast(first, 'chi', false)
    await cast(first, 'dayo', false)
    expect((await ask('chi', 10_000, 'Drinks')).status).toBe('voting')
  })

  it('settles a request whose time ran out before opening the next', async () => {
    const first = await ask()
    await cast(first, 'chi', false)
    await cast(first, 'dayo', false)
    const other = await fundedPool()
    const stale = await ask('bayo', 10_000, 'Old', other)
    await timeUp(stale)
    // Silence counts as yes: 1 + 4 silent passes it, which still blocks the pool.
    expect(
      await kitty.requestSpend({
        pool: other.id,
        by: 'chi',
        amountKobo: 10_000,
        purpose: 'New',
        to: { kind: 'holder_bank' },
      }),
    ).toEqual({ ok: false, code: 'request_open' })
    expect((await requestsSeenBy('chi', other))[0]).toMatchObject({ status: 'passed', yes: 5, no: 0 })
  })
})

describe('vote', () => {
  it('passes once enough say yes, and freezes the count', async () => {
    let request = await ask()
    request = await cast(request, 'chi', true)
    request = await cast(request, 'dayo', true)
    expect(request).toMatchObject({ status: 'voting', yes: 3, no: 0 })
    request = await cast(request, 'ebi', true)
    expect(request).toMatchObject({ status: 'passed', yes: 4, no: 0 })
    expect(await kitty.vote({ request: request.id, member: 'ada', yes: false })).toEqual({ ok: false, code: 'closed' })
    expect((await requestsSeenBy('ada'))[0]).toMatchObject({ status: 'passed', yes: 4, no: 0, viewerVote: null })
  })

  it('fails once the yeses can’t reach the quorum', async () => {
    let request = await ask()
    request = await cast(request, 'chi', false)
    expect(request).toMatchObject({ status: 'voting', yes: 1, no: 1 })
    request = await cast(request, 'dayo', false)
    expect(request).toMatchObject({ status: 'failed', yes: 1, no: 2 })
  })

  it('lets a voter change their mind or take their vote back', async () => {
    let request = await ask()
    request = await cast(request, 'chi', true)
    request = await cast(request, 'chi', false)
    expect(request).toMatchObject({ yes: 1, no: 1, viewerVote: false })
    request = await cast(request, 'chi', null)
    expect(request).toMatchObject({ yes: 1, no: 0, viewerVote: null })
    // Even the asker can take theirs back.
    request = await cast(request, 'bayo', null)
    expect(request).toMatchObject({ yes: 0, no: 0, status: 'voting' })
  })

  it('counts silence as yes when its time is up, by default', async () => {
    let request = await ask()
    request = await cast(request, 'chi', false)
    await timeUp(request)
    // 1 yes, 1 no, 3 silent: 4 yes passes.
    expect((await requestsSeenBy('dayo'))[0]).toMatchObject({ status: 'passed', yes: 4, no: 1 })
  })

  it('counts silence as no in a pool that says so', async () => {
    const strict = await fundedPool({ rules: { silenceCountsAs: 'no', quorum: 0.6 } })
    let request = await ask('bayo', 10_000, 'Snacks', strict)
    request = await cast(request, 'chi', true)
    await timeUp(request)
    // 2 yes, 3 silent counted as no: short of 3.
    expect((await requestsSeenBy('chi', strict))[0]).toMatchObject({ status: 'failed', yes: 2, no: 3 })
  })

  it('refuses a vote once the time is up, settling it instead', async () => {
    const request = await ask()
    await timeUp(request)
    expect(await kitty.vote({ request: request.id, member: 'chi', yes: false })).toEqual({ ok: false, code: 'closed' })
    expect((await requestsSeenBy('chi'))[0]?.status).toBe('passed')
  })

  it('only lets the members from when it opened vote', async () => {
    const request = await ask()
    expect(await kitty.addMember({ pool: pool.id, by: 'ada', memberRef: 'fola' })).toEqual({ ok: true })
    expect(await kitty.vote({ request: request.id, member: 'fola', yes: true })).toEqual({
      ok: false,
      code: 'not_voter',
    })
    expect((await requestsSeenBy('fola'))[0]).toMatchObject({ viewerCanVote: false, voters: 5 })
    expect(await kitty.vote({ request: request.id, member: 'stranger', yes: true })).toEqual({
      ok: false,
      code: 'not_voter',
    })
  })

  it('says not_found for an unknown or malformed request', async () => {
    for (const id of ['00000000-0000-0000-0000-000000000000', 'nope']) {
      expect(await kitty.vote({ request: id, member: 'bayo', yes: true })).toEqual({ ok: false, code: 'not_found' })
    }
  })
})

describe('getPool', () => {
  it('lists the open request first, with each viewer’s own vote and only counts', async () => {
    const failed = await ask('bayo', 10_000, 'First idea')
    await cast(failed, 'chi', false)
    await cast(failed, 'dayo', false)
    const open = await ask('chi', 20_000, 'Second idea')
    await cast(open, 'ebi', false)

    const seen = await requestsSeenBy('ebi')
    expect(seen.map((r) => [r.purpose, r.status])).toEqual([
      ['Second idea', 'voting'],
      ['First idea', 'failed'],
    ])
    expect(seen[0]).toMatchObject({ yes: 1, no: 1, viewerVote: false, viewerCanVote: true })
    expect((await requestsSeenBy('chi'))[0]?.viewerVote).toBe(true)
    // Nobody's vote is attached to their name.
    expect(JSON.stringify(seen)).not.toMatch(/"(ada|dayo|ebi)"/)
  })
})

describe('settle', () => {
  it('decides voting requests whose time is up', async () => {
    const own = await createMigratedDb()
    try {
      const sweeper = createKitty({ db: own.db, payments })
      const pools: Pool[] = []
      for (const ref of ['a', 'b', 'c']) {
        const created = await sweeper.createPool({
          ref,
          holder: { memberRef: 'ada', accountId: 'acct_ada' },
          members: SQUAD,
        })
        if (!created.ok) throw new Error(created.code)
        await contribute(sweeper, payments, created.pool.id, 'bayo', 100_000)
        pools.push(created.pool)
      }
      const asks = await Promise.all(
        pools.map(async (p) => {
          const asked = await sweeper.requestSpend({
            pool: p.id,
            by: 'bayo',
            amountKobo: 10_000,
            purpose: 'x',
            to: { kind: 'holder_bank' },
          })
          if (!asked.ok) throw new Error(asked.code)
          return asked.request
        }),
      )
      // One will pass on silence, one fails (two noes count before silence), one isn't due yet.
      for (const member of ['chi', 'dayo']) {
        const voted = await sweeper.vote({ request: asks[1]!.id, member, yes: false })
        if (!voted.ok) throw new Error(voted.code)
      }
      // That second one already failed on its own; make the first one due.
      await own.db.query("update kitty.requests set closes_at = now() - interval '1 second' where id = $1", [
        asks[0]!.id,
      ])

      expect((await sweeper.settle()).requests).toEqual({ checked: 1, passed: 1, failed: 0, failedToSettle: 0 })
      expect((await sweeper.settle()).requests).toEqual({ checked: 0, passed: 0, failed: 0, failedToSettle: 0 })
    } finally {
      await own.close()
    }
  })
})
