import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate, type Db } from '../src/db.js'
import { createKitty, type Kitty, type Pool } from '../src/engine.js'
import type { SpendRequest } from '../src/requests.js'
import { contribute } from './helpers/flows.js'
import { fakePayments, type FakePayments } from './helpers/payments.js'

// The races (AGENTS.md §9). PGlite runs one call at a time, so it can't show
// the row locks working: these need a real Postgres with many connections.
// Set KITTY_TEST_DATABASE_URL to a server where this user may create
// databases (CI does); each run makes its own throwaway database and drops it.
const serverUrl = process.env.KITTY_TEST_DATABASE_URL
const SQUAD = ['ada', 'bayo', 'chi', 'dayo', 'ebi']
const ROUNDS = 20

describe.skipIf(!serverUrl)('races, on a real Postgres', () => {
  const database = `kitty_race_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  let connections: pg.Pool
  let payments: FakePayments
  let kitty: Kitty
  let refs = 0

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: serverUrl })
    await admin.connect()
    await admin.query(`create database ${database}`)
    await admin.end()

    const url = new URL(serverUrl!)
    url.pathname = `/${database}`
    connections = new pg.Pool({ connectionString: url.toString(), max: 16 })
    const db: Db = { query: async (sql, params) => (await connections.query(sql, params)).rows }
    await migrate(db)
    payments = fakePayments()
    kitty = createKitty({ db, payments })
  }, 60_000)

  afterAll(async () => {
    await connections?.end()
    const admin = new pg.Client({ connectionString: serverUrl })
    await admin.connect()
    await admin.query(`drop database if exists ${database} with (force)`)
    await admin.end()
  }, 60_000)

  async function fundedPool(): Promise<Pool> {
    const created = await kitty.createPool({
      ref: `race:${++refs}`,
      holder: { memberRef: 'ada', accountId: 'acct_ada' },
      members: SQUAD,
    })
    if (!created.ok) throw new Error(created.code)
    await contribute(kitty, payments, created.pool.id, 'bayo', 1_000_000)
    return created.pool
  }

  async function ask(pool: Pool, by: string) {
    return kitty.requestSpend({
      pool: pool.id,
      by,
      amountKobo: 10_000,
      purpose: `From ${by}`,
      to: { kind: 'holder_bank' },
    })
  }

  async function opened(pool: Pool): Promise<SpendRequest> {
    const asked = await ask(pool, 'bayo')
    if (!asked.ok) throw new Error(asked.code)
    return asked.request
  }

  /** Everything that has left the pool, in kobo, from the ledger. */
  async function spent(pool: Pool): Promise<number> {
    const { rows } = await connections.query<{ out: string }>(
      "select coalesce(-sum(amount_kobo), 0) as out from kitty.entries where pool_id = $1 and kind in ('spend', 'payout_fee')",
      [pool.id],
    )
    return Number(rows[0]?.out ?? 0)
  }

  async function requestRows(pool: Pool) {
    const read = await kitty.getPool({ pool: pool.id, viewer: 'ada' })
    if (!read.ok) throw new Error(read.code)
    return read.requests
  }

  it('lets only one of two requests opened at once win', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const pool = await fundedPool()
      const results = await Promise.all([ask(pool, 'bayo'), ask(pool, 'chi')])
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'request_open' }])
      expect(await requestRows(pool)).toHaveLength(1)
    }
  }, 120_000)

  it('passes a request once, and pays it once, when two deciding votes land together', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const pool = await fundedPool()
      const request = await opened(pool)
      for (const member of ['chi', 'dayo']) await kitty.vote({ request: request.id, member, yes: true })
      // 3 of the 4 needed: each of these would pass it on its own.
      const results = await Promise.all([
        kitty.vote({ request: request.id, member: 'ebi', yes: true }),
        kitty.vote({ request: request.id, member: 'ada', yes: true }),
      ])
      // The winning vote passes it and pays it straight away.
      const won = results.filter((r) => r.ok && r.request.status === 'paid')
      expect(won).toHaveLength(1)
      expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'closed' }])
      expect(await requestRows(pool)).toMatchObject([{ status: 'paid', yes: 4, no: 0 }])
      expect(payments.payoutsFor(request.id)).toHaveLength(1)
      expect(await spent(pool)).toBe(10_000 + payments.payoutFeeKobo)
    }
  }, 120_000)

  it('gives one consistent result when a vote and a settle race at the deadline', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const pool = await fundedPool()
      const request = await opened(pool)
      await connections.query("update kitty.requests set closes_at = now() - interval '1 second' where id = $1", [
        request.id,
      ])
      const [, voted] = await Promise.all([
        kitty.settle(),
        kitty.vote({ request: request.id, member: 'chi', yes: false }),
      ])
      // The deadline has passed, so the vote is too late whichever comes first.
      expect(voted).toEqual({ ok: false, code: 'closed' })
      expect(await requestRows(pool)).toMatchObject([{ status: 'paid', yes: 5, no: 0 }])
      expect(payments.payoutsFor(request.id)).toHaveLength(1)
    }
  }, 120_000)

  it('pays once, and writes the ledger once, when every place that pays runs at once', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const pool = await fundedPool()
      payments.setAvailable('acct_ada', 0)
      const request = await opened(pool)
      for (const member of ['chi', 'dayo', 'ebi']) await kitty.vote({ request: request.id, member, yes: true })
      // Passed, but not paid: the holder's account was empty.
      expect(payments.payoutsFor(request.id)).toHaveLength(0)

      payments.setAvailable('acct_ada', 1_000_000)
      await Promise.all([
        kitty.settle(),
        kitty.settle(),
        kitty.getPool({ pool: pool.id, viewer: 'ada' }),
        kitty.getPool({ pool: pool.id, viewer: 'chi' }),
      ])
      await kitty.settle()
      expect(await requestRows(pool)).toMatchObject([{ status: 'paid' }])
      expect(payments.payoutsFor(request.id)).toHaveLength(1)
      expect(await spent(pool)).toBe(10_000 + payments.payoutFeeKobo)
    }
  }, 120_000)
  it('moves the money once, and writes the ledger once, when every place that pays an account runs at once', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const pool = await fundedPool()
      payments.setAvailable('acct_ada', 0)
      const asked = await kitty.requestSpend({
        pool: pool.id,
        by: 'bayo',
        amountKobo: 10_000,
        purpose: 'Boat hire',
        to: { kind: 'account', accountId: 'acct_tunde' },
      })
      if (!asked.ok) throw new Error(asked.code)
      for (const member of ['chi', 'dayo', 'ebi']) await kitty.vote({ request: asked.request.id, member, yes: true })
      // Passed, but not paid: the holder's account was empty.
      expect(payments.transfersFor(asked.request.id)).toHaveLength(0)

      payments.setAvailable('acct_ada', 1_000_000)
      await Promise.all([
        kitty.settle(),
        kitty.settle(),
        kitty.getPool({ pool: pool.id, viewer: 'ada' }),
        kitty.getPool({ pool: pool.id, viewer: 'chi' }),
      ])
      await kitty.settle()
      expect(await requestRows(pool)).toMatchObject([{ status: 'paid' }])
      // One out of the holder's account, one into the destination.
      expect(payments.transfersFor(asked.request.id)).toHaveLength(2)
      expect(await spent(pool)).toBe(10_000)
    }
  }, 120_000)
})
