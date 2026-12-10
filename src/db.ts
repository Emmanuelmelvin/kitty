import { readdir, readFile } from 'node:fs/promises'

/**
 * The one thing kitty needs from the app's database: run a statement with
 * positional parameters (`$1`, `$2` …) and get the rows back. `pg`,
 * `postgres.js` and PGlite all fit in a line or two.
 *
 * Called **without** parameters, it must also accept several statements
 * separated by semicolons and run them as one implicit transaction (Postgres's
 * simple query protocol): that's how `migrate` applies a file. `pg`'s
 * `query(text)` does this already; with PGlite, use `exec`; with postgres.js,
 * `unsafe(text)`.
 *
 * Every state change in kitty is a single call to one SQL function, so the
 * adapter never has to manage transactions.
 */
export type Db = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
}

/** One migration file from `sql/`, named without its extension (`0001_pools`). */
export type Migration = { name: string; sql: string }

// `sql/` sits beside `src/` and `dist/`, so this works from both.
const SQL_DIR = new URL('../sql/', import.meta.url)

/** Every migration kitty ships, in the order they run. */
export async function listMigrations(): Promise<Migration[]> {
  const files = (await readdir(SQL_DIR)).filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file)).sort()
  return Promise.all(
    files.map(async (file) => ({
      name: file.slice(0, -'.sql'.length),
      sql: await readFile(new URL(file, SQL_DIR), 'utf8'),
    })),
  )
}

/**
 * Brings kitty's schema in the app's database up to date. Safe to run on
 * every deploy: files already applied (by this or by hand) are skipped. Run
 * it from one place at a time, such as a deploy step, not from every server
 * as it starts.
 */
export async function migrate(db: Db): Promise<{ applied: string[] }> {
  return applyMigrations(db, await listMigrations())
}

/** @internal `migrate` with the list given, so tests can try a broken file. */
export async function applyMigrations(db: Db, migrations: Migration[]): Promise<{ applied: string[] }> {
  const [table] = await db.query<{ present: boolean }>("select to_regclass('kitty.migrations') is not null as present")
  const done = new Set(
    table?.present
      ? (await db.query<{ name: string }>('select name from kitty.migrations')).map((row) => row.name)
      : [],
  )

  const applied: string[] = []
  for (const migration of migrations) {
    if (done.has(migration.name)) continue
    try {
      // One simple query, so the whole file is one transaction.
      await db.query(migration.sql)
    } catch (cause) {
      throw new Error(`kitty migration ${migration.name} failed, and nothing from it was applied`, { cause })
    }
    // Each file records itself, so running by hand and running migrate agree.
    const recorded = await db.query('select 1 from kitty.migrations where name = $1', [migration.name])
    if (recorded.length === 0) throw new Error(`kitty migration ${migration.name} ran but didn’t record itself`)
    applied.push(migration.name)
  }
  return { applied }
}
