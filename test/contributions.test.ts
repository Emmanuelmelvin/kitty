import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createKitty, type Kitty, type Pool } from '../src/engine.js'
import { createMigratedDb, type TestDb } from './helpers/db.js'
import { contribute } from './helpers/flows.js'
import { fakePayments, type FakePayments } from './helpers/payments.js'

const SQUAD = ['ada', 'bayo', 'chi']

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
  kitty = createKitty({ db: test.db, payments })
  pool = await newPool(kitty)
})

async function newPool(on: Kitty) {
  const created = await on.createPool({
    ref: `contributions:${++refs}`,
    holder: { memberRef: 'ada', accountId: 'acct_ada' },
    members: SQUAD,
  })
  if (!created.ok) throw new Error(created.code)
  return created.pool
}

async function start(member = 'bayo', amountKobo = 1_000_000, extra: { returnUrl?: string; email?: string } = {}) {
  const started = await kitty.startContribution({ pool: pool.id, member, amountKobo, ...extra })
  if (!started.ok) throw new Error(`startContribution refused: ${started.code}`)
  return started
}

async function view(viewer = 'bayo') {
  const read = await kitty.getPool({ pool: pool.id, viewer })
  if (!read.ok) throw new Error(read.code)
  return read
}

async function entriesFor(contributionId: string) {
  const [row] = await test.db.query<{ n: number }>(
    'select count(*)::int as n from kitty.entries where contribution_id = $1',
    [contributionId],
  )
  return row?.n
}

/** Moves a contribution's clock back, as if `minutes` had passed. */
async function age(contributionId: string, minutes: number) {
  await test.db.query(
    `update kitty.contributions
     set created_at = created_at - make_interval(mins => $2), expires_at = expires_at - make_interval(mins => $2)
     where id = $1`,
    [contributionId, minutes],
  )
}

describe('startContribution', () => {
  it('opens a checkout into the holder’s account for the amount', async () => {
    const started = await start('bayo', 1_000_000, { returnUrl: 'https://app.example/pool?tab=money', email: 'b@x.io' })
    const { contribution } = started
    expect(contribution).toMatchObject({
      poolId: pool.id,
      memberRef: 'bayo',
      amountKobo: 1_000_000,
      platformFeeKobo: 0,
      netKobo: 1_000_000,
      status: 'pending',
      confirmedAt: null,
    })
    expect(started.resumed).toBe(false)
    expect(started.checkoutUrl).toBe(contribution.checkoutUrl)
    expect(payments.created).toEqual([
      {
        key: `kitty_contribution_${contribution.id}`,
        reference: `kitty_${contribution.id}`,
        amountKobo: 1_000_000,
        destinationAccountId: 'acct_ada',
        platformFeeKobo: 0,
        expiresInMinutes: 30,
        returnUrl: `https://app.example/pool?tab=money&contribution=${contribution.id}`,
        email: 'b@x.io',
      },
    ])
    // The row outlives the checkout by five minutes, so the checkout always ends first.
    const minutes = (Date.parse(contribution.expiresAt) - Date.parse(contribution.createdAt)) / 60_000
    expect(minutes).toBeCloseTo(35, 5)
  })

  it('takes the app’s fee off before the money counts toward the stake', async () => {
    const withFee = createKitty({ db: test.db, payments, feeBps: 250 })
    pool = await newPool(withFee)
    kitty = withFee
    const { contribution } = await start('bayo', 10_001)
    // 2.5% of 10,001 kobo is 250.025: the fee rounds down.
    expect(contribution).toMatchObject({ amountKobo: 10_001, platformFeeKobo: 250, netKobo: 9_751 })
    expect(payments.created[0]?.platformFeeKobo).toBe(250)
  })

  it('sends a second tap back to the same checkout', async () => {
    const first = await start('bayo', 1_000_000)
    const second = await start('bayo', 2_000_000)
    expect(second.resumed).toBe(true)
    expect(second.contribution.id).toBe(first.contribution.id)
    expect(second.contribution.amountKobo).toBe(1_000_000)
    expect(second.checkoutUrl).toBe(first.checkoutUrl)
    expect(payments.created).toHaveLength(1)
  })

  it('keeps members’ checkouts apart', async () => {
    const bayo = await start('bayo')
    const chi = await start('chi')
    expect(chi.contribution.id).not.toBe(bayo.contribution.id)
    expect(payments.created).toHaveLength(2)
  })

  it.each([
    ['below the pool’s minimum', 9_999],
    ['over ₦10,000,000', 1_000_000_001],
    ['not whole kobo', 10_000.5],
    ['zero', 0],
  ])('refuses an amount %s', async (_, amountKobo) => {
    expect(await kitty.startContribution({ pool: pool.id, member: 'bayo', amountKobo })).toEqual({
      ok: false,
      code: 'amount_bad',
    })
    expect(payments.created).toHaveLength(0)
  })

  it('refuses someone who isn’t a member, and a missing pool', async () => {
    expect(await kitty.startContribution({ pool: pool.id, member: 'stranger', amountKobo: 10_000 })).toEqual({
      ok: false,
      code: 'not_member',
    })
    for (const missing of ['00000000-0000-0000-0000-000000000000', 'nope']) {
      expect(await kitty.startContribution({ pool: missing, member: 'bayo', amountKobo: 10_000 })).toEqual({
        ok: false,
        code: 'not_found',
      })
    }
  })

  it('refuses while the holder’s account isn’t ready, without blocking a later try', async () => {
    payments.setReady('acct_ada', false)
    expect(await kitty.startContribution({ pool: pool.id, member: 'bayo', amountKobo: 10_000 })).toEqual({
      ok: false,
      code: 'holder_not_ready',
    })
    expect(payments.created).toHaveLength(0)

    payments.setReady('acct_ada', true)
    const started = await start('bayo', 10_000)
    expect(started.resumed).toBe(false)
  })

  it('makes one checkout even when the provider’s answer is lost', async () => {
    payments.failNextCreate({ afterCreating: true })
    await expect(kitty.startContribution({ pool: pool.id, member: 'bayo', amountKobo: 10_000 })).rejects.toThrow(
      'timed out',
    )
    // The retry sends the same idempotency key, and the provider gives the same checkout back.
    const retried = await start('bayo', 10_000)
    expect(retried.resumed).toBe(true)
    expect(payments.checkouts.size).toBe(1)
    expect(new Set(payments.created.map((call) => call.key)).size).toBe(1)
    expect(retried.checkoutUrl).toBe([...payments.checkouts.values()][0]?.url)
  })

  it('starts a fresh contribution once the last checkout ran out', async () => {
    const first = await start('bayo')
    payments.expire(payments.checkoutFor(first.contribution.id).id)
    const second = await start('bayo')
    expect(second.resumed).toBe(false)
    expect(second.contribution.id).not.toBe(first.contribution.id)
    expect((await view()).contributions.map((c) => c.status)).toEqual(['pending', 'expired'])
  })
})

describe('settleContribution', () => {
  it('confirms a paid contribution and credits the member once', async () => {
    const { contribution } = await start('bayo', 1_000_000)
    payments.pay(payments.checkoutFor(contribution.id).id)

    for (let i = 0; i < 3; i++) {
      const settled = await kitty.settleContribution({ contributionId: contribution.id })
      expect(settled).toMatchObject({ ok: true, contribution: { status: 'confirmed', checkoutUrl: null } })
    }
    expect(await entriesFor(contribution.id)).toBe(1)
    const read = await view('chi')
    expect(read.balanceKobo).toBe(1_000_000)
    expect(read.members.find((m) => m.memberRef === 'bayo')?.stakeKobo).toBe(1_000_000)
  })

  it('leaves an unpaid checkout waiting', async () => {
    const { contribution } = await start()
    expect(await kitty.settleContribution({ contributionId: contribution.id })).toMatchObject({
      ok: true,
      contribution: { status: 'pending' },
    })
    expect(await entriesFor(contribution.id)).toBe(0)
  })

  it('finds a contribution by its checkout', async () => {
    const { contribution } = await start()
    const checkout = payments.checkoutFor(contribution.id)
    payments.pay(checkout.id)
    expect(await kitty.settleContribution({ checkoutId: checkout.id })).toMatchObject({
      ok: true,
      contribution: { id: contribution.id, status: 'confirmed' },
    })
  })

  it.each([
    ['a different amount', { amountKobo: 999_999 }],
    ['another currency', { currency: 'USD' }],
    ['someone else’s reference', { reference: 'kitty_00000000-0000-0000-0000-000000000000' }],
  ])('credits nothing when the provider reports %s', async (_, overrides) => {
    const { contribution } = await start('bayo', 1_000_000)
    payments.pay(payments.checkoutFor(contribution.id).id, overrides)
    expect(await kitty.settleContribution({ contributionId: contribution.id })).toEqual({
      ok: false,
      code: 'checkout_mismatch',
    })
    expect(await entriesFor(contribution.id)).toBe(0)
    expect((await view()).contributions[0]?.status).toBe('pending')
  })

  it('refuses a checkout that isn’t the contribution’s', async () => {
    const bayo = await start('bayo')
    const chi = await start('chi')
    expect(
      await kitty.settleContribution({
        contributionId: bayo.contribution.id,
        checkoutId: payments.checkoutFor(chi.contribution.id).id,
      }),
    ).toEqual({ ok: false, code: 'checkout_mismatch' })
  })

  it('expires a checkout that ran out, and still confirms it if the money lands late', async () => {
    const { contribution } = await start()
    const checkout = payments.checkoutFor(contribution.id)
    payments.expire(checkout.id)
    expect(await kitty.settleContribution({ contributionId: contribution.id })).toMatchObject({
      contribution: { status: 'expired', checkoutUrl: null },
    })

    payments.pay(checkout.id)
    expect(await kitty.settleContribution({ contributionId: contribution.id })).toMatchObject({
      contribution: { status: 'confirmed' },
    })
    expect(await entriesFor(contribution.id)).toBe(1)
  })

  it('expires a contribution that never got a checkout, once its time is up', async () => {
    payments.failNextCreate()
    await expect(kitty.startContribution({ pool: pool.id, member: 'bayo', amountKobo: 10_000 })).rejects.toThrow()
    const [row] = await test.db.query<{ id: string }>(
      "select id from kitty.contributions where pool_id = $1 and member_ref = 'bayo'",
      [pool.id],
    )
    expect(await kitty.settleContribution({ contributionId: row!.id })).toMatchObject({
      contribution: { status: 'pending' },
    })
    await age(row!.id, 36)
    expect(await kitty.settleContribution({ contributionId: row!.id })).toMatchObject({
      contribution: { status: 'expired' },
    })
  })

  it('says not_found for an unknown or malformed contribution', async () => {
    for (const input of [
      { contributionId: '00000000-0000-0000-0000-000000000000' },
      { contributionId: 'nope' },
      { checkoutId: 'chk_unknown' },
      {},
    ]) {
      expect(await kitty.settleContribution(input), JSON.stringify(input)).toEqual({ ok: false, code: 'not_found' })
    }
  })
})

describe('getPool', () => {
  it('settles the viewer’s own waiting contribution first, and lists theirs', async () => {
    const { contribution } = await start('bayo', 500_000)
    payments.pay(payments.checkoutFor(contribution.id).id)
    const read = await view('bayo')
    expect(read.viewer.stakeKobo).toBe(500_000)
    expect(read.contributions).toMatchObject([{ id: contribution.id, status: 'confirmed' }])
  })

  it('shows each member only their own contributions', async () => {
    await contribute(kitty, payments, pool.id, 'bayo', 100_000)
    await contribute(kitty, payments, pool.id, 'chi', 200_000)
    expect((await view('bayo')).contributions.map((c) => c.amountKobo)).toEqual([100_000])
    expect((await view('ada')).contributions).toEqual([])
  })

  it('still reads the pool when the provider is down', async () => {
    const { contribution } = await start('bayo')
    payments.getCheckout = () => Promise.reject(new Error('provider down'))
    const read = await view('bayo')
    expect(read.contributions).toMatchObject([{ id: contribution.id, status: 'pending' }])
  })
})

describe('settle', () => {
  it('sweeps waiting contributions whose webhook may be lost', async () => {
    // Its own database, so the counts are only this test's.
    const own = await createMigratedDb()
    try {
      const sweeper = createKitty({ db: own.db, payments })
      const created = await sweeper.createPool({
        ref: 'sweep',
        holder: { memberRef: 'ada', accountId: 'acct_ada' },
        members: ['ada', 'bayo', 'chi', 'dayo'],
      })
      if (!created.ok) throw new Error(created.code)
      const id = async (member: string) => {
        const started = await sweeper.startContribution({ pool: created.pool.id, member, amountKobo: 10_000 })
        if (!started.ok) throw new Error(started.code)
        return started.contribution.id
      }
      const paid = await id('bayo')
      const ranOut = await id('chi')
      const open = await id('dayo')
      const fresh = await id('ada')
      payments.pay(payments.checkoutFor(paid).id)
      payments.expire(payments.checkoutFor(ranOut).id)
      payments.pay(payments.checkoutFor(fresh).id)
      // Three minutes old; the fourth was only just started, so its webhook isn't late yet.
      for (const contribution of [paid, ranOut, open]) {
        await own.db.query(
          "update kitty.contributions set created_at = created_at - interval '3 minutes' where id = $1",
          [contribution],
        )
      }

      expect(await sweeper.settle()).toMatchObject({
        contributions: { checked: 3, confirmed: 1, expired: 1, waiting: 1, failed: 0 },
      })
      expect(await sweeper.settle()).toMatchObject({
        contributions: { checked: 1, confirmed: 0, expired: 0, waiting: 1, failed: 0 },
      })
    } finally {
      await own.close()
    }
  })

  it('carries on past a contribution it can’t settle', async () => {
    const own = await createMigratedDb()
    try {
      const flaky = fakePayments()
      const sweeper = createKitty({ db: own.db, payments: flaky })
      const created = await sweeper.createPool({
        ref: 'flaky',
        holder: { memberRef: 'ada', accountId: 'acct_ada' },
        members: ['ada', 'bayo', 'chi'],
      })
      if (!created.ok) throw new Error(created.code)
      for (const member of ['bayo', 'chi']) {
        const started = await sweeper.startContribution({ pool: created.pool.id, member, amountKobo: 10_000 })
        if (!started.ok) throw new Error(started.code)
        flaky.pay(flaky.checkoutFor(started.contribution.id).id)
      }
      await own.db.query("update kitty.contributions set created_at = created_at - interval '3 minutes'")
      let calls = 0
      const real = flaky.getCheckout.bind(flaky)
      flaky.getCheckout = (checkoutId) => (++calls === 1 ? Promise.reject(new Error('blip')) : real(checkoutId))

      expect(await sweeper.settle()).toMatchObject({
        contributions: { checked: 2, confirmed: 1, expired: 0, waiting: 0, failed: 1 },
      })
    } finally {
      await own.close()
    }
  })
})

describe('handleWebhook', () => {
  it('confirms a contribution from a paid event, once however often it’s sent', async () => {
    const { contribution } = await start('bayo', 300_000)
    const checkout = payments.checkoutFor(contribution.id)
    payments.pay(checkout.id)
    const delivery = payments.webhook({ checkoutId: checkout.id, reference: `kitty_${contribution.id}` })
    for (let i = 0; i < 2; i++) {
      expect(await kitty.handleWebhook(delivery)).toMatchObject({ ok: true, handled: true, retryLater: false })
    }
    expect(await entriesFor(contribution.id)).toBe(1)
  })

  it('finds the contribution by checkout when the event has no reference', async () => {
    const { contribution } = await start()
    const checkout = payments.checkoutFor(contribution.id)
    payments.pay(checkout.id)
    const delivery = payments.webhook({ type: 'collection.succeeded', checkoutId: checkout.id })
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ handled: true, retryLater: false })
    expect(await entriesFor(contribution.id)).toBe(1)
  })

  it('asks to be sent again when the provider says paid but the checkout doesn’t show it yet', async () => {
    const { contribution } = await start()
    const checkout = payments.checkoutFor(contribution.id)
    const delivery = payments.webhook({ checkoutId: checkout.id, reference: `kitty_${contribution.id}` })
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ handled: true, retryLater: true })
  })

  it('expires a contribution from an expired event', async () => {
    const { contribution } = await start()
    const checkout = payments.checkoutFor(contribution.id)
    payments.expire(checkout.id)
    const delivery = payments.webhook({
      kind: 'checkout_expired',
      type: 'checkout.expired',
      checkoutId: checkout.id,
      reference: `kitty_${contribution.id}`,
    })
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ handled: true, retryLater: false })
    expect((await view()).contributions[0]?.status).toBe('expired')
  })

  it('leaves what isn’t kitty’s to the app', async () => {
    const cases = [
      payments.webhook({ kind: 'other', type: 'payout.paid' }),
      payments.webhook({ reference: 'tickets_123', checkoutId: 'chk_tickets' }),
      payments.webhook({ checkoutId: 'chk_not_ours' }),
      payments.webhook({ reference: 'kitty_00000000-0000-0000-0000-000000000000' }),
      payments.webhook({}),
    ]
    for (const delivery of cases) {
      expect(await kitty.handleWebhook(delivery), delivery.rawBody).toMatchObject({
        ok: true,
        handled: false,
        retryLater: false,
      })
    }
  })

  it('refuses a delivery it can’t trust or read', async () => {
    expect(await kitty.handleWebhook(payments.webhook({}, { signed: false }))).toEqual({
      ok: false,
      code: 'bad_signature',
    })
    expect(
      await kitty.handleWebhook({ rawBody: '{not json', headers: new Headers({ 'x-fake-signature': 'valid' }) }),
    ).toEqual({ ok: false, code: 'bad_json' })
  })

  it('ignores an event whose checkout doesn’t match the contribution it names', async () => {
    const bayo = await start('bayo')
    const chi = await start('chi')
    const chiCheckout = payments.checkoutFor(chi.contribution.id)
    payments.pay(chiCheckout.id)
    const delivery = payments.webhook({ checkoutId: chiCheckout.id, reference: `kitty_${bayo.contribution.id}` })
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ handled: true, retryLater: false })
    expect(await entriesFor(bayo.contribution.id)).toBe(0)
    expect(await entriesFor(chi.contribution.id)).toBe(0)
  })
})

describe('the ledger', () => {
  it('never credits a contribution twice, even if confirmed twice in SQL', async () => {
    const { contribution } = await start()
    const checkout = payments.checkoutFor(contribution.id)
    for (let i = 0; i < 2; i++) {
      await test.db.query('select kitty.confirm_contribution($1, $2, $3)', [contribution.id, checkout.id, 'ch_1'])
    }
    expect(await entriesFor(contribution.id)).toBe(1)
    await expect(
      test.db.query(
        "insert into kitty.entries (pool_id, member_ref, kind, amount_kobo, contribution_id) values ($1, 'bayo', 'contribution', 1, $2)",
        [pool.id, contribution.id],
      ),
    ).rejects.toThrow('entries_one_per_contribution')
  })

  it('keeps one waiting checkout per member per pool', async () => {
    await start('bayo')
    await expect(
      test.db.query(
        "insert into kitty.contributions (pool_id, member_ref, amount_kobo, platform_fee_kobo, net_kobo, expires_at) values ($1, 'bayo', 10000, 0, 10000, now())",
        [pool.id],
      ),
    ).rejects.toThrow('contributions_one_pending')
  })
})
