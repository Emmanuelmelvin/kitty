import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createKitty, type Kitty, type Pool } from '../src/engine.js'
import type { SpendRequest } from '../src/requests.js'
import { createMigratedDb, type TestDb } from './helpers/db.js'
import { contribute } from './helpers/flows.js'
import { fakePayments, type FakePayments } from './helpers/payments.js'

const SQUAD = ['ada', 'bayo', 'chi', 'dayo', 'ebi']
const HOLDER = 'acct_ada'
const TUNDE = 'acct_tunde'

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
  const created = await kitty.createPool({
    ref: `transfers:${++refs}`,
    holder: { memberRef: 'ada', accountId: HOLDER },
    members: SQUAD,
  })
  if (!created.ok) throw new Error(created.code)
  pool = created.pool
  await contribute(kitty, payments, pool.id, 'bayo', 600_000)
  await contribute(kitty, payments, pool.id, 'chi', 400_000)
})

async function ask(amountKobo = 450_000, accountId = TUNDE) {
  return kitty.requestSpend({
    pool: pool.id,
    by: 'bayo',
    amountKobo,
    purpose: 'Boat hire, Saturday',
    to: { kind: 'account', accountId },
  })
}

/** Opens a request to pay Tunde and votes it through; the last vote also tries to pay it. */
async function passed(amountKobo = 450_000): Promise<SpendRequest> {
  const asked = await ask(amountKobo)
  if (!asked.ok) throw new Error(`requestSpend refused: ${asked.code}`)
  let last = asked.request
  for (const member of ['chi', 'dayo', 'ebi']) {
    const voted = await kitty.vote({ request: asked.request.id, member, yes: true })
    if (!voted.ok) throw new Error(`vote refused: ${voted.code}`)
    last = voted.request
  }
  return last
}

async function entries(request: string) {
  return test.db.query<{ member_ref: string; kind: string; amount_kobo: number }>(
    `select e.member_ref, e.kind, e.amount_kobo from kitty.entries e
     join kitty.members m on m.pool_id = e.pool_id and m.member_ref = e.member_ref
     where e.request_id = $1 order by e.kind desc, m.seq`,
    [request],
  )
}

async function balance() {
  const read = await kitty.getPool({ pool: pool.id, viewer: 'ada' })
  if (!read.ok) throw new Error(read.code)
  return read.balanceKobo
}

const keys = (request: string) => payments.transferCalls.map((call) => call.key.replace(`_${request}_`, '_<id>_'))

describe('asking to pay another account', () => {
  it('opens with the destination and no fee (Bachs lists none on transfers)', async () => {
    const asked = await ask()
    expect(asked).toMatchObject({
      ok: true,
      request: { status: 'voting', feeKobo: 0, destination: { kind: 'account', accountId: TUNDE } },
    })
  })

  it('refuses a destination that can’t receive transfers, before anyone votes', async () => {
    payments.setCanReceive(TUNDE, false)
    expect(await ask()).toEqual({ ok: false, code: 'destination_not_ready' })
  })

  it('keeps only kind and accountId, whatever else comes with them', async () => {
    const asked = await kitty.requestSpend({
      pool: pool.id,
      by: 'bayo',
      amountKobo: 10_000,
      purpose: 'Snacks',
      to: { kind: 'account', accountId: TUNDE, note: 'x' } as unknown as { kind: 'account'; accountId: string },
    })
    expect(asked.ok && asked.request.destination).toEqual({ kind: 'account', accountId: TUNDE })
  })

  it('can spend the whole balance, with no fee set aside', async () => {
    expect((await ask(1_000_000)).ok).toBe(true)
  })
})

describe('paying a passed request into another account', () => {
  it('moves it out of the holder’s account, then on to the destination, as soon as it passes', async () => {
    const request = await passed()
    expect(request).toMatchObject({ status: 'paid', failureReason: null })
    expect(request.paidAt).not.toBeNull()
    expect(payments.transferCalls).toEqual([
      {
        key: `kitty_transfer_${request.id}_out_1`,
        fromAccountId: HOLDER,
        toAccountId: 'platform',
        amountKobo: 450_000,
        description: 'Boat hire, Saturday',
      },
      {
        key: `kitty_transfer_${request.id}_in_1`,
        fromAccountId: 'platform',
        toAccountId: TUNDE,
        amountKobo: 450_000,
        description: 'Boat hire, Saturday',
      },
    ])
    expect(payments.movedKobo(TUNDE)).toBe(450_000)
    expect(payments.movedKobo('platform')).toBe(0)
    expect(payments.payoutCalls).toEqual([])
  })

  it('takes the amount out of the stakes, split by stake, with no fee', async () => {
    const request = await passed()
    expect(await entries(request.id)).toEqual([
      { member_ref: 'bayo', kind: 'spend', amount_kobo: -270_000 },
      { member_ref: 'chi', kind: 'spend', amount_kobo: -180_000 },
    ])
    expect(await balance()).toBe(550_000)
  })

  it('changes nothing when settled again', async () => {
    const request = await passed()
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 0 })
    expect(payments.transferCalls).toHaveLength(2)
    expect(await entries(request.id)).toHaveLength(2)
  })

  it('frees the pool for the next request once paid', async () => {
    await passed(100_000)
    expect((await ask(100_000)).ok).toBe(true)
  })
})

describe('when the holder’s account doesn’t hold enough', () => {
  it('doesn’t try, spends no key, and pays once the money is there', async () => {
    payments.setAvailable(HOLDER, 449_999)
    const request = await passed()
    expect(request.status).toBe('passed')
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, noFunds: 1 })
    expect(payments.transferCalls).toEqual([])

    payments.setAvailable(HOLDER, 450_000)
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, paid: 1 })
    expect(keys(request.id)).toEqual(['kitty_transfer_<id>_out_1', 'kitty_transfer_<id>_in_1'])
  })
})

describe('the transfer out of the holder’s account', () => {
  it('refused: nothing moved, tried again next run with a new key', async () => {
    payments.failNextTransfers({ refuse: 'payouts_paused' })
    const request = await passed()
    expect(request).toMatchObject({ status: 'passed', failureReason: 'payouts_paused' })

    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, paid: 1 })
    expect(keys(request.id)).toEqual([
      'kitty_transfer_<id>_out_1',
      'kitty_transfer_<id>_out_2',
      'kitty_transfer_<id>_in_1',
    ])
    expect(payments.movedKobo(TUNDE)).toBe(450_000)
  })

  it('refused three times: payout_failed, nothing moved, nothing gone from the pool', async () => {
    payments.failNextTransfers({ refuse: 'forbidden' }, { refuse: 'forbidden' }, { refuse: 'forbidden' })
    const request = await passed()
    await kitty.settle()
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, gaveUp: 1 })
    const read = await kitty.getPool({ pool: pool.id, viewer: 'ada' })
    expect(read.ok && read.requests.find((r) => r.id === request.id)).toMatchObject({
      status: 'payout_failed',
      failureReason: 'forbidden',
    })
    expect(payments.transfers.size).toBe(0)
    expect(await balance()).toBe(1_000_000)
    expect((await ask(100_000)).ok).toBe(true)
  })

  it('done but its answer lost: the next run replays the same key and moves the money once', async () => {
    payments.failNextTransfers('afterSending')
    const request = await passed()
    expect(request.status).toBe('paying')
    expect(payments.transfers.size).toBe(1)

    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, paid: 1 })
    expect(keys(request.id)).toEqual([
      'kitty_transfer_<id>_out_1',
      'kitty_transfer_<id>_out_1',
      'kitty_transfer_<id>_in_1',
    ])
    expect(payments.movedKobo(HOLDER)).toBe(-450_000)
    expect(payments.movedKobo(TUNDE)).toBe(450_000)
  })
})

describe('the transfer into the destination', () => {
  it('refused: the money waits in the platform’s balance and is tried again next run with a new key', async () => {
    payments.failNextTransfers('ok', { refuse: 'forbidden' })
    const request = await passed()
    expect(request).toMatchObject({ status: 'paying', failureReason: 'forbidden', paidAt: null })
    expect(payments.movedKobo('platform')).toBe(450_000)
    expect(await entries(request.id)).toEqual([])

    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, paid: 1 })
    expect(keys(request.id)).toEqual([
      'kitty_transfer_<id>_out_1',
      'kitty_transfer_<id>_in_1',
      'kitty_transfer_<id>_in_2',
    ])
    expect(payments.movedKobo('platform')).toBe(0)
    expect(payments.movedKobo(TUNDE)).toBe(450_000)
    expect(await entries(request.id)).toHaveLength(2)
  })

  it('done but its answer lost: replayed with the same key, paid once', async () => {
    payments.failNextTransfers('ok', 'afterSending')
    const request = await passed()
    expect(request.status).toBe('paying')
    expect(payments.movedKobo(TUNDE)).toBe(450_000)

    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, paid: 1 })
    expect(keys(request.id)).toEqual([
      'kitty_transfer_<id>_out_1',
      'kitty_transfer_<id>_in_1',
      'kitty_transfer_<id>_in_1',
    ])
    expect(payments.transfersFor(request.id)).toHaveLength(2)
    expect(payments.movedKobo(TUNDE)).toBe(450_000)
  })

  it('no answer at all: tried again with the same key, which isn’t counted as a refusal', async () => {
    payments.failNextTransfers('ok', 'fail', 'fail', 'fail', 'fail')
    const request = await passed()
    for (let run = 0; run < 4; run++) await kitty.settle()
    expect(keys(request.id)).toEqual([
      'kitty_transfer_<id>_out_1',
      'kitty_transfer_<id>_in_1',
      'kitty_transfer_<id>_in_1',
      'kitty_transfer_<id>_in_1',
      'kitty_transfer_<id>_in_1',
      'kitty_transfer_<id>_in_1',
    ])
    const read = await kitty.getPool({ pool: pool.id, viewer: 'ada' })
    expect(read.ok && read.requests[0]).toMatchObject({ status: 'paid' })
  })

  it('refused three times: the money goes straight back to the holder, and the request ends payout_failed', async () => {
    const asked = await ask()
    if (!asked.ok) throw new Error(asked.code)
    // Tunde's account is switched off after the request opened.
    payments.setCanReceive(TUNDE, false)
    for (const member of ['chi', 'dayo', 'ebi']) await kitty.vote({ request: asked.request.id, member, yes: true })
    const id = asked.request.id
    expect(keys(id)).toEqual(['kitty_transfer_<id>_out_1', 'kitty_transfer_<id>_in_1'])

    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, failed: 1 })
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, gaveUp: 1 })
    expect(keys(id)).toEqual([
      'kitty_transfer_<id>_out_1',
      'kitty_transfer_<id>_in_1',
      'kitty_transfer_<id>_in_2',
      'kitty_transfer_<id>_in_3',
      'kitty_transfer_<id>_back_1',
    ])
    expect(payments.transfersFor(id).at(-1)).toMatchObject({ fromAccountId: 'platform', toAccountId: HOLDER })
    expect(payments.movedKobo('platform')).toBe(0)
    expect(payments.movedKobo(HOLDER)).toBe(0)

    const read = await kitty.getPool({ pool: pool.id, viewer: 'ada' })
    expect(read.ok && read.requests.find((r) => r.id === id)).toMatchObject({
      status: 'payout_failed',
      failureReason: 'forbidden',
      paidAt: null,
    })
    expect(await entries(id)).toEqual([])
    expect(await balance()).toBe(1_000_000)
    // Settled for good: nothing more is sent, and the pool is free.
    await kitty.settle()
    expect(payments.transfersFor(id)).toHaveLength(2)
    payments.setCanReceive(TUNDE, true)
    expect((await ask(100_000)).ok).toBe(true)
  })

  it('keeps trying to send it back, with a new key each time, until it goes through', async () => {
    const asked = await ask()
    if (!asked.ok) throw new Error(asked.code)
    payments.setCanReceive(TUNDE, false)
    for (const member of ['chi', 'dayo', 'ebi']) await kitty.vote({ request: asked.request.id, member, yes: true })
    const id = asked.request.id
    await kitty.settle() // in_2, refused
    payments.failNextTransfers('ok', { refuse: 'organization_in_debt' }, { refuse: 'organization_in_debt' })
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, failed: 1 }) // in_3, then back_1 refused
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, failed: 1 }) // back_2 refused
    expect(payments.movedKobo('platform')).toBe(450_000)
    expect((await kitty.settle()).payouts).toMatchObject({ checked: 1, gaveUp: 1 }) // back_3
    expect(keys(id).slice(-3)).toEqual([
      'kitty_transfer_<id>_back_1',
      'kitty_transfer_<id>_back_2',
      'kitty_transfer_<id>_back_3',
    ])
    expect(payments.movedKobo('platform')).toBe(0)
    expect(await balance()).toBe(1_000_000)
  })
})

describe('the requests table', () => {
  it('won’t let a transfer request be marked paid without the transfer in', async () => {
    const asked = await ask()
    if (!asked.ok) throw new Error(asked.code)
    await expect(
      test.db.query(
        `update kitty.requests set status = 'paid', paid_at = now(), settled_at = now(), yes = 1, no = 0
                     where id = $1`,
        [asked.request.id],
      ),
    ).rejects.toThrow('requests_paid_by_transfer')
  })
})

describe('two runs paying at once', () => {
  it('counts a transfer in that went through as paid, even from a try another run saw refused', async () => {
    payments.failNextTransfers('ok', { refuse: 'forbidden' })
    const request = await passed()
    expect(request.status).toBe('paying')
    // Another run's in_1 reached the destination after this run recorded its refusal.
    const [row] = await test.db.query<{ state: { status: string; transfer_id: string } }>(
      `select kitty.record_transfer($1, 'in', 1, 'tr_late', null) as state`,
      [request.id],
    )
    expect(row?.state).toMatchObject({ status: 'paid', transfer_id: 'tr_late' })
    expect(await entries(request.id)).toHaveLength(2)
  })
})
