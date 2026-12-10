import { randomUUID } from 'node:crypto'
import { PaymentRefused, type PaymentEvent, type Payments, type PayoutStatus } from '../../src/payments.js'

type CreateInput = Parameters<Payments['createCheckout']>[0]
type PayoutInput = Parameters<Payments['payout']>[0]
type TransferInput = Parameters<Payments['transfer']>[0]
type RefundInput = Parameters<Payments['refund']>[0]

export type FakeRefund = {
  id: string
  key: string
  paymentId: string
  amountKobo: number
  status: PayoutStatus
  failureReason?: string
}

/** How a refund call goes: as usual, refused, no answer and nothing done, or done with the answer lost. */
export type RefundTrouble = 'ok' | { refuse: string } | 'fail' | 'afterRefunding'

export type FakeTransfer = {
  id: string
  key: string
  fromAccountId: string
  toAccountId: string
  amountKobo: number
}

/**
 * How a transfer call goes: `ok` (as usual), refused, no answer and nothing
 * done, or done with the answer lost.
 */
export type TransferTrouble = 'ok' | { refuse: string } | 'fail' | 'afterSending'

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
  /** Every transfer call, in order, retries included. */
  transferCalls: TransferInput[]
  /** Transfers the provider actually made, one per key, in order. */
  transfers: Map<string, FakeTransfer>
  /** Accounts that can't receive transfers: `canReceiveTransfers` says no and transfers into them are refused. */
  setCanReceive(accountId: string, can: boolean): void
  /** Says how the next transfer calls go, one entry per call, in order; after them, as usual. */
  failNextTransfers(...how: TransferTrouble[]): void
  /** The transfers made for a request, oldest first. */
  transfersFor(requestId: string): FakeTransfer[]
  /** What each side holds after the transfers made: platform and accounts, net. */
  movedKobo(accountId: string | 'platform'): number
  /** Every refund call, in order, retries included. */
  refundCalls: RefundInput[]
  /** Refunds the provider actually made, one per key. */
  refunds: Map<string, FakeRefund>
  /** What a new refund starts as. Default `paid`. */
  refundsStartAs: PayoutStatus
  /** Payments the provider won't refund (as Bachs with NGN bank transfers). */
  setRefundable(paymentId: string, refundable: boolean): void
  /** Says how the next refund calls go, one entry per call, in order; after them, as usual. */
  failNextRefunds(...how: RefundTrouble[]): void
  /** The provider finishes a refund under way. */
  finishRefund(refundId: string, status: 'paid' | 'failed', failureReason?: string): void
  /** What's been refunded to a payment's payer, in kobo (paid refunds only). */
  refundedKobo(paymentId?: string): number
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
  const cannotReceive = new Set<string>()
  const transferTrouble: TransferTrouble[] = []
  const refundTrouble: RefundTrouble[] = []
  const notRefundable = new Set<string>()
  const refundsById = new Map<string, FakeRefund>()
  let next = 0
  const answer = (payout: { status: PayoutStatus; failureReason?: string }) => ({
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

    transferFeeKobo: 0,
    transferCalls: [],
    transfers: new Map(),

    async canReceiveTransfers(accountId) {
      fake.readyChecks.push(accountId)
      return !cannotReceive.has(accountId)
    },

    async transfer(input) {
      fake.transferCalls.push(input)
      const failing = transferTrouble.shift()
      if (failing && typeof failing === 'object') throw new PaymentRefused(failing.refuse)
      if (failing === 'fail') throw new Error('fake provider: transfer request failed')
      if ((input.fromAccountId === 'platform') === (input.toAccountId === 'platform'))
        throw new PaymentRefused('bad_request', 'A transfer goes between the platform and an account.')
      // Same key, same transfer: a retry never moves the money twice.
      let transfer = fake.transfers.get(input.key)
      if (!transfer) {
        if (input.toAccountId !== 'platform' && cannotReceive.has(input.toAccountId))
          throw new PaymentRefused('forbidden', 'The account can’t receive transfers.')
        transfer = {
          id: `tr_${++next}_${randomUUID().slice(0, 8)}`,
          key: input.key,
          fromAccountId: input.fromAccountId,
          toAccountId: input.toAccountId,
          amountKobo: input.amountKobo,
        }
        fake.transfers.set(input.key, transfer)
      }
      if (failing === 'afterSending') throw new Error('fake provider: timed out after making the transfer')
      return { transferId: transfer.id }
    },

    refundCalls: [],
    refunds: new Map(),
    refundsStartAs: 'paid',

    async refund(input) {
      fake.refundCalls.push(input)
      const failing = refundTrouble.shift()
      if (failing && typeof failing === 'object') throw new PaymentRefused(failing.refuse)
      if (failing === 'fail') throw new Error('fake provider: refund request failed')
      // Same key, same refund.
      let refund = fake.refunds.get(input.key)
      if (!refund) {
        if (notRefundable.has(input.paymentId))
          throw new PaymentRefused('bad_request', 'Refunds are not supported for this charge')
        if ([...fake.refunds.values()].some((r) => r.paymentId === input.paymentId && r.status !== 'failed'))
          throw new Error('fake provider: a refund already exists for this charge')
        refund = {
          id: `rfnd_${++next}_${randomUUID().slice(0, 8)}`,
          key: input.key,
          paymentId: input.paymentId,
          amountKobo: input.amountKobo,
          status: fake.refundsStartAs,
        }
        fake.refunds.set(input.key, refund)
        refundsById.set(refund.id, refund)
      }
      if (failing === 'afterRefunding') throw new Error('fake provider: timed out after making the refund')
      return { refundId: refund.id, ...answer(refund) }
    },

    async getRefund(refundId) {
      const refund = refundsById.get(refundId)
      if (!refund) throw new Error(`fake provider: no refund ${refundId}`)
      return answer(refund)
    },

    setRefundable(paymentId, refundable) {
      if (refundable) notRefundable.delete(paymentId)
      else notRefundable.add(paymentId)
    },

    failNextRefunds(...how) {
      refundTrouble.push(...how)
    },

    finishRefund(refundId, status, failureReason) {
      const refund = refundsById.get(refundId)
      if (!refund) throw new Error(`fake provider: no refund ${refundId}`)
      refund.status = status
      if (failureReason) refund.failureReason = failureReason
    },

    refundedKobo(paymentId) {
      let kobo = 0
      for (const refund of fake.refunds.values())
        if (refund.status === 'paid' && (!paymentId || refund.paymentId === paymentId)) kobo += refund.amountKobo
      return kobo
    },

    setCanReceive(accountId, can) {
      if (can) cannotReceive.delete(accountId)
      else cannotReceive.add(accountId)
    },

    failNextTransfers(...how) {
      transferTrouble.push(...how)
    },

    transfersFor(requestId) {
      return [...fake.transfers.values()].filter((transfer) => transfer.key.startsWith(`kitty_transfer_${requestId}_`))
    },

    movedKobo(accountId) {
      let kobo = 0
      for (const transfer of fake.transfers.values()) {
        if (transfer.toAccountId === accountId) kobo += transfer.amountKobo
        if (transfer.fromAccountId === accountId) kobo -= transfer.amountKobo
      }
      return kobo
    },
  }
  return fake
}
