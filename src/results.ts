/**
 * What every kitty function returns: `{ ok: true, … }`, or a refusal with a
 * `snake_case` code from that function's own list for the app to explain.
 * Bugs and outages throw instead.
 */
export type Result<T extends object = object, Code extends string = string> =
  ({ ok: true } & T) | { ok: false; code: Code }

/** The SQLSTATE kitty's SQL functions raise a refusal with (see `kitty.refuse`). */
const REFUSAL_STATE = 'KT001'

/**
 * Runs a database call and turns a refusal from one of kitty's SQL functions
 * into `{ ok: false, code }`. Only the codes listed count; a refusal with
 * any other code means the SQL and the TypeScript disagree, which is a bug,
 * so it's thrown.
 */
export async function refusable<T, Code extends string>(
  codes: readonly Code[],
  run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: Code }> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    const code = refusalCode(error)
    if (code !== null && (codes as readonly string[]).includes(code)) return { ok: false, code: code as Code }
    throw error
  }
}

/** The refusal code in a database error, or null when it isn't one. */
function refusalCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const { code, message } = error as { code?: unknown; message?: unknown }
  return code === REFUSAL_STATE && typeof message === 'string' ? message : null
}
