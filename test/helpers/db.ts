import { PGlite } from '@electric-sql/pglite'
import { migrate, type Db } from '../../src/db.js'

export type TestDb = { db: Db; pg: PGlite; close: () => Promise<void> }

/**
 * A fresh, empty Postgres for one test, running in-process through PGlite:
 * no Docker, no server, gone when the test closes it.
 *
 * PGlite is a single connection, so it runs calls one after another. That is
 * fine for every rule except the race tests (AGENTS.md §9), which need a real
 * Postgres with several connections to prove the row locks.
 */
export async function createTestDb(): Promise<TestDb> {
  const pg = await PGlite.create()
  const db: Db = {
    async query<T>(sql: string, params?: unknown[]) {
      // Without parameters, several statements may come at once (a migration
      // file): `exec` runs them through the simple query protocol, like `pg`.
      if (!params || params.length === 0) {
        const results = await pg.exec(sql)
        return (results.at(-1)?.rows ?? []) as T[]
      }
      return (await pg.query<T>(sql, params)).rows
    },
  }
  return { db, pg, close: () => pg.close() }
}

/** A fresh database with every kitty migration applied. */
export async function createMigratedDb(): Promise<TestDb> {
  const test = await createTestDb()
  await migrate(test.db)
  return test
}
