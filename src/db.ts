/**
 * The one thing kitty needs from the app's database: run a statement with
 * positional parameters (`$1`, `$2` …) and get the rows back. `pg`,
 * `postgres.js` and PGlite all fit in a line or two.
 *
 * Every state change in kitty is a single call to one SQL function, so the
 * adapter never has to manage transactions.
 */
export type Db = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
}
