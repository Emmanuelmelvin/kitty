import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createKitty, type Kitty, type Pool } from '../src/engine.js'
import { splitKobo } from '../src/money.js'
import type { SpendRequest } from '../src/requests.js'
import { createMigratedDb, type TestDb } from './helpers/db.js'
import { contribute } from './helpers/flows.js'
import { fakePayments, type FakePayments } from './helpers/payments.js'
import { randomInt as between, seededRandom } from './helpers/random.js'

const SQUAD = ['ada', 'bayo', 'chi', 'dayo', 'ebi']
const HOLDER = 'acct_ada'
const FEE = 5_000
const random = seededRandom(20261210)
const rnd = (min: number, max: number) => between(random, min, max)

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
  pool = await newPool({ bayo: 600_000, chi: 400_000 })
})

/** A pool of five (quorum 80%, so 4 yeses pass), funded by the members given. */
async function newPool(funding: Record<string, number>, members = SQUAD) {
  const created = await kitty.createPool({
    ref: `payouts:${++refs}`,
    holder: { memberRef: 'ada', accountId: HOLDER },
    members,
  })
  if (!created.ok) throw new Error(created.code)
  for (const [member, kobo] of Object.entries(funding)) await contribute(kitty, payments, created.pool.id, member, kobo)
  return created.pool
}

async function ask(amountKobo = 450_000, on = pool) {
  const asked = await kitty.requestSpend({
    pool: on.id,
    by: 'bayo',
    amountKobo,
    purpose: 'Beach house, Saturday',
    to: { kind: 'holder_bank' },
  })
  if (!asked.ok) throw new Error(`requestSpend refused: ${asked.code}`)
  return asked.request
}

/** Opens a request and votes it through; the last vote also tries to pay it. Returns what that vote said. */
async function passed(amountKobo = 450_000, on = pool): Promise<SpendRequest> {
  const request = await ask(amountKobo, on)
  let last: SpendRequest = request
  for (const member of ['chi', 'dayo', 'ebi']) {
    const voted = await kitty.vote({ request: request.id, member, yes: true })
    if (!voted.ok) throw new Error(`vote refused: ${voted.code}`)
    last = voted.request
  }
  return last
}

async function seenBy(viewer = 'ada', on = pool) {
  const read = await kitty.getPool({ pool: on.id, viewer })
  if (!read.ok) throw new Error(read.code)
  return read
}

async function entries(request: string) {
  return test.db.query<{ member_ref: string; kind: string; amount_kobo: number }>(
    `select e.member_ref, e.kind, e.amount_kobo from kitty.entries e
     join kitty.members m on m.pool_id = e.pool_id and m.member_ref = e.member_ref
     where e.request_id = $1 order by e.kind desc, m.seq`,
    [request],
  )
}

describe('paying a passed request', () => {
  it('pays it out from the holder’s account as soon as it passes', async () => {
    const request = await passed()
    expect(request).toMatchObject({ status: 'paid', failureReason: null })
    expect(request.paidAt).not.toBeNull()
    expect(payments.payoutCalls).toEqual([
      {
        key: `kitty_payout_${request.id}_1`,
        reference: `kitty_payout_${request.id}_1`,
        accountId: HOLDER,
        amountKobo: 450_000,
        narration: 'Beach house, Saturday',
      },
    ])
  })

  it('takes the amount and the fee out of the stakes, split by stake', async () => {
    const request = await passed()
    // Stakes 600,000 and 400,000: the spend splits 60/40, then the fee by
    // what's left of each (330,000 and 220,000), also 60/40.
    expect(await entries(request.id)).toEqual([
      { member_ref: 'bayo', kind: 'spend', amount_kobo: -270_000 },
      { member_ref: 'chi', kind: 'spend', amount_kobo: -180_000 },
      { member_ref: 'bayo', kind: 'payout_fee', amount_kobo: -3_000 },
      { member_ref: 'chi', kind: 'payout_fee', amount_kobo: -2_000 },
    ])
    const view = await seenBy()
    expect(view.balanceKobo).toBe(1_000_000 - 450_000 - FEE)
    expect(view.members.map((m) => [m.memberRef, m.stakeKobo])).toEqual([
      ['ada', 0],
      ['bayo', 327_000],
      ['chi', 218_000],
      ['dayo', 0],
      ['ebi', 0],
    ])
  })

  it('splits the same way as splitKobo, for any stakes and amount, and never takes a stake below zero', async () => {
    for (let round = 0; round < 15; round++) {
      const funding = Object.fromEntries(
        SQUAD.filter(() => rnd(0, 3) > 0).map((member) => [member, rnd(10_000, 2_000_000)]),
      )
      if (Object.keys(funding).length === 0) funding.bayo = 50_000
      const on = await newPool(funding)
      const stakes = SQUAD.map((member) => funding[member] ?? 0)
      const balance = stakes.reduce((a, b) => a + b, 0)
      const amount = rnd(1, balance - FEE)

      const request = await passed(amount, on)
      expect(request.status).toBe('paid')

      const spendParts = splitKobo(amount, stakes)
      const left = stakes.map((stake, i) => stake - spendParts[i]!)
      const feeParts = splitKobo(FEE, left)
      const expected = [
        ...SQUAD.map((member, i) => ({ member_ref: member, kind: 'spend', amount_kobo: -spendParts[i]! })),
        ...SQUAD.map((member, i) => ({ member_ref: member, kind: 'payout_fee', amount_kobo: -feeParts[i]! })),
      ].filter((entry) => entry.amount_kobo !== 0)
      expect(await entries(request.id)).toEqual(expected)

      const view = await seenBy('ada', on)
      expect(view.balanceKobo).toBe(balance - amount - FEE)
      for (const member of view.members) expect(member.stakeKobo).toBeGreaterThanOrEqual(0)
    }
  })

  it('frees the pool for the next request once paid', async () => {
    await passed(100_000)
    expect((await ask(100_000)).status).toBe('voting')
  })
})

describe('when the holder’s account doesn’t hold enough', () => {
  it('doesn’t try, spends no key, and pays once the money is there', async () => {
    payments.setAvailable(HOLDER, 450_000 + FEE - 1)
    const request = await passed()
    expect(request.status).toBe('passed')
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, noFunds: 1, paid: 0 })
    expect(payments.payoutCalls).toEqual([])
    expect(await entries(request.id)).toEqual([])

    payments.setAvailable(HOLDER, 450_000 + FEE)
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, paid: 1 })
    // The first key: no earlier attempt used one up.
    expect(payments.payoutCalls.map((call) => call.key)).toEqual([`kitty_payout_${request.id}_1`])
  })

  it('pays when someone reads the pool, too', async () => {
    payments.setAvailable(HOLDER, 0)
    const request = await passed()
    payments.setAvailable(HOLDER, 10_000_000)
    const view = await seenBy('dayo')
    expect(view.requests[0]).toMatchObject({ id: request.id, status: 'paid' })
  })
})

describe('a payout the provider hasn’t finished', () => {
  it('stays paying until the provider says paid, then settles once', async () => {
    payments.payoutsStartAs = 'pending'
    const request = await passed()
    expect(request.status).toBe('paying')
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, pending: 1 })
    expect(await entries(request.id)).toEqual([])

    const [payout] = payments.payoutsFor(request.id)
    payments.finishPayout(payout!.id, 'paid')
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, paid: 1 })
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 0 })
    expect(await entries(request.id)).toHaveLength(4)
    expect(payments.payoutCalls).toHaveLength(1)
  })
})

describe('when a payout call goes wrong', () => {
  it('replays the same key when the provider paid but the answer was lost, and pays once', async () => {
    payments.failNextPayout('afterPaying')
    const request = await passed()
    expect(request.status).toBe('paying')

    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, paid: 1 })
    const key = `kitty_payout_${request.id}_1`
    expect(payments.payoutCalls.map((call) => call.key)).toEqual([key, key])
    expect(payments.payoutsFor(request.id)).toHaveLength(1)
    expect(await entries(request.id)).toHaveLength(4)
  })

  it('replays the same key after an outage that did nothing', async () => {
    payments.failNextPayout('fail')
    const request = await passed()
    expect(request.status).toBe('paying')
    expect((await kitty.settle()).payouts).toMatchObject({ paid: 1 })
    expect(new Set(payments.payoutCalls.map((call) => call.key))).toEqual(new Set([`kitty_payout_${request.id}_1`]))
  })

  it('counts an outage in settle() as an error, not a failed attempt', async () => {
    payments.failNextPayout('fail')
    const request = await passed()
    payments.failNextPayout('fail')
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, errors: 1, failed: 0 })
    expect((await seenBy()).requests[0]).toMatchObject({ id: request.id, status: 'paid' })
  })

  it('never reuses a key the provider refused', async () => {
    payments.failNextPayout({ refuse: 'insufficient_balance' })
    const request = await passed()
    expect(request).toMatchObject({ status: 'passed', failureReason: 'insufficient_balance' })

    expect((await kitty.settle()).payouts).toMatchObject({ paid: 1 })
    expect(payments.payoutCalls.map((call) => call.key)).toEqual([
      `kitty_payout_${request.id}_1`,
      `kitty_payout_${request.id}_2`,
    ])
    expect((await seenBy()).requests[0]).toMatchObject({ status: 'paid', failureReason: null })
  })

  it('tries again when the provider fails a payout, and gives up after three', async () => {
    payments.payoutsStartAs = 'pending'
    const request = await passed()
    for (let attempt = 1; attempt <= 3; attempt++) {
      const [payout] = payments.payoutsFor(request.id).slice(-1)
      payments.finishPayout(payout!.id, 'failed', 'Account closed')
      const sweep = (await kitty.settle()).payouts
      if (attempt < 3) {
        expect(sweep, `attempt ${attempt}`).toMatchObject({ failed: 1 })
        // The next run starts a new attempt with a new key.
        expect((await kitty.settle()).payouts).toMatchObject({ pending: 1 })
      } else {
        expect(sweep).toMatchObject({ gaveUp: 1 })
      }
    }
    expect(payments.payoutsFor(request.id).map((p) => p.key)).toEqual(
      [1, 2, 3].map((n) => `kitty_payout_${request.id}_${n}`),
    )
    expect((await seenBy()).requests[0]).toMatchObject({ status: 'payout_failed', failureReason: 'Account closed' })
    expect(await entries(request.id)).toEqual([])
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 0 })
    // Nothing left the pool, and it's free for another request.
    expect((await seenBy()).balanceKobo).toBe(1_000_000)
    expect((await ask(100_000)).status).toBe('voting')
  })
})

describe('payout webhooks', () => {
  async function pendingPayout() {
    payments.payoutsStartAs = 'pending'
    const request = await passed()
    const [payout] = payments.payoutsFor(request.id)
    return { request, payout: payout! }
  }

  it('settles a payout the provider says is paid, after asking the provider', async () => {
    const { request, payout } = await pendingPayout()
    payments.finishPayout(payout.id, 'paid')
    const delivery = payments.webhook({
      kind: 'payout_paid',
      type: 'payout.paid',
      payoutId: payout.id,
      reference: payout.reference,
    })
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ ok: true, handled: true, retryLater: false })
    expect((await seenBy()).requests[0]).toMatchObject({ id: request.id, status: 'paid' })
    // A repeat delivery changes nothing.
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ ok: true, handled: true, retryLater: false })
    expect(await entries(request.id)).toHaveLength(4)
  })

  it('doesn’t take the payload’s word for it', async () => {
    const { request, payout } = await pendingPayout()
    const delivery = payments.webhook({
      kind: 'payout_paid',
      type: 'payout.paid',
      payoutId: payout.id,
      reference: null,
    })
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ ok: true, handled: true, retryLater: true })
    expect((await seenBy()).requests[0]).toMatchObject({ id: request.id, status: 'paying' })
  })

  it('records a failed payout, and leaves the next attempt to the sweep', async () => {
    const { request, payout } = await pendingPayout()
    payments.finishPayout(payout.id, 'failed', 'Account closed')
    const delivery = payments.webhook({
      kind: 'payout_failed',
      type: 'payout.failed',
      payoutId: payout.id,
      reference: payout.reference,
    })
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ ok: true, handled: true })
    expect(payments.payoutsFor(request.id)).toHaveLength(1)
    expect(await kitty.handleWebhook(delivery)).toMatchObject({ ok: true, handled: true })
    expect(payments.payoutsFor(request.id)).toHaveLength(1)
  })

  it('passes on payouts that aren’t kitty’s', async () => {
    const theirs = payments.webhook({
      kind: 'payout_paid',
      type: 'payout.paid',
      payoutId: 'pay_x',
      reference: 'order_9',
    })
    expect(await kitty.handleWebhook(theirs)).toMatchObject({ ok: true, handled: false })
    const unknown = payments.webhook({ kind: 'payout_paid', type: 'payout.paid', payoutId: 'pay_x', reference: null })
    expect(await kitty.handleWebhook(unknown)).toMatchObject({ ok: true, handled: false })
  })
})

describe('the ledger', () => {
  it('refuses a second spend for the same request and member', async () => {
    const request = await passed()
    await expect(
      test.db.query(
        "insert into kitty.entries (pool_id, member_ref, kind, amount_kobo, request_id) values ($1, 'bayo', 'spend', -1, $2)",
        [pool.id, request.id],
      ),
    ).rejects.toThrow()
  })
})
