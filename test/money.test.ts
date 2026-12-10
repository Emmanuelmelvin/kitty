import { describe, expect, it } from 'vitest'
import { nairaString, splitKobo, toKobo } from '../src/money.js'
import { randomInt, seededRandom } from './helpers/random.js'

describe('toKobo', () => {
  it('reads every way a driver returns bigint', () => {
    expect(toKobo(450_000)).toBe(450_000)
    expect(toKobo('450000')).toBe(450_000)
    expect(toKobo(' -250 ')).toBe(-250)
    expect(toKobo(450_000n)).toBe(450_000)
    expect(toKobo('0')).toBe(0)
    expect(Object.is(toKobo(-0), 0)).toBe(true)
  })

  it('refuses anything that isn’t whole, exact kobo', () => {
    for (const bad of [1.5, '1.50', '', 'abc', null, undefined, {}, Number.NaN, Infinity]) {
      expect(() => toKobo(bad), String(bad)).toThrow()
    }
    expect(() => toKobo('9007199254740993')).toThrow(RangeError)
    expect(() => toKobo(2n ** 60n)).toThrow(RangeError)
  })
})

describe('splitKobo', () => {
  it('splits evenly when it can', () => {
    expect(splitKobo(900, [1, 1, 1])).toEqual([300, 300, 300])
    expect(splitKobo(0, [5, 7])).toEqual([0, 0])
  })

  it('gives leftover kobo to the largest remainders, ties to the earliest', () => {
    expect(splitKobo(100, [1, 1, 1])).toEqual([34, 33, 33])
    expect(splitKobo(101, [1, 1, 1])).toEqual([34, 34, 33])
    // 10 by 1:2: exact parts 3.33 and 6.67, so the second gets the spare kobo.
    expect(splitKobo(10, [1, 2])).toEqual([3, 7])
  })

  it('follows the weights, and gives nothing to a zero weight', () => {
    expect(splitKobo(1_000, [0, 3, 1])).toEqual([0, 750, 250])
  })

  it('always adds up exactly, with every part within a kobo of its exact share', () => {
    const random = seededRandom(1)
    for (let run = 0; run < 2_000; run++) {
      const total = randomInt(random, 0, 1_000_000_000)
      const weights = Array.from({ length: randomInt(random, 1, 50) }, () => randomInt(random, 0, 500_000_000))
      if (!weights.some((weight) => weight > 0)) weights[0] = 1
      const parts = splitKobo(total, weights)
      const sum = weights.reduce((a, b) => a + b, 0)
      expect(parts.reduce((a, b) => a + b, 0)).toBe(total)
      parts.forEach((part, index) => {
        const exact = (total * weights[index]!) / sum
        expect(Math.abs(part - exact)).toBeLessThan(1.000001)
      })
    }
  })

  it('refuses a split it can’t make', () => {
    expect(() => splitKobo(-1, [1])).toThrow(RangeError)
    expect(() => splitKobo(1.5, [1])).toThrow(RangeError)
    expect(() => splitKobo(10, [])).toThrow(RangeError)
    expect(() => splitKobo(10, [0, 0])).toThrow(RangeError)
    expect(() => splitKobo(10, [1, -1])).toThrow(RangeError)
  })
})

describe('nairaString', () => {
  it('writes kobo as naira with two decimals', () => {
    expect(nairaString(450_000)).toBe('4500.00')
    expect(nairaString(5)).toBe('0.05')
    expect(nairaString(1_234_567)).toBe('12345.67')
    expect(nairaString(0)).toBe('0.00')
  })

  it('refuses negative or fractional kobo', () => {
    expect(() => nairaString(-1)).toThrow(RangeError)
    expect(() => nairaString(1.5)).toThrow(RangeError)
  })
})
