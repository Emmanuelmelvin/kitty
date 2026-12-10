/**
 * Everything kitty needs from a payment provider. The engine never talks to
 * money any other way: tests use a fake, and `kitty/bachs` is the real one.
 *
 * Amounts are whole kobo. `key` is the idempotency key, always built by the
 * engine from row ids, so a retried call is the same call.
 */
export interface Payments {
  /** True when the account can receive destination charges and pay out. */
  accountReady(accountId: string): Promise<boolean>

  createCheckout(input: {
    key: string
    reference: string
    amountKobo: number
    destinationAccountId: string
    platformFeeKobo: number
    returnUrl?: string
    email?: string
    expiresInMinutes: number
  }): Promise<{ checkoutId: string; checkoutUrl: string }>

  getCheckout(checkoutId: string): Promise<{
    status: 'open' | 'completed' | 'expired' | 'cancelled'
    amountKobo: number
    currency: string
    reference: string | null
    paymentId: string | null
  }>

  /** What the account can spend right now. */
  availableKobo(accountId: string): Promise<number>

  /**
   * Pays from the account to its own bank account. `reference` names the
   * payout at the provider (kitty passes the key), so a retry can find a
   * payout already made. Throws `PaymentRefused` only when the provider
   * certainly did nothing and never will with this key; anything else that
   * goes wrong throws as usual, and kitty retries later with the same key.
   */
  payout(input: {
    key: string
    reference: string
    accountId: string
    amountKobo: number
    narration: string
  }): Promise<{ payoutId: string; status: PayoutStatus; failureReason?: string }>

  getPayout(accountId: string, payoutId: string): Promise<{ status: PayoutStatus; failureReason?: string }>

  /** True when the account can receive transfers from the platform: somewhere a passed request can pay into. */
  canReceiveTransfers(accountId: string): Promise<boolean>

  /**
   * Moves money between the platform's balance and a connected account, one
   * way or the other (never account to account: Bachs refuses that). Done
   * once it answers. The same key is the same transfer however long after,
   * so a transfer whose answer was lost is found, not made twice. Throws
   * `PaymentRefused` only when the provider certainly did nothing; anything
   * else throws as usual, and kitty retries later with the same key.
   */
  transfer(input: {
    key: string
    fromAccountId: string | 'platform'
    toAccountId: string | 'platform'
    amountKobo: number
    description: string
  }): Promise<{ transferId: string }>

  /**
   * Refunds part or all of one payment, from the platform's balance (kitty
   * moves the money there from the holder's account first). A provider takes
   * one refund per payment. `reference` names it at the provider (kitty
   * passes the key). Throws `PaymentRefused` only when the provider certainly
   * did nothing (a payment it can't refund, say); anything else throws as
   * usual, and kitty asks again with the same key.
   */
  refund(input: {
    key: string
    reference: string
    paymentId: string
    amountKobo: number
    reason: string
  }): Promise<{ refundId: string; status: PayoutStatus; failureReason?: string }>

  getRefund(refundId: string): Promise<{ status: PayoutStatus; failureReason?: string }>

  /** What the provider charges per payout, taken from the same account (₦50 on Bachs today). */
  payoutFeeKobo: number

  /**
   * What the provider charges to pay a request into another account (both
   * transfers together), taken from the pool like the payout fee. 0 on
   * Bachs: its docs list no transfer fee.
   */
  transferFeeKobo: number

  /**
   * Checks a webhook delivery really came from the provider (from the raw
   * body, before any parsing) and says what it's about. The engine still asks
   * the provider for the object itself: the payload only says where to look.
   */
  parseWebhook(
    rawBody: string,
    headers: Headers,
  ): { ok: true; event: PaymentEvent } | { ok: false; code: 'bad_signature' | 'bad_json' }
}

/** A webhook delivery, in the engine's terms. */
export type PaymentEvent = {
  /** The provider's id for the delivery, for logs. */
  id: string | null
  /** These are kitty's; anything else is `other`, for the app to route. */
  kind:
    'checkout_paid' | 'checkout_expired' | 'payout_paid' | 'payout_failed' | 'refund_paid' | 'refund_failed' | 'other'
  /** The provider's own name for it (`checkout.completed` …). */
  type: string
  checkoutId: string | null
  payoutId: string | null
  reference: string | null
}

/** Where a payout or a refund stands: `paid` once the money has reached the person. */
export type PayoutStatus = 'pending' | 'paid' | 'failed'

/**
 * The provider refused a call outright: nothing happened, and the same
 * idempotency key would only be refused again. kitty counts it as a failed
 * attempt and uses a new key next time. Adapters throw it; `code` is a short
 * `snake_case` reason (`insufficient_balance`, `no_bank_account` …).
 */
export class PaymentRefused extends Error {
  constructor(
    readonly code: string,
    message = `The payment provider refused: ${code}`,
  ) {
    super(message)
    this.name = 'PaymentRefused'
  }
}

export type CheckoutStatus = Awaited<ReturnType<Payments['getCheckout']>>['status']
