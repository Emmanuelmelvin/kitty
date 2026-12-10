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

  payout(input: {
    key: string
    accountId: string
    amountKobo: number
    narration: string
  }): Promise<{ payoutId: string; status: 'pending' | 'paid' | 'failed'; failureReason?: string }>

  getPayout(
    accountId: string,
    payoutId: string,
  ): Promise<{ status: 'pending' | 'paid' | 'failed'; failureReason?: string }>

  transfer(input: {
    key: string
    fromAccountId: string | 'platform'
    toAccountId: string | 'platform'
    amountKobo: number
  }): Promise<{ transferId: string }>

  /** What the provider charges per payout, taken from the same account (₦50 on Bachs today). */
  payoutFeeKobo: number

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
  /** `checkout_paid` and `checkout_expired` are kitty's; anything else is `other`, for the app to route. */
  kind: 'checkout_paid' | 'checkout_expired' | 'other'
  /** The provider's own name for it (`checkout.completed` …). */
  type: string
  checkoutId: string | null
  reference: string | null
}

export type CheckoutStatus = Awaited<ReturnType<Payments['getCheckout']>>['status']
