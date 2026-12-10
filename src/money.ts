// Money in kitty is always whole kobo, as plain integers. No floats.

/** ₦10,000,000: the most one contribution or spend can be. */
export const MAX_AMOUNT_KOBO = 1_000_000_000

/**
 * Reads an amount from the database. Drivers disagree on `bigint`: PGlite
 * gives a number, `pg` a string and postgres.js a string or a `BigInt`. This
 * takes all three and throws on anything that isn't a whole number of kobo
 * small enough to be exact. Never `Number()` a database value inline.
 */
export function toKobo(value: unknown): number {
  let kobo: number
  if (typeof value === 'number') kobo = value
  else if (typeof value === 'bigint') kobo = Number(value)
  else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) kobo = Number(value.trim())
  else throw new TypeError(`Expected an amount in kobo, got ${describe(value)}`)

  if (!Number.isSafeInteger(kobo) || (typeof value === 'bigint' && BigInt(kobo) !== value))
    throw new RangeError(`Amount ${String(value)} isn’t a whole number of kobo that fits exactly`)
  return Object.is(kobo, -0) ? 0 : kobo
}

/**
 * Splits `totalKobo` across `weights` by largest remainder, so the parts add
 * up to the total exactly. Ties go to the lowest index, so pass weights in
 * join order. Mirrors `kitty.split_kobo` in sql/0001_pools.sql.
 */
export function splitKobo(totalKobo: number, weights: readonly number[]): number[] {
  if (!Number.isSafeInteger(totalKobo) || totalKobo < 0)
    throw new RangeError(`The total must be 0 or more whole kobo, got ${totalKobo}`)
  if (weights.length === 0) throw new RangeError('There must be at least one weight')
  for (const weight of weights) {
    if (!Number.isSafeInteger(weight) || weight < 0)
      throw new RangeError(`Weights must be 0 or more whole numbers, got ${weight}`)
  }

  // BigInt, so total × weight can't lose precision.
  const total = BigInt(totalKobo)
  const big = weights.map(BigInt)
  const sum = big.reduce((a, b) => a + b, 0n)
  if (sum === 0n) throw new RangeError('The weights add up to 0')

  const parts = big.map((weight) => (total * weight) / sum)
  let left = total - parts.reduce((a, b) => a + b, 0n)
  const byRemainder = big
    .map((weight, index) => ({ index, remainder: (total * weight) % sum }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1))
  for (const { index } of byRemainder) {
    if (left === 0n) break
    parts[index]! += 1n
    left -= 1n
  }
  return parts.map(Number)
}

/** "4500.00": kobo as the decimal naira string payment providers such as Bachs take. */
export function nairaString(kobo: number): string {
  if (!Number.isSafeInteger(kobo) || kobo < 0) throw new RangeError(`Expected 0 or more whole kobo, got ${kobo}`)
  const naira = Math.trunc(kobo / 100)
  return `${naira}.${String(kobo % 100).padStart(2, '0')}`
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return `the string "${value.slice(0, 40)}"`
  return typeof value
}
