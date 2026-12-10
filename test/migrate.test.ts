import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyMigrations, listMigrations, migrate } from '../src/db.js'
import { splitKobo, toKobo } from '../src/money.js'
import { createMigratedDb, createTestDb, type TestDb } from './helpers/db.js'
import { randomInt, seededRandom } from './helpers/random.js'

/** Runs `use` against a database of its own, for tests that need it empty or break it. */
async function withOwnDb(use: (test: TestDb) => Promise<void>, migrated = false) {
  const test = migrated ? await createMigratedDb() : await createTestDb()
  try {
    await use(test)
  } finally {
    await test.close()
  }
}

describe('migrate', () => {
  it('applies every file once, and records each', () =>
    withOwnDb(async ({ db }) => {
      const files = (await listMigrations()).map((migration) => migration.name)
      expect(files[0]).toBe('0001_pools')
      expect(await migrate(db)).toEqual({ applied: files })
      expect(await migrate(db)).toEqual({ applied: [] })
      const recorded = await db.query<{ name: string }>('select name from kitty.migrations order by name')
      expect(recorded.map((row) => row.name)).toEqual(files)
    }))

  it('skips files already run by hand', () =>
    withOwnDb(async ({ db }) => {
      const [first] = await listMigrations()
      await db.query(first!.sql)
      expect((await migrate(db)).applied).not.toContain('0001_pools')
    }))

  it('applies nothing from a file that fails part way', () =>
    withOwnDb(async ({ db }) => {
      await expect(
        applyMigrations(db, [
          {
            name: '0001_broken',
            sql: 'create schema kitty; create table kitty.half (id int); select 1 / 0; insert into kitty.half values (1);',
          },
        ]),
      ).rejects.toThrow('0001_broken failed, and nothing from it was applied')
      const [row] = await db.query<{ present: boolean }>("select to_regnamespace('kitty') is not null as present")
      expect(row?.present).toBe(false)
    }))

  it('shuts out PUBLIC and Supabase’s API roles', () =>
    withOwnDb(async ({ db }) => {
      // The roles exist before migrating, as they do on Supabase.
      await db.query('create role anon; create role authenticated; create role service_role;')
      await migrate(db)
      for (const role of ['public', 'anon', 'authenticated', 'service_role']) {
        const [access] = await db.query<{ schema: boolean; table: boolean; fn: boolean }>(
          `select
             has_schema_privilege($1, 'kitty', 'usage') as schema,
             has_table_privilege($1, 'kitty.entries', 'select') as table,
             has_function_privilege($1, 'kitty.pool_view(uuid, text)', 'execute') as fn`,
          [role],
        )
        expect(access, role).toEqual({ schema: false, table: false, fn: false })
      }
    }))
})

// The rest only read, or write rows of their own, so they share one database:
// booting Postgres is the slow part.
describe('the migrated schema', () => {
  let test: TestDb

  beforeAll(async () => {
    test = await createMigratedDb()
  })

  afterAll(async () => {
    await test.close()
  })

  it('runs on Postgres 15 or later', async () => {
    const [row] = await test.db.query<{ version: number }>(
      "select current_setting('server_version_num')::int as version",
    )
    expect(row?.version).toBeGreaterThanOrEqual(150000)
  })

  it('needs toKobo, because drivers return bigint differently', async () => {
    // PGlite gives a number here; `pg` would give the string '1000000000000'.
    const [row] = await test.db.query<{ amount: unknown }>('select 1000000000000::bigint as amount')
    expect(typeof row?.amount).toBe('number')
    expect(toKobo(row?.amount)).toBe(1_000_000_000_000)
  })

  it('refuses a migration file that doesn’t record itself', async () => {
    await expect(applyMigrations(test.db, [{ name: '0099_forgetful', sql: 'select 1;' }])).rejects.toThrow(
      'didn’t record itself',
    )
  })

  it('turns on row level security for every table', async () => {
    const tables = await test.db.query<{ name: string; rls: boolean }>(
      "select relname as name, relrowsecurity as rls from pg_class where relnamespace = 'kitty'::regnamespace and relkind = 'r'",
    )
    expect(tables.map((table) => table.name).sort()).toEqual([
      'contributions',
      'entries',
      'leave_parts',
      'members',
      'migrations',
      'pools',
      'request_voters',
      'requests',
      'votes',
    ])
    for (const table of tables) expect(table, table.name).toMatchObject({ rls: true })
  })

  it('never lets a ledger entry be changed or removed', async () => {
    const [pool] = await test.db.query<{ id: string }>(
      "select kitty.create_pool('ledger-test', 'ada', 'acct_1', array['ada', 'bayo'], 0.8, 24, 'yes', 10000, 0, 'refund') as id",
    )
    await test.db.query(
      "insert into kitty.entries (pool_id, member_ref, kind, amount_kobo) values ($1, 'ada', 'reversal', 500)",
      [pool!.id],
    )
    for (const sql of [
      'update kitty.entries set amount_kobo = 1',
      'delete from kitty.entries',
      'truncate kitty.entries cascade',
      'truncate kitty.pools cascade',
    ]) {
      await expect(test.db.query(sql), sql).rejects.toThrow('append-only')
    }
    const [count] = await test.db.query<{ n: number }>('select count(*)::int as n from kitty.entries')
    expect(count?.n).toBe(1)
  })

  it('refuses a ledger entry for someone who isn’t in the pool', async () => {
    const [pool] = await test.db.query<{ id: string }>(
      "select kitty.create_pool('stranger-test', 'ada', 'acct_1', array['ada', 'bayo'], 0.8, 24, 'yes', 10000, 0, 'refund') as id",
    )
    await expect(
      test.db.query(
        "insert into kitty.entries (pool_id, member_ref, kind, amount_kobo) values ($1, 'stranger', 'reversal', 500)",
        [pool!.id],
      ),
    ).rejects.toThrow('foreign key')
  })

  it('splits money the same way as splitKobo in TypeScript', async () => {
    const random = seededRandom(2)
    for (let run = 0; run < 300; run++) {
      const total = randomInt(random, 0, 1_000_000_000)
      const weights = Array.from({ length: randomInt(random, 1, 20) }, () =>
        // Plenty of equal weights, so the earliest-index rule is tested too.
        random() < 0.3 ? 7 : randomInt(random, 0, 1_000_000_000_000),
      )
      if (!weights.some((weight) => weight > 0)) weights[0] = 1
      const [row] = await test.db.query<{ parts: unknown[] }>('select kitty.split_kobo($1, $2::bigint[]) as parts', [
        total,
        weights,
      ])
      expect(row?.parts.map(toKobo), `${total} by ${weights.join(',')}`).toEqual(splitKobo(total, weights))
    }
  })

  it('refuses a split it can’t make', async () => {
    for (const [total, weights] of [
      [-1, [1]],
      [10, []],
      [10, [0, 0]],
      [10, [1, -1]],
    ] as const) {
      await expect(test.db.query('select kitty.split_kobo($1, $2::bigint[])', [total, weights])).rejects.toThrow(
        'split_kobo',
      )
    }
  })
})
