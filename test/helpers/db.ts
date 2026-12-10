import { PGlite } from '@electric-sql/pglite'
import type { Db } from '../../src/db.js'

/**
 * A fresh, empty Postgres for one test, running in-process through PGlite:
 * no Docker, no server, gone when the test closes it.
 *
 * PGlite is a single connection, so it runs calls one after another. That is
 * fine for every rule except the race tests (AGENTS.md §9), which need a real
 * Postgres with several connections to prove the row locks.
 */
export async function createTestDb(): Promise<{ db: Db; pg: PGlite; close: () => Promise<void> }> {
  const pg = await PGlite.create()
  const db: Db = {
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await pg.query<T>(sql, params)
      return result.rows
    },
  }
  return { db, pg, close: () => pg.close() }
}
