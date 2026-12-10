import { nairaString } from '../money.js'
import { PaymentRefused, type Payments, type PayoutStatus } from '../payments.js'
import { BachsError, bachsConfig, bachsRequest, koboFromNaira, type BachsOptions } from './client.js'
import { parseBachsEvent, verifyBachsSignature } from './webhook.js'

export type BachsPaymentsOptions = BachsOptions & {
  /** The webhook endpoint's signing secret. Needed for `handleWebhook`. */
  webhookSecret?: string
}

/**
 * Bachs's default fee on an NGN bank payout, ₦50 flat, taken from the paying
 * account on top of the amount (docs.bachs.io/for-you/fees). An account can
 * be on other rates.
 */
const PAYOUT_FEE_KOBO = 5_000

/** Bachs's docs (December 2026) list no fee on transfers between the platform and its accounts. */
const TRANSFER_FEE_KOBO = 0

/** The metadata field that carries kitty's idempotency key on a transfer, so a lost one can be found. */
const TRANSFER_KEY = 'kitty_key'

/**
 * The capabilities a holder's account needs to take destination charges and
 * pay out, each with every name Bachs may give it. Bachs’s new Connect API
 * (from 17 December 2026) renames `transfers` to `platform_transfers`, and for
 * a while some endpoints still answer the old name, so both count.
 */
const TRANSFERS = ['platform_transfers', 'transfers']
const NEEDED = [TRANSFERS, ['payouts']]
const NEEDED_NAMES = NEEDED.flat()

/** The capability under whichever of its names the account has. */
function capability(caps: Record<string, Capability>, names: string[]): Capability | undefined {
  for (const name of names) if (caps[name]) return caps[name]
  return undefined
}

type Capability = { status?: string; status_details?: { code?: string }[] | null }
type BachsAccount = {
  id: string
  is_active?: boolean
  capabilities?: Record<string, Capability> | null
  requirements?: {
    currently_due?: string[]
    past_due?: string[]
    entries?: { field: string; status: string; restricts_capabilities?: string[] }[]
  } | null
}
type BachsDestination = { id: string; type: string; currency: string; is_usable: boolean; created_at?: string }
type BachsTransfer = { id: string; status?: string; metadata?: Record<string, unknown> | null }
type BachsRefund = {
  refund_id?: string
  id?: string
  status: string
  failure_reason?: string | null
  reason?: string | null
}
type BachsBalance = { currency: string; available_balance: string }
type BachsPayout = {
  id: string
  status: string
  amount: string
  reference: string | null
  failure_reason?: string | null
}

/**
 * Bachs's payout statuses in kitty's three. The object has `pending`,
 * `processing`, `completed` and `failed`; the list filter also knows
 * `requested`, `approved` and `rejected`. Anything unknown is still waiting.
 */
function payoutStatus(payout: BachsPayout): { status: PayoutStatus; failureReason?: string } {
  if (payout.status === 'completed') return { status: 'paid' }
  if (payout.status === 'failed' || payout.status === 'rejected')
    return { status: 'failed', failureReason: payout.failure_reason || payout.status }
  return { status: 'pending' }
}

/**
 * Bachs's refund statuses in kitty's three. The API says `success`, its
 * webhooks `paid` (the docs disagree, December 2026), so both count.
 */
function refundStatus(refund: BachsRefund): { status: PayoutStatus; failureReason?: string } {
  if (refund.status === 'success' || refund.status === 'paid') return { status: 'paid' }
  if (refund.status === 'failed') return { status: 'failed', failureReason: refund.failure_reason || 'failed' }
  return { status: 'pending' }
}

/** Bachs takes up to 100 characters, and banks show fewer: keep it short and plain. */
function narration(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 100) || 'kitty payout'
}

/**
 * A payout Bachs refused (a 400 or 422 it answered with a reason) did
 * nothing, and the same key would only be refused again: `PaymentRefused`.
 * Anything else (no answer, a 5xx, a 409 while the same key is still in
 * flight, a bad key) leaves the outcome unknown, so it's thrown as it is and
 * kitty retries with the same key.
 */
function refusedOrThrown(error: unknown, alsoRefused: number[] = []): unknown {
  if (error instanceof BachsError && [400, 422, ...alsoRefused].includes(error.status))
    return new PaymentRefused((error.code ?? 'refused').toLowerCase(), error.message)
  return error
}
type BachsCheckout = {
  checkout_id: string
  status: 'open' | 'completed' | 'expired' | 'cancelled'
  amount: string
  currency: string
  reference: string | null
  charge?: { payment_id?: string | null } | null
}

/**
 * kitty's payments on Bachs. Each contribution is a destination charge into
 * the holder's connected account, with the app's cut as Bachs's
 * `platform_fee`.
 *
 * A passed request is paid out from the holder's account to their own bank
 * account, or into another connected account in two transfers through the
 * platform's balance (Bachs refuses account to account).
 */
export function bachsPayments(options: BachsPaymentsOptions): Payments {
  const config = bachsConfig(options)
  return {
    payoutFeeKobo: PAYOUT_FEE_KOBO,
    transferFeeKobo: TRANSFER_FEE_KOBO,

    /**
     * Ready when the account is active, both capabilities are on, Bachs isn't
     * waiting on anything that holds them back, and it has a usable naira
     * bank account. In the sandbox the capabilities are on from the start, so
     * the requirements and the bank account are what show setup is done.
     */
    async accountReady(accountId) {
      const [account, destinations] = await Promise.all([
        bachsRequest<BachsAccount>(config, `/v1/accounts/${encodeURIComponent(accountId)}`),
        bachsRequest<{ destinations?: BachsDestination[] }>(config, '/v1/payouts/destinations?limit=50', { accountId }),
      ])
      const caps = account.capabilities ?? {}
      const disabled = NEEDED.some((names) =>
        (capability(caps, names)?.status_details ?? []).some((detail) => detail.code === 'platform_disabled'),
      )
      if (account.is_active === false || disabled) return false

      const requirements = account.requirements ?? {}
      const due = new Set([...(requirements.currently_due ?? []), ...(requirements.past_due ?? [])])
      const entries = requirements.entries ?? []
      const blocking = [...due].some((field) => {
        const entry = entries.find((e) => e.field === field)
        // Without the entry we can't tell what it holds back, so assume payouts.
        return !entry || (entry.restricts_capabilities ?? []).some((c) => NEEDED_NAMES.includes(c))
      })
      const hasBank = (destinations.destinations ?? []).some(
        (d) => d.is_usable && d.currency === 'NGN' && d.type === 'bank_account',
      )
      return !blocking && hasBank && NEEDED.every((names) => capability(caps, names)?.status === 'active')
    },

    async createCheckout(input) {
      const created = await bachsRequest<{ checkout_id: string; checkout_url: string }>(
        config,
        '/v1/checkout-sessions',
        {
          method: 'POST',
          idempotencyKey: input.key,
          body: {
            pricing: { currency: 'NGN', amount: nairaString(input.amountKobo) },
            reference: input.reference,
            metadata: { kind: 'kitty_contribution' },
            ...(input.email ? { customer: { email: input.email } } : {}),
            ...(input.returnUrl ? { success_url: input.returnUrl, cancel_url: input.returnUrl } : {}),
            expires_in_minutes: input.expiresInMinutes,
            transfer_data: { destination: input.destinationAccountId },
            // Not sent when 0: check with Bachs whether "0.00" is accepted before relying on it.
            ...(input.platformFeeKobo > 0 ? { platform_fee: nairaString(input.platformFeeKobo) } : {}),
          },
        },
      )
      return { checkoutId: created.checkout_id, checkoutUrl: created.checkout_url }
    },

    async getCheckout(checkoutId) {
      const checkout = await bachsRequest<BachsCheckout>(
        config,
        `/v1/checkout-sessions/${encodeURIComponent(checkoutId)}`,
      )
      return {
        status: checkout.status,
        amountKobo: koboFromNaira(checkout.amount),
        currency: checkout.currency,
        reference: checkout.reference ?? null,
        paymentId: checkout.charge?.payment_id ?? null,
      }
    },

    parseWebhook(rawBody, headers) {
      if (!options.webhookSecret) throw new Error('kitty/bachs: pass webhookSecret to check webhooks.')
      if (!verifyBachsSignature(rawBody, headers, options.webhookSecret)) return { ok: false, code: 'bad_signature' }
      return parseBachsEvent(rawBody)
    },

    /** The account's available NGN balance: what a payout can draw on now (pending money can't). */
    async availableKobo(accountId) {
      const answer = await bachsRequest<{ balances?: BachsBalance[] }>(config, '/v1/balances', { accountId })
      const ngn = (answer.balances ?? []).find((balance) => balance.currency === 'NGN')
      return ngn ? koboFromNaira(ngn.available_balance) : 0
    },

    /**
     * Pays out to the account's newest usable naira bank account. Looks for a
     * payout with this reference first: if an earlier call made one and its
     * answer was lost, that's the payout, whatever bank account is newest now.
     * Bachs adds its fee on top, from the same account.
     */
    async payout(input) {
      const found = await bachsRequest<{ items?: BachsPayout[] }>(
        config,
        `/v1/payouts?reference=${encodeURIComponent(input.reference)}&limit=1`,
        { accountId: input.accountId },
      )
      const existing = found.items?.find((payout) => payout.reference === input.reference)
      if (existing) return { payoutId: existing.id, ...payoutStatus(existing) }

      const { destinations = [] } = await bachsRequest<{ destinations?: BachsDestination[] }>(
        config,
        '/v1/payouts/destinations?currency=NGN&limit=100',
        { accountId: input.accountId },
      )
      const bank = destinations
        .filter((d) => d.is_usable && d.currency === 'NGN' && d.type === 'bank_account')
        .sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''))[0]
      if (!bank) throw new PaymentRefused('no_bank_account', 'The holder’s account has no usable naira bank account.')

      let created: BachsPayout
      try {
        created = await bachsRequest<BachsPayout>(config, '/v1/payouts', {
          method: 'POST',
          idempotencyKey: input.key,
          accountId: input.accountId,
          body: {
            destination: bank.id,
            amount: nairaString(input.amountKobo),
            reference: input.reference,
            narration: narration(input.narration),
          },
        })
      } catch (error) {
        throw refusedOrThrown(error)
      }
      return { payoutId: created.id, ...payoutStatus(created) }
    },

    async getPayout(accountId, payoutId) {
      const payout = await bachsRequest<BachsPayout>(config, `/v1/payouts/${encodeURIComponent(payoutId)}`, {
        accountId,
      })
      return payoutStatus(payout)
    },

    /**
     * Refunds part of a payment, as the platform: a destination charge's
     * refund comes out of the platform's balance (Bachs's Connect docs), so
     * kitty has moved the money there first. Any fee Bachs passes on is the
     * customer's, so the platform never pays out more than it was sent.
     * Bachs remembers `idempotency_key` for 24 hours, long enough for kitty's
     * next run to replay a call whose answer was lost.
     */
    async refund(input) {
      let created: BachsRefund
      try {
        created = await bachsRequest<BachsRefund>(config, '/v1/refunds', {
          method: 'POST',
          idempotencyKey: input.key,
          body: {
            charge_id: input.paymentId,
            reference: input.reference,
            amount: nairaString(input.amountKobo),
            idempotency_key: input.key,
            fee_bearer: 'customer',
            reason: input.reason.slice(0, 500),
          },
        })
      } catch (error) {
        throw refusedOrThrown(error)
      }
      const refundId = created.refund_id ?? created.id
      if (!refundId) throw new Error('kitty/bachs: Bachs answered a refund without its id.')
      return { refundId, ...refundStatus(created) }
    },

    async getRefund(refundId) {
      return refundStatus(await bachsRequest<BachsRefund>(config, `/v1/refunds/${encodeURIComponent(refundId)}`))
    },

    /** Active, with transfers from the platform switched on (under either of the capability's names). */
    async canReceiveTransfers(accountId) {
      const account = await bachsRequest<BachsAccount>(config, `/v1/accounts/${encodeURIComponent(accountId)}`)
      return account.is_active !== false && capability(account.capabilities ?? {}, TRANSFERS)?.status === 'active'
    },

    /**
     * One transfer between the platform and a connected account. Transfers
     * have no reference at Bachs and an idempotency key is only remembered for
     * 24 hours, so kitty's key also goes in the metadata, and an earlier
     * transfer with it is looked for first: one whose answer was lost is
     * found, not made twice, however long after.
     */
    async transfer(input) {
      const fromPlatform = input.fromAccountId === 'platform'
      const toPlatform = input.toAccountId === 'platform'
      if (fromPlatform === toPlatform)
        throw new Error('kitty/bachs: a transfer goes between the platform and an account.')
      const account = fromPlatform ? input.toAccountId : input.fromAccountId

      // Newest first; a lost transfer is retried within minutes, well inside the first page.
      const found = await bachsRequest<{ items?: BachsTransfer[] }>(
        config,
        `/v1/transfers?connected_account_id=${encodeURIComponent(account)}&limit=100`,
      )
      const existing = found.items?.find((transfer) => transfer.metadata?.[TRANSFER_KEY] === input.key)
      if (existing) return { transferId: existing.id }

      try {
        const created = await bachsRequest<BachsTransfer>(config, '/v1/transfers', {
          method: 'POST',
          idempotencyKey: input.key,
          // The debited side is whoever acts: the account itself, sending back to the platform with "self".
          ...(fromPlatform ? {} : { accountId: account }),
          body: {
            destination: fromPlatform ? account : 'self',
            amount: nairaString(input.amountKobo),
            currency: 'NGN',
            description: input.description.replace(/\s+/g, ' ').trim().slice(0, 500) || 'kitty transfer',
            metadata: { [TRANSFER_KEY]: input.key },
          },
        })
        return { transferId: created.id }
      } catch (error) {
        // A 403 (transfers off, payouts paused) did nothing either.
        throw refusedOrThrown(error, [403])
      }
    },
  }
}
