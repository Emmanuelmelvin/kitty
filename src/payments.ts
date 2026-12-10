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
}
