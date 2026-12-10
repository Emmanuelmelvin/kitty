import { randomUUID } from 'node:crypto'
import { PaymentRefused, type PaymentEvent, type Payments, type PayoutStatus } from '../../src/payments.js'

type CreateInput = Parameters<Payments['createCheckout']>[0]
type PayoutInput = Parameters<Payments['payout']>[0]

export type FakePayout = {
  id: string
  key: string
  reference: string
  accountId: string
  amountKobo: number
  status: PayoutStatus
  failureReason?: string
}

type FakeCheckout = {
  id: string
  url: string
  key: string
  status: 'open' | 'completed' | 'expired' | 'cancelled'
  amountKobo: number
  currency: string
  reference: string
  paymentId: string | null
}

export type FakePayments = Payments & {
  /** Every account id asked about, in order. */
  readyChecks: string[]
  /** Every createCheckout call, in order, retries included. */
  created: CreateInput[]
  checkouts: Map<string, FakeCheckout>
  /** How many times the engine asked about a checkout. */
  getCheckoutCalls: number
  setReady(accountId: string, ready: boolean): void
  /** The member pays at the provider. Overrides make the provider report something else. */
  pay(checkoutId: string, overrides?: Partial<Pick<FakeCheckout, 'amountKobo' | 'currency' | 'reference'>>): void
  expire(checkoutId: string): void
  /**
   * Makes the next createCheckout fail. With `afterCreating`, the provider
   * makes the checkout first and the answer is lost, as with a timeout.
   */
  failNextCreate(options?: { afterCreating?: boolean }): void
  /** A webhook delivery the fake's parseWebhook accepts (or, unsigned, refuses). */
  webhook(event: Partial<PaymentEvent>, options?: { signed?: boolean }): { rawBody: string; headers: Headers }
  /** The checkout made for a contribution, by its reference. */
  checkoutFor(contributionId: string): FakeCheckout
  /** Every payout call, in order, retries included. */
  payoutCalls: PayoutInput[]
  /** Payouts the provider actually made, one per key. */
  payouts: Map<string, FakePayout>
  /** How many times the engine asked an account's balance. */
  balanceChecks: number
  /** What `availableKobo` says for an account. Unset accounts hold plenty. */
  setAvailable(accountId: string, kobo: number): void
  /** What a new payout starts as. Default `paid`: the provider finished it at once. */
  payoutsStartAs: PayoutStatus
  /**
   * Makes the next payout call go wrong: `refuse` (the provider says no and
   * does nothing), `fail` (no answer, nothing done) or `afterPaying` (the
   * provider makes the payout and the answer is lost, as with a timeout).
   */
  failNextPayout(how: { refuse: string } | 'fail' | 'afterPaying'): void
  /** The provider finishes a pending payout. */
  finishPayout(payoutId: string, status: 'paid' | 'failed', failureReason?: string): void
  /** The payouts made for a request, oldest first. */
  payoutsFor(requestId: string): FakePayout[]
}

/** An in-memory payment provider that behaves like Bachs where kitty cares: idempotent keys, statuses, webhooks. */
export function fakePayments(options: { notReady?: string[] } = {}): FakePayments {
  const notReady = new Set(options.notReady ?? [])
  const checkouts = new Map<string, FakeCheckout>()
  const byKey = new Map<string, FakeCheckout>()
  let failNext: { afterCreating: boolean } | null = null
  let failPayout: { refuse: string } | 'fail' | 'afterPaying' | null = null
  const available = new Map<string, number>()
  const payoutsById = new Map<string, FakePayout>()
  let next = 0
  const notYet = (name: string) => () => Promise.reject(new Error(`fakePayments.${name} isn’t built yet`))
  const answer = (payout: FakePayout) => ({
    status: payout.status,
    ...(payout.failureReason ? { failureReason: payout.failureReason } : {}),
  })

  const fake: FakePayments = {
    readyChecks: [],
    created: [],
    checkouts,
    getCheckoutCalls: 0,
    payoutFeeKobo: 5_000,

    async accountReady(accountId) {
      fake.readyChecks.push(accountId)
      return !notReady.has(accountId)
    },

    async createCheckout(input) {
      fake.created.push(input)
      const failing = failNext
      failNext = null
      if (failing && !failing.afterCreating) throw new Error('fake provider: request failed')
      // Same key, same checkout: a retry never makes a second one.
      let checkout = byKey.get(input.key)
      if (!checkout) {
        const id = `chk_${++next}_${randomUUID().slice(0, 8)}`
        checkout = {
          id,
          url: `https://pay.example/${id}`,
          key: input.key,
          status: 'open',
          amountKobo: input.amountKobo,
          currency: 'NGN',
          reference: input.reference,
          paymentId: null,
        }
        checkouts.set(id, checkout)
        byKey.set(input.key, checkout)
      }
      if (failing) throw new Error('fake provider: timed out after creating the checkout')
      return { checkoutId: checkout.id, checkoutUrl: checkout.url }
    },

    async getCheckout(checkoutId) {
      fake.getCheckoutCalls++
      const checkout = checkouts.get(checkoutId)
      if (!checkout) throw new Error(`fake provider: no checkout ${checkoutId}`)
      return {
        status: checkout.status,
        amountKobo: checkout.amountKobo,
        currency: checkout.currency,
        reference: checkout.reference,
        paymentId: checkout.paymentId,
      }
    },

    parseWebhook(rawBody, headers) {
      if (headers.get('x-fake-signature') !== 'valid') return { ok: false, code: 'bad_signature' }
      try {
        return { ok: true, event: JSON.parse(rawBody) as PaymentEvent }
      } catch {
        return { ok: false, code: 'bad_json' }
      }
    },

    setReady(accountId, ready) {
      if (ready) notReady.delete(accountId)
      else notReady.add(accountId)
    },

    pay(checkoutId, overrides = {}) {
      const checkout = checkouts.get(checkoutId)
      if (!checkout) throw new Error(`fake provider: no checkout ${checkoutId}`)
      Object.assign(checkout, { status: 'completed', paymentId: `ch_${checkoutId}` }, overrides)
    },

    expire(checkoutId) {
      const checkout = checkouts.get(checkoutId)
      if (!checkout) throw new Error(`fake provider: no checkout ${checkoutId}`)
      checkout.status = 'expired'
    },

    failNextCreate(options = {}) {
      failNext = { afterCreating: options.afterCreating ?? false }
    },

    webhook(event, options = {}) {
      const body: PaymentEvent = {
        id: 'evt_1',
        kind: 'checkout_paid',
        type: 'checkout.completed',
        checkoutId: null,
        payoutId: null,
        reference: null,
        ...event,
      }
      return {
        rawBody: JSON.stringify(body),
        headers: new Headers(options.signed === false ? {} : { 'x-fake-signature': 'valid' }),
      }
    },

    checkoutFor(contributionId) {
      const found = [...checkouts.values()].find((checkout) => checkout.reference === `kitty_${contributionId}`)
      if (!found) throw new Error(`fake provider: no checkout for contribution ${contributionId}`)
      return found
    },

    payoutCalls: [],
    payouts: new Map(),
    balanceChecks: 0,
    payoutsStartAs: 'paid',

    async availableKobo(accountId) {
      fake.balanceChecks++
      return available.get(accountId) ?? 1_000_000_000_000
    },

    async payout(input) {
      fake.payoutCalls.push(input)
      const failing = failPayout
      failPayout = null
      if (failing && typeof failing === 'object') throw new PaymentRefused(failing.refuse)
      if (failing === 'fail') throw new Error('fake provider: payout request failed')
      // Same key, same payout: a retry never pays twice.
      let payout = fake.payouts.get(input.key)
      if (!payout) {
        payout = {
          id: `pay_${++next}_${randomUUID().slice(0, 8)}`,
          key: input.key,
          reference: input.reference,
          accountId: input.accountId,
          amountKobo: input.amountKobo,
          status: fake.payoutsStartAs,
        }
        fake.payouts.set(input.key, payout)
        payoutsById.set(payout.id, payout)
      }
      if (failing === 'afterPaying') throw new Error('fake provider: timed out after making the payout')
      return { payoutId: payout.id, ...answer(payout) }
    },

    async getPayout(accountId, payoutId) {
      const payout = payoutsById.get(payoutId)
      if (!payout || payout.accountId !== accountId) throw new Error(`fake provider: no payout ${payoutId}`)
      return answer(payout)
    },

    setAvailable(accountId, kobo) {
      available.set(accountId, kobo)
    },

    failNextPayout(how) {
      failPayout = how
    },

    finishPayout(payoutId, status, failureReason) {
      const payout = payoutsById.get(payoutId)
      if (!payout) throw new Error(`fake provider: no payout ${payoutId}`)
      payout.status = status
      if (failureReason) payout.failureReason = failureReason
    },

    payoutsFor(requestId) {
      return [...fake.payouts.values()].filter((payout) => payout.key.startsWith(`kitty_payout_${requestId}_`))
    },

    transfer: notYet('transfer'),
  }
  return fake
}
