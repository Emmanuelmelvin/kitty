import { nairaString } from '../money.js'
import type { Payments } from '../payments.js'
import { bachsConfig, bachsRequest, koboFromNaira, type BachsOptions } from './client.js'
import { parseBachsEvent, verifyBachsSignature } from './webhook.js'

export type BachsPaymentsOptions = BachsOptions & {
  /** The webhook endpoint's signing secret. Needed for `handleWebhook`. */
  webhookSecret?: string
}

/** Bachs's fee on each payout, ₦50, taken from the paying account on top of the amount. */
const PAYOUT_FEE_KOBO = 5_000

/** The capabilities a holder's account needs to take destination charges and pay out. */
const NEEDED = ['transfers', 'payouts']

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
type BachsDestination = { id: string; type: string; currency: string; is_usable: boolean }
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
 * Payouts and transfers arrive with milestones 4 and 5; until then they throw.
 */
export function bachsPayments(options: BachsPaymentsOptions): Payments {
  const config = bachsConfig(options)
  const notYet = (what: string) => () =>
    Promise.reject(new Error(`kitty/bachs: ${what} isn’t built yet (AGENTS.md §10)`))

  return {
    payoutFeeKobo: PAYOUT_FEE_KOBO,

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
      const disabled = NEEDED.some((name) =>
        (caps[name]?.status_details ?? []).some((detail) => detail.code === 'platform_disabled'),
      )
      if (account.is_active === false || disabled) return false

      const requirements = account.requirements ?? {}
      const due = new Set([...(requirements.currently_due ?? []), ...(requirements.past_due ?? [])])
      const entries = requirements.entries ?? []
      const blocking = [...due].some((field) => {
        const entry = entries.find((e) => e.field === field)
        // Without the entry we can't tell what it holds back, so assume payouts.
        return !entry || (entry.restricts_capabilities ?? []).some((c) => NEEDED.includes(c))
      })
      const hasBank = (destinations.destinations ?? []).some(
        (d) => d.is_usable && d.currency === 'NGN' && d.type === 'bank_account',
      )
      return !blocking && hasBank && NEEDED.every((name) => caps[name]?.status === 'active')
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

    availableKobo: notYet('availableKobo'),
    payout: notYet('payout'),
    getPayout: notYet('getPayout'),
    transfer: notYet('transfer'),
  }
}
