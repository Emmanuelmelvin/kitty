import type { Payments } from '../../src/payments.js'

/**
 * A stand-in payment provider. Milestone 1 only asks whether the holder's
 * account is ready; every other call fails loudly so a test can't lean on
 * one by accident. Later milestones fill the rest in.
 */
export function fakePayments(options: { notReady?: string[] } = {}): Payments & { readyChecks: string[] } {
  const readyChecks: string[] = []
  const notYet = (name: string) => () => Promise.reject(new Error(`fakePayments.${name} isn’t built yet`))
  return {
    readyChecks,
    async accountReady(accountId) {
      readyChecks.push(accountId)
      return !(options.notReady ?? []).includes(accountId)
    },
    createCheckout: notYet('createCheckout'),
    getCheckout: notYet('getCheckout'),
    availableKobo: notYet('availableKobo'),
    payout: notYet('payout'),
    getPayout: notYet('getPayout'),
    transfer: notYet('transfer'),
    payoutFeeKobo: 5_000,
  }
}
