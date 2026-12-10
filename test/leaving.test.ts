import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createKitty, type Kitty, type Pool, type Rules } from '../src/engine.js'
import { createMigratedDb, type TestDb } from './helpers/db.js'
import { contribute } from './helpers/flows.js'
import { fakePayments, type FakePayments } from './helpers/payments.js'

const SQUAD = ['ada', 'bayo', 'chi', 'dayo', 'ebi']
const HOLDER = 'acct_ada'
const BAYO = 'acct_bayo'

// One database for the file; each test makes its own pool.
let test: TestDb
let payments: FakePayments
let kitty: Kitty
let refs = 0

beforeAll(async () => {
  test = await createMigratedDb()
})

afterAll(async () => {
  await test.close()
})

beforeEach(() => {
  payments = fakePayments()
  kitty = createKitty({ db: test.db, payments })
})

async function newPool(onLeave: Rules['onLeave'] = 'refund'): Promise<Pool> {
  const created = await kitty.createPool({
    ref: `leaving:${++refs}`,
    holder: { memberRef: 'ada', accountId: HOLDER },
    members: SQUAD,
    rules: { onLeave },
  })
  if (!created.ok) throw new Error(created.code)
  return created.pool
}

/** A member pays in; returns the provider's payment id for it. */
async function pay(pool: Pool, member: string, kobo: number) {
  const contribution = await contribute(kitty, payments, pool.id, member, kobo)
  return payments.checkoutFor(contribution.id).paymentId!
}

async function view(pool: Pool, viewer = 'ada') {
  const read = await kitty.getPool({ pool: pool.id, viewer })
  if (!read.ok) throw new Error(read.code)
  return read
}

const stakes = async (pool: Pool) => (await view(pool)).members.map((m) => [m.memberRef, m.stakeKobo])

async function leaveOf(pool: Pool, member = 'bayo') {
  const found = await kitty.getLeave({ pool: pool.id, member })
  if (!found.ok) throw new Error(found.code)
  return found
}

async function leave(pool: Pool, member = 'bayo', accountId?: string) {
  const left = await kitty.leave({ pool: pool.id, member, ...(accountId ? { accountId } : {}) })
  if (!left.ok) throw new Error(`leave refused: ${left.code}`)
  return left.request
}

async function refundEntries(pool: Pool) {
  return test.db.query<{ member_ref: string; amount_kobo: number }>(
    `select member_ref, amount_kobo from kitty.entries where pool_id = $1 and kind = 'refund' order by created_at`,
    [pool.id],
  )
}

describe('the leave rule', () => {
  it('is refund unless the pool says otherwise', async () => {
    const created = await kitty.createPool({
      ref: `leaving:${++refs}`,
      holder: { memberRef: 'ada', accountId: HOLDER },
      members: SQUAD,
    })
    expect(created.ok && created.pool.rules.onLeave).toBe('refund')
  })
})

describe('leave', () => {
  it.each([
    ['holder_cannot_leave', 'ada'],
    ['not_member', 'stranger'],
  ])('refuses with %s', async (code, member) => {
    const pool = await newPool()
    expect(await kitty.leave({ pool: pool.id, member })).toEqual({ ok: false, code })
  })

  it('refuses an unknown pool', async () => {
    expect(await kitty.leave({ pool: 'nope', member: 'bayo' })).toEqual({ ok: false, code: 'not_found' })
    expect(await kitty.leave({ pool: '00000000-0000-0000-0000-000000000000', member: 'bayo' })).toEqual({
      ok: false,
      code: 'not_found',
    })
  })

  it('refuses a bad account, or one that can’t receive money', async () => {
    const pool = await newPool()
    expect(await kitty.leave({ pool: pool.id, member: 'bayo', accountId: '' })).toEqual({
      ok: false,
      code: 'account_bad',
    })
    expect(await kitty.leave({ pool: pool.id, member: 'bayo', accountId: HOLDER })).toEqual({
      ok: false,
      code: 'account_bad',
    })
    payments.setCanReceive(BAYO, false)
    expect(await kitty.leave({ pool: pool.id, member: 'bayo', accountId: BAYO })).toEqual({
      ok: false,
      code: 'account_not_ready',
    })
  })

  it('refuses while a spend is open', async () => {
    const pool = await newPool()
    await pay(pool, 'chi', 500_000)
    const asked = await kitty.requestSpend({
      pool: pool.id,
      by: 'chi',
      amountKobo: 100_000,
      purpose: 'Snacks',
      to: { kind: 'holder_bank' },
    })
    expect(asked.ok).toBe(true)
    expect(await kitty.leave({ pool: pool.id, member: 'bayo' })).toEqual({ ok: false, code: 'request_open' })
  })

  it('refuses while the member’s own contribution is waiting to be paid', async () => {
    const pool = await newPool()
    await kitty.startContribution({ pool: pool.id, member: 'bayo', amountKobo: 100_000 })
    expect(await kitty.leave({ pool: pool.id, member: 'bayo' })).toEqual({ ok: false, code: 'contribution_pending' })
  })

  it('lets someone with nothing in the pool simply go', async () => {
    const pool = await newPool()
    expect(await leave(pool)).toBeNull()
    expect((await view(pool)).members.map((m) => m.memberRef)).toEqual(['ada', 'chi', 'dayo', 'ebi'])
    expect(await kitty.getPool({ pool: pool.id, viewer: 'bayo' })).toEqual({ ok: false, code: 'not_member' })
  })
})

describe('refund: paying a leaver back', () => {
  it('refunds their card payments, newest first, straight away', async () => {
    const pool = await newPool()
    const first = await pay(pool, 'bayo', 200_000)
    const second = await pay(pool, 'bayo', 300_000)
    await pay(pool, 'chi', 500_000)

    const request = await leave(pool)
    expect(request).toMatchObject({ kind: 'leave', status: 'paid', amountKobo: 500_000, requestedBy: 'bayo' })
    expect(payments.refundCalls.map((call) => [call.paymentId, call.amountKobo])).toEqual([
      [second, 300_000],
      [first, 200_000],
    ])
    // Each refund's money left the holder's account first.
    expect(payments.movedKobo(HOLDER)).toBe(-500_000)
    expect(payments.refundedKobo()).toBe(500_000)

    expect(await refundEntries(pool)).toEqual([
      { member_ref: 'bayo', amount_kobo: -300_000 },
      { member_ref: 'bayo', amount_kobo: -200_000 },
    ])
    const read = await view(pool)
    expect(read).toMatchObject({ balanceKobo: 500_000, setAsideKobo: 0 })
    expect(await leaveOf(pool)).toMatchObject({ owedKobo: 0, request: { status: 'paid' } })
  })

  it('refunds only what’s left of their stake after a spend', async () => {
    const pool = await newPool()
    const first = await pay(pool, 'bayo', 200_000)
    const second = await pay(pool, 'bayo', 300_000)
    await pay(pool, 'chi', 500_000)
    const asked = await kitty.requestSpend({
      pool: pool.id,
      by: 'chi',
      amountKobo: 400_000,
      purpose: 'Boat',
      to: { kind: 'holder_bank' },
    })
    if (!asked.ok) throw new Error(asked.code)
    for (const member of ['ada', 'dayo', 'ebi']) await kitty.vote({ request: asked.request.id, member, yes: true })
    // Stakes were even: bayo paid 200,000 of the spend and 2,500 of the fee.
    const owed = 500_000 - 200_000 - 2_500

    expect(await leave(pool)).toMatchObject({ status: 'paid', amountKobo: owed })
    expect(payments.refundCalls.map((call) => [call.paymentId, call.amountKobo])).toEqual([[second, 297_500]])
    expect(payments.refundCalls.some((call) => call.paymentId === first)).toBe(false)
  })

  it('waits for the holder’s account to hold enough, spending no key', async () => {
    const pool = await newPool()
    await pay(pool, 'bayo', 200_000)
    payments.setAvailable(HOLDER, 199_999)
    expect(await leave(pool)).toMatchObject({ status: 'paying' })
    expect(payments.transferCalls).toEqual([])
    expect((await kitty.settle()).payouts).toMatchObject({ noFunds: 1 })

    payments.setAvailable(HOLDER, 200_000)
    expect((await kitty.settle()).payouts).toMatchObject({ paid: 1 })
    expect(payments.transferCalls.map((call) => call.key)).toEqual([
      expect.stringMatching(/^kitty_leave_[0-9a-f-]+_out_1$/),
    ])
    expect(payments.refundedKobo()).toBe(200_000)
  })

  it('waits for a refund the provider hasn’t finished, and a webhook settles it', async () => {
    const pool = await newPool()
    await pay(pool, 'bayo', 200_000)
    payments.refundsStartAs = 'pending'
    expect(await leave(pool)).toMatchObject({ status: 'paying' })
    expect((await kitty.settle()).payouts).toMatchObject({ pending: 1 })

    const [refund] = payments.refunds.values()
    payments.finishRefund(refund!.id, 'paid')
    const handled = await kitty.handleWebhook(
      payments.webhook({ kind: 'refund_paid', type: 'refund.paid', reference: refund!.key }),
    )
    expect(handled).toMatchObject({ ok: true, handled: true, retryLater: false })
    expect(await leaveOf(pool)).toMatchObject({ owedKobo: 0, request: { status: 'paid' } })
    expect(payments.refundCalls).toHaveLength(1)
  })

  it('replays a refund whose answer was lost with the same key, and refunds once', async () => {
    const pool = await newPool()
    await pay(pool, 'bayo', 200_000)
    payments.failNextRefunds('afterRefunding')
    expect(await leave(pool)).toMatchObject({ status: 'paying' })
    await kitty.settle()
    expect(await leaveOf(pool)).toMatchObject({ owedKobo: 0, request: { status: 'paid' } })
    expect(payments.refundCalls.map((call) => call.key)).toEqual([
      payments.refundCalls[0]!.key,
      payments.refundCalls[0]!.key,
    ])
    expect(payments.refunds.size).toBe(1)
  })

  it('pays what can’t be refunded into the leaver’s own account', async () => {
    const pool = await newPool()
    const card = await pay(pool, 'bayo', 200_000)
    const bank = await pay(pool, 'bayo', 300_000)
    payments.setRefundable(bank, false)

    expect(await leave(pool, 'bayo', BAYO)).toMatchObject({ status: 'paid' })
    // The bank payment's money went back to the holder, then on to Bayo with the rest.
    expect(payments.refundCalls.map((call) => call.paymentId)).toEqual([bank, card])
    expect(payments.refundedKobo(card)).toBe(200_000)
    expect(payments.movedKobo(BAYO)).toBe(300_000)
    expect(payments.movedKobo('platform')).toBe(200_000) // what the card refund drew on
    expect(payments.movedKobo(HOLDER)).toBe(-500_000)
  })

  it('without an account, sets the rest aside without holding the pool up, until one is given', async () => {
    const pool = await newPool()
    const bank = await pay(pool, 'bayo', 300_000)
    await pay(pool, 'chi', 400_000)
    payments.setRefundable(bank, false)

    expect(await leave(pool)).toMatchObject({ status: 'waiting_account' })
    expect(await leaveOf(pool)).toMatchObject({ owedKobo: 300_000, hasAccount: false })
    expect(payments.movedKobo(HOLDER)).toBe(0) // it went out and came back
    expect(await view(pool)).toMatchObject({ balanceKobo: 400_000, setAsideKobo: 300_000 })
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 0 })

    // The others carry on, with only their own money.
    const tooMuch = await kitty.requestSpend({
      pool: pool.id,
      by: 'chi',
      amountKobo: 400_000,
      purpose: 'Boat',
      to: { kind: 'holder_bank' },
    })
    expect(tooMuch).toEqual({ ok: false, code: 'insufficient_balance' })
    const asked = await kitty.requestSpend({
      pool: pool.id,
      by: 'chi',
      amountKobo: 100_000,
      purpose: 'Boat',
      to: { kind: 'holder_bank' },
    })
    if (!asked.ok) throw new Error(asked.code)
    for (const member of ['ada', 'dayo', 'ebi']) await kitty.vote({ request: asked.request.id, member, yes: true })
    expect(await stakes(pool)).toEqual([
      ['ada', 0],
      ['chi', 400_000 - 100_000 - payments.payoutFeeKobo],
      ['dayo', 0],
      ['ebi', 0],
    ])

    const given = await kitty.setLeaverAccount({ pool: pool.id, member: 'bayo', accountId: BAYO })
    expect(given).toMatchObject({ ok: true, request: { status: 'paid' } })
    expect(payments.movedKobo(BAYO)).toBe(300_000)
    expect(await view(pool)).toMatchObject({ setAsideKobo: 0 })
  })

  it('sends money back to the holder when a refund fails at the provider, and waits for an account', async () => {
    const pool = await newPool()
    await pay(pool, 'bayo', 200_000)
    payments.refundsStartAs = 'pending'
    await leave(pool)
    const [refund] = payments.refunds.values()
    payments.finishRefund(refund!.id, 'failed', 'card_closed')
    expect((await kitty.settle()).payouts).toMatchObject({ waitingForAccount: 1 })
    expect(payments.movedKobo(HOLDER)).toBe(0)
    expect(await leaveOf(pool)).toMatchObject({ owedKobo: 200_000, request: { status: 'waiting_account' } })
  })

  it('refuses setLeaverAccount for someone who isn’t leaving', async () => {
    const pool = await newPool()
    expect(await kitty.setLeaverAccount({ pool: pool.id, member: 'chi', accountId: BAYO })).toEqual({
      ok: false,
      code: 'not_leaving',
    })
    expect(await kitty.getLeave({ pool: pool.id, member: 'chi' })).toEqual({ ok: false, code: 'not_leaving' })
  })

  it('changes nothing when settled again', async () => {
    const pool = await newPool()
    await pay(pool, 'bayo', 200_000)
    await leave(pool)
    await kitty.settle()
    await kitty.settle()
    expect(payments.refundCalls).toHaveLength(1)
    expect(payments.transferCalls).toHaveLength(1)
    expect(await refundEntries(pool)).toHaveLength(1)
  })
})

describe('keep: the stake stays with the others', () => {
  it('shares it out by stake, moving no money', async () => {
    const pool = await newPool('keep')
    await pay(pool, 'bayo', 600_000)
    await pay(pool, 'chi', 300_000)
    await pay(pool, 'dayo', 100_000)
    expect(await leave(pool)).toBeNull()
    expect(await stakes(pool)).toEqual([
      ['ada', 0],
      ['chi', 750_000],
      ['dayo', 250_000],
      ['ebi', 0],
    ])
    expect(await view(pool)).toMatchObject({ balanceKobo: 1_000_000, setAsideKobo: 0 })
    expect(payments.transferCalls).toEqual([])
    expect(payments.refundCalls).toEqual([])
  })

  it('shares it evenly when nobody else holds anything', async () => {
    const pool = await newPool('keep')
    await pay(pool, 'bayo', 100_001)
    await leave(pool)
    expect(await stakes(pool)).toEqual([
      ['ada', 25_001],
      ['chi', 25_000],
      ['dayo', 25_000],
      ['ebi', 25_000],
    ])
  })
})

describe('vote: the others decide', () => {
  it('pays the leaver back when the vote passes', async () => {
    const pool = await newPool('vote')
    await pay(pool, 'bayo', 200_000)
    const request = await leave(pool)
    expect(request).toMatchObject({ kind: 'leave', status: 'voting', voters: 4, need: 4, yes: 0 })
    expect(await view(pool)).toMatchObject({ balanceKobo: 0, setAsideKobo: 200_000 })

    let last = request
    for (const member of ['ada', 'chi', 'dayo', 'ebi']) {
      const voted = await kitty.vote({ request: request!.id, member, yes: true })
      if (!voted.ok) throw new Error(voted.code)
      last = voted.request
    }
    expect(last).toMatchObject({ status: 'paid' })
    expect(payments.refundedKobo()).toBe(200_000)
  })

  it('shares the stake out among the others when the vote fails', async () => {
    const pool = await newPool('vote')
    await pay(pool, 'bayo', 200_000)
    await pay(pool, 'chi', 100_000)
    const request = await leave(pool)
    const voted = await kitty.vote({ request: request!.id, member: 'chi', yes: false })
    expect(voted).toMatchObject({ ok: true, request: { status: 'failed' } })
    expect(await stakes(pool)).toEqual([
      ['ada', 0],
      ['chi', 300_000],
      ['dayo', 0],
      ['ebi', 0],
    ])
    expect(payments.refundCalls).toEqual([])
  })

  it('doesn’t let the leaver vote on their own leaving', async () => {
    const pool = await newPool('vote')
    await pay(pool, 'bayo', 200_000)
    const request = await leave(pool)
    expect(await kitty.vote({ request: request!.id, member: 'bayo', yes: true })).toEqual({
      ok: false,
      code: 'not_voter',
    })
  })
})

describe('coming back', () => {
  it('can’t be added back while still owed money', async () => {
    const pool = await newPool()
    const bank = await pay(pool, 'bayo', 300_000)
    payments.setRefundable(bank, false)
    await leave(pool)
    expect(await kitty.addMember({ pool: pool.id, by: 'ada', memberRef: 'bayo' })).toEqual({
      ok: false,
      code: 'still_leaving',
    })
  })

  it('starts again at 0, last in the join order, once paid back', async () => {
    const pool = await newPool()
    await pay(pool, 'bayo', 300_000)
    await leave(pool)
    expect(await kitty.addMember({ pool: pool.id, by: 'ada', memberRef: 'bayo' })).toEqual({ ok: true })
    expect(await stakes(pool)).toEqual([
      ['ada', 0],
      ['chi', 0],
      ['dayo', 0],
      ['ebi', 0],
      ['bayo', 0],
    ])
  })
})
