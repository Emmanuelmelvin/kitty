import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { bachsConfig } from '../src/bachs/client.js'
import { BachsError, bachsPayments, koboFromNaira, parseBachsEvent, verifyBachsSignature } from '../src/bachs/index.js'
import { PaymentRefused } from '../src/payments.js'

const SANDBOX_KEY = 'sk_sandbox_test'

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }

/** A stand-in for fetch: answers by path, and records every call. */
function stubFetch(answers: Record<string, { status?: number; body: unknown } | (() => never)>) {
  const calls: Call[] = []
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input)
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    const path = new URL(url).pathname + new URL(url).search
    const answer = answers[`${init.method ?? 'GET'} ${path}`]
    if (!answer) throw new Error(`stubFetch: nothing for ${init.method ?? 'GET'} ${path}`)
    if (typeof answer === 'function') answer()
    const { status = 200, body } = answer as { status?: number; body: unknown }
    return new Response(JSON.stringify(body), { status })
  }
  return { fetch: fetch as typeof globalThis.fetch, calls }
}

describe('bachsConfig', () => {
  it('sends sandbox keys to the sandbox and live keys to the live API', () => {
    expect(bachsConfig({ apiKey: SANDBOX_KEY, refuseSandbox: false })).toMatchObject({
      baseUrl: 'https://sandbox-api.bachs.io',
      sandbox: true,
    })
    expect(bachsConfig({ apiKey: ' sk_live_x ' })).toMatchObject({ baseUrl: 'https://api.bachs.io', sandbox: false })
  })

  it('refuses anything but a secret key, and a sandbox key where sandbox is refused', () => {
    expect(() => bachsConfig({ apiKey: 'pk_live_x' })).toThrow('isn’t a secret key')
    expect(() => bachsConfig({ apiKey: SANDBOX_KEY, refuseSandbox: true })).toThrow('production')
  })
})

describe('koboFromNaira', () => {
  it('reads Bachs’s naira strings exactly', () => {
    expect(koboFromNaira('4500.00')).toBe(450_000)
    expect(koboFromNaira('4500.5')).toBe(450_050)
    expect(koboFromNaira('4500')).toBe(450_000)
    expect(koboFromNaira('0.07')).toBe(7)
    expect(koboFromNaira(12)).toBe(1_200)
  })

  it('refuses anything else', () => {
    for (const bad of ['4500.001', '-1.00', '1,000.00', '', 'abc', null, '1e5']) {
      expect(() => koboFromNaira(bad), String(bad)).toThrow()
    }
  })
})

describe('bachsPayments', () => {
  it('opens a destination checkout with the fee, in naira, with its idempotency key', async () => {
    const stub = stubFetch({
      'POST /v1/checkout-sessions': { body: { checkout_id: 'cs_1', checkout_url: 'https://pay.bachs.io/cs_1' } },
    })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    expect(
      await payments.createCheckout({
        key: 'kitty_contribution_1',
        reference: 'kitty_1',
        amountKobo: 1_000_050,
        destinationAccountId: 'acct_holder',
        platformFeeKobo: 25_001,
        returnUrl: 'https://app.example/back?contribution=1',
        email: 'b@x.io',
        expiresInMinutes: 30,
      }),
    ).toEqual({ checkoutId: 'cs_1', checkoutUrl: 'https://pay.bachs.io/cs_1' })

    const [call] = stub.calls
    expect(call?.url).toBe('https://sandbox-api.bachs.io/v1/checkout-sessions')
    expect(call?.headers).toMatchObject({
      authorization: `Bearer ${SANDBOX_KEY}`,
      'idempotency-key': 'kitty_contribution_1',
      'content-type': 'application/json',
    })
    expect(call?.body).toEqual({
      pricing: { currency: 'NGN', amount: '10000.50' },
      reference: 'kitty_1',
      metadata: { kind: 'kitty_contribution' },
      customer: { email: 'b@x.io' },
      success_url: 'https://app.example/back?contribution=1',
      cancel_url: 'https://app.example/back?contribution=1',
      expires_in_minutes: 30,
      transfer_data: { destination: 'acct_holder' },
      platform_fee: '250.01',
    })
  })

  it('leaves out a zero fee, an email and a return URL it wasn’t given', async () => {
    const stub = stubFetch({
      'POST /v1/checkout-sessions': { body: { checkout_id: 'cs_2', checkout_url: 'https://pay.bachs.io/cs_2' } },
    })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    await payments.createCheckout({
      key: 'k',
      reference: 'kitty_2',
      amountKobo: 10_000,
      destinationAccountId: 'acct_holder',
      platformFeeKobo: 0,
      expiresInMinutes: 30,
    })
    const body = stub.calls[0]?.body as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(
      ['expires_in_minutes', 'metadata', 'pricing', 'reference', 'transfer_data'].sort(),
    )
  })

  it('reads a checkout into kobo, with its payment id', async () => {
    const stub = stubFetch({
      'GET /v1/checkout-sessions/cs_1': {
        body: {
          checkout_id: 'cs_1',
          status: 'completed',
          amount: '10000.50',
          currency: 'NGN',
          reference: 'kitty_1',
          charge: { payment_id: 'ch_9' },
        },
      },
    })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    expect(await payments.getCheckout('cs_1')).toEqual({
      status: 'completed',
      amountKobo: 1_000_050,
      currency: 'NGN',
      reference: 'kitty_1',
      paymentId: 'ch_9',
    })
  })

  describe('accountReady', () => {
    const active = { status: 'active' }
    const readyAccount = { id: 'acct_1', is_active: true, capabilities: { transfers: active, payouts: active } }
    const bank = { id: 'ba_1', type: 'bank_account', currency: 'NGN', is_usable: true }

    async function ready(account: unknown, destinations: unknown[] = [bank]) {
      const stub = stubFetch({
        'GET /v1/accounts/acct_1': { body: account },
        'GET /v1/payouts/destinations?limit=50': { body: { destinations } },
      })
      const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
      return { ready: await payments.accountReady('acct_1'), calls: stub.calls }
    }

    it('is ready with both capabilities on and a usable naira bank account', async () => {
      const { ready: isReady, calls } = await ready(readyAccount)
      expect(isReady).toBe(true)
      // The bank accounts are read as the connected account.
      expect(calls.find((call) => call.url.includes('destinations'))?.headers['x-account-id']).toBe('acct_1')
    })

    it('is ready when Bachs names transfers `platform_transfers` (its Connect API from 17 December 2026)', async () => {
      const account = { ...readyAccount, capabilities: { platform_transfers: active, payouts: active } }
      expect((await ready(account)).ready).toBe(true)
    })

    it.each([
      ['without a bank account', readyAccount, []],
      ['without transfers under either name', { ...readyAccount, capabilities: { payouts: active } }, [bank]],
      [
        'while `platform_transfers` is pending',
        { ...readyAccount, capabilities: { platform_transfers: { status: 'pending' }, payouts: active } },
        [bank],
      ],
      [
        'while something due holds back `platform_transfers`',
        {
          ...readyAccount,
          capabilities: { platform_transfers: active, payouts: active },
          requirements: {
            currently_due: ['individual.bvn'],
            entries: [{ field: 'individual.bvn', status: 'due', restricts_capabilities: ['platform_transfers'] }],
          },
        },
        [bank],
      ],
      ['with only a dollar account', readyAccount, [{ ...bank, currency: 'USD' }]],
      ['with an unusable bank account', readyAccount, [{ ...bank, is_usable: false }]],
      ['when switched off', { ...readyAccount, is_active: false }, [bank]],
      [
        'while payouts are pending',
        { ...readyAccount, capabilities: { transfers: active, payouts: { status: 'pending' } } },
        [bank],
      ],
      [
        'when the platform disabled it',
        {
          ...readyAccount,
          capabilities: {
            transfers: active,
            payouts: { status: 'active', status_details: [{ code: 'platform_disabled' }] },
          },
        },
        [bank],
      ],
      [
        'while something due holds back payouts',
        {
          ...readyAccount,
          requirements: {
            currently_due: ['representative.id_number'],
            entries: [{ field: 'representative.id_number', status: 'due', restricts_capabilities: ['payouts'] }],
          },
        },
        [bank],
      ],
      ['while something due is unexplained', { ...readyAccount, requirements: { past_due: ['mystery'] } }, [bank]],
    ])('isn’t ready %s', async (_, account, destinations) => {
      expect((await ready(account, destinations)).ready).toBe(false)
    })

    it('is ready when what’s due holds back nothing kitty needs (a BVN, say)', async () => {
      const account = {
        ...readyAccount,
        requirements: {
          currently_due: ['representative.bvn'],
          entries: [{ field: 'representative.bvn', status: 'due', restricts_capabilities: [] }],
        },
      }
      expect((await ready(account)).ready).toBe(true)
    })
  })

  it('turns a refusal into a BachsError with Bachs’s reason and code', async () => {
    const stub = stubFetch({
      'GET /v1/checkout-sessions/cs_x': { status: 404, body: { detail: 'No such checkout', error_code: 'NOT_FOUND' } },
    })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    const error = await payments.getCheckout('cs_x').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(BachsError)
    expect(error).toMatchObject({ message: 'No such checkout', status: 404, code: 'NOT_FOUND' })
  })

  it('turns no answer at all into a BachsError with status 0', async () => {
    const stub = stubFetch({
      'GET /v1/checkout-sessions/cs_x': () => {
        throw new TypeError('fetch failed')
      },
    })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    await expect(payments.getCheckout('cs_x')).rejects.toMatchObject({ status: 0 })
  })
})

describe('payouts on Bachs', () => {
  const REF = 'kitty_payout_7d0f2a52-3c8e-4d8a-9a43-0b6f7c1e2d3a_1'
  const noneYet = { body: { total: 0, items: [] } }
  const banks = {
    body: {
      destinations: [
        { id: 'pd_old', type: 'bank_account', currency: 'NGN', is_usable: true, created_at: '2026-01-01T00:00:00Z' },
        { id: 'pd_new', type: 'bank_account', currency: 'NGN', is_usable: true, created_at: '2026-06-01T00:00:00Z' },
        { id: 'pd_off', type: 'bank_account', currency: 'NGN', is_usable: false, created_at: '2026-09-01T00:00:00Z' },
        { id: 'pd_usd', type: 'bank_account', currency: 'USD', is_usable: true, created_at: '2026-10-01T00:00:00Z' },
      ],
    },
  }
  const lookup = `GET /v1/payouts?reference=${REF}&limit=1`
  const destinations = 'GET /v1/payouts/destinations?currency=NGN&limit=100'
  const payoutInput = {
    key: REF,
    reference: REF,
    accountId: 'acct_holder',
    amountKobo: 4_500_050,
    narration: '  Beach   house,\nSaturday ',
  }

  it('reads the available naira balance as the account', async () => {
    const stub = stubFetch({
      'GET /v1/balances': {
        body: {
          account_id: 'acct_holder',
          balances: [
            { currency: 'USD', available_balance: '9.00', pending_balance: '0.00' },
            { currency: 'NGN', available_balance: '58700.50', pending_balance: '1000.00' },
          ],
        },
      },
    })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    expect(await payments.availableKobo('acct_holder')).toBe(5_870_050)
    expect(stub.calls[0]?.headers['x-account-id']).toBe('acct_holder')
  })

  it('counts an account with no naira balance as holding nothing', async () => {
    const stub = stubFetch({ 'GET /v1/balances': { body: { balances: [] } } })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    expect(await payments.availableKobo('acct_holder')).toBe(0)
  })

  it('pays out to the newest usable naira bank account, in naira, with its key, as the account', async () => {
    const stub = stubFetch({
      [lookup]: noneYet,
      [destinations]: banks,
      'POST /v1/payouts': { body: { id: 'pay_1', status: 'processing', amount: '45000.50', reference: REF } },
    })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    expect(await payments.payout(payoutInput)).toEqual({ payoutId: 'pay_1', status: 'pending' })

    const post = stub.calls.find((call) => call.method === 'POST')
    expect(post?.body).toEqual({
      destination: 'pd_new',
      amount: '45000.50',
      reference: REF,
      narration: 'Beach house, Saturday',
    })
    expect(post?.headers).toMatchObject({ 'idempotency-key': REF, 'x-account-id': 'acct_holder' })
    expect(stub.calls.every((call) => call.headers['x-account-id'] === 'acct_holder')).toBe(true)
  })

  it('hands back a payout already made under the same reference, without paying again', async () => {
    const stub = stubFetch({
      [lookup]: {
        body: { total: 1, items: [{ id: 'pay_1', status: 'completed', amount: '45000.50', reference: REF }] },
      },
    })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    expect(await payments.payout(payoutInput)).toEqual({ payoutId: 'pay_1', status: 'paid' })
    expect(stub.calls).toHaveLength(1)
  })

  it('refuses, sending nothing, when the account has no usable naira bank account', async () => {
    const stub = stubFetch({ [lookup]: noneYet, [destinations]: { body: { destinations: [] } } })
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
    await expect(payments.payout(payoutInput)).rejects.toMatchObject({
      name: 'PaymentRefused',
      code: 'no_bank_account',
    })
    expect(stub.calls.some((call) => call.method === 'POST')).toBe(false)
  })

  it('turns a refusal into PaymentRefused, and leaves anything unknown as a BachsError', async () => {
    const refused = stubFetch({
      [lookup]: noneYet,
      [destinations]: banks,
      'POST /v1/payouts': {
        status: 400,
        body: { detail: 'Not enough money', error_code: 'INSUFFICIENT_BALANCE', errors: [] },
      },
    })
    await expect(
      bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: refused.fetch }).payout(payoutInput),
    ).rejects.toMatchObject({ name: 'PaymentRefused', code: 'insufficient_balance' })

    for (const status of [409, 500]) {
      const unknown = stubFetch({
        [lookup]: noneYet,
        [destinations]: banks,
        'POST /v1/payouts': { status, body: { detail: 'Try again', error_code: 'IDEMPOTENCY_IN_PROGRESS' } },
      })
      const error = await bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: unknown.fetch })
        .payout(payoutInput)
        .catch((e: unknown) => e)
      expect(error, String(status)).toBeInstanceOf(BachsError)
      expect(error).toMatchObject({ status })
    }
  })

  it('reads a payout’s status in kitty’s terms', async () => {
    const answers: [string, object][] = [
      ['pending', { status: 'pending' }],
      ['processing', { status: 'pending' }],
      ['completed', { status: 'paid' }],
      ['failed', { status: 'failed', failureReason: 'Account closed' }],
    ]
    for (const [status, expected] of answers) {
      const stub = stubFetch({
        'GET /v1/payouts/pay_1': {
          body: {
            id: 'pay_1',
            status,
            amount: '1.00',
            reference: REF,
            failure_reason: status === 'failed' ? 'Account closed' : null,
          },
        },
      })
      const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch })
      expect(await payments.getPayout('acct_holder', 'pay_1'), status).toEqual(expected)
      expect(stub.calls[0]?.headers['x-account-id']).toBe('acct_holder')
    }
  })
})

describe('webhooks', () => {
  const secret = 'whsec_test'
  const body = JSON.stringify({
    id: 'evt_1',
    type: 'checkout.completed',
    data: { checkout_id: 'cs_1', reference: 'kitty_1' },
  })
  const now = Date.parse('2026-12-10T12:00:00Z')
  const t = String(now / 1000)
  const sign = (payload: string, key = secret, at = t) =>
    createHmac('sha256', key).update(`${at}.${payload}`, 'utf8').digest('hex')

  it('accepts a v2 signature, including during a secret rotation', () => {
    expect(
      verifyBachsSignature(body, new Headers({ 'x-bachs-signature-v2': `t=${t},v1=${sign(body)}` }), secret, now),
    ).toBe(true)
    const rotating = `t=${t},v1=${sign(body, 'whsec_old')},v1=${sign(body)}`
    expect(verifyBachsSignature(body, new Headers({ 'x-bachs-signature-v2': rotating }), secret, now)).toBe(true)
  })

  it('accepts the older timestamp and signature pair', () => {
    const headers = new Headers({ 'x-bachs-timestamp': t, 'x-bachs-signature': sign(body) })
    expect(verifyBachsSignature(body, headers, secret, now)).toBe(true)
  })

  it.each([
    ['a tampered body', body.replace('kitty_1', 'kitty_2'), `t=${t},v1=${sign(body)}`, now],
    ['the wrong secret', body, `t=${t},v1=${sign(body, 'whsec_other')}`, now],
    ['a delivery signed over five minutes ago', body, `t=${t},v1=${sign(body)}`, now + 301_000],
    ['a missing signature', body, `t=${t}`, now],
    ['a malformed timestamp', body, `t=abc,v1=${sign(body, secret, 'abc')}`, now],
  ])('refuses %s', (_, payload, header, at) => {
    expect(verifyBachsSignature(payload, new Headers({ 'x-bachs-signature-v2': header }), secret, at)).toBe(false)
  })

  it('reads events into kitty’s terms', () => {
    expect(parseBachsEvent(body)).toEqual({
      ok: true,
      event: {
        id: 'evt_1',
        kind: 'checkout_paid',
        type: 'checkout.completed',
        checkoutId: 'cs_1',
        payoutId: null,
        reference: 'kitty_1',
      },
    })
    const kinds = ['collection.succeeded', 'checkout.expired', 'payout.paid', 'payout.failed', 'payout.created'].map(
      (type) => {
        const parsed = parseBachsEvent(JSON.stringify({ type, data: {} }))
        return parsed.ok ? parsed.event.kind : parsed.code
      },
    )
    expect(kinds).toEqual(['checkout_paid', 'checkout_expired', 'payout_paid', 'payout_failed', 'other'])
    // Payout events name the payout `withdrawal_id`.
    expect(
      parseBachsEvent(
        JSON.stringify({
          id: 'evt_2',
          type: 'payout.paid',
          data: { withdrawal_id: 'pay_1', reference: 'kitty_payout_x_1' },
        }),
      ),
    ).toMatchObject({ ok: true, event: { kind: 'payout_paid', payoutId: 'pay_1', reference: 'kitty_payout_x_1' } })
    expect(parseBachsEvent('{oops')).toEqual({ ok: false, code: 'bad_json' })
    expect(parseBachsEvent('{"data": {}}')).toEqual({ ok: false, code: 'bad_json' })
  })

  it('checks the signature before reading anything, and needs the secret', () => {
    const payments = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, webhookSecret: secret })
    const signedNow = (payload: string) => {
      const at = String(Math.floor(Date.now() / 1000))
      return new Headers({ 'x-bachs-signature-v2': `t=${at},v1=${sign(payload, secret, at)}` })
    }
    expect(payments.parseWebhook(body, signedNow(body))).toMatchObject({ ok: true, event: { kind: 'checkout_paid' } })
    expect(payments.parseWebhook(body, new Headers())).toEqual({ ok: false, code: 'bad_signature' })
    expect(payments.parseWebhook('{oops', signedNow('{oops'))).toEqual({ ok: false, code: 'bad_json' })

    const noSecret = bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false })
    expect(() => noSecret.parseWebhook(body, new Headers())).toThrow('webhookSecret')
  })
})

describe('transfers on Bachs', () => {
  const KEY = 'kitty_transfer_7d0f2a52-3c8e-4d8a-9a43-0b6f7c1e2d3a_out_1'
  const noneYet = { body: { items: [], pagination: {} } }
  const transfer = { from: 'acct_1', to: 'platform', amount: 450_000 }

  function payments(answers: Parameters<typeof stubFetch>[0]) {
    const stub = stubFetch(answers)
    return { stub, payments: bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false, fetch: stub.fetch }) }
  }

  const send = (p: ReturnType<typeof bachsPayments>, from = transfer.from, to = transfer.to) =>
    p.transfer({
      key: KEY,
      fromAccountId: from,
      toAccountId: to,
      amountKobo: transfer.amount,
      description: '  Boat\n hire ',
    })

  it('sends an account’s money back to the platform as the account, to "self"', async () => {
    const { stub, payments: p } = payments({
      'GET /v1/transfers?connected_account_id=acct_1&limit=100': noneYet,
      'POST /v1/transfers': { status: 201, body: { id: 'tr_1', status: 'paid' } },
    })
    expect(await send(p)).toEqual({ transferId: 'tr_1' })
    const post = stub.calls.find((call) => call.method === 'POST')!
    expect(post.headers['x-account-id']).toBe('acct_1')
    expect(post.headers['idempotency-key']).toBe(KEY)
    expect(post.body).toEqual({
      destination: 'self',
      amount: '4500.00',
      currency: 'NGN',
      description: 'Boat hire',
      metadata: { kitty_key: KEY },
    })
    // The lookup is the platform's, across both directions.
    expect(stub.calls[0]?.headers['x-account-id']).toBeUndefined()
  })

  it('sends the platform’s money to an account as the platform', async () => {
    const { stub, payments: p } = payments({
      'GET /v1/transfers?connected_account_id=acct_2&limit=100': noneYet,
      'POST /v1/transfers': { status: 201, body: { id: 'tr_2', status: 'paid' } },
    })
    expect(await send(p, 'platform', 'acct_2')).toEqual({ transferId: 'tr_2' })
    const post = stub.calls.find((call) => call.method === 'POST')!
    expect(post.headers['x-account-id']).toBeUndefined()
    expect(post.body).toMatchObject({ destination: 'acct_2', amount: '4500.00' })
  })

  it('finds a transfer an earlier call made, by kitty’s key in its metadata, and makes no other', async () => {
    const { stub, payments: p } = payments({
      'GET /v1/transfers?connected_account_id=acct_1&limit=100': {
        body: {
          items: [
            { id: 'tr_other', metadata: { kitty_key: 'kitty_transfer_x_out_1' } },
            { id: 'tr_mine', metadata: { kitty_key: KEY } },
          ],
        },
      },
    })
    expect(await send(p)).toEqual({ transferId: 'tr_mine' })
    expect(stub.calls.filter((call) => call.method === 'POST')).toEqual([])
  })

  it.each([
    [400, 'INSUFFICIENT_BALANCE', 'insufficient_balance'],
    [403, 'PAYOUTS_PAUSED', 'payouts_paused'],
    [422, 'VALIDATION_ERROR', 'validation_error'],
  ])('turns a %i (%s) into PaymentRefused', async (status, errorCode, code) => {
    const { payments: p } = payments({
      'GET /v1/transfers?connected_account_id=acct_1&limit=100': noneYet,
      'POST /v1/transfers': { status, body: { detail: 'No', error_code: errorCode } },
    })
    const error = await send(p).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PaymentRefused)
    expect(error).toMatchObject({ code })
  })

  it.each([500, 409])(
    'throws a %i as it is: the outcome is unknown, so kitty retries with the same key',
    async (status) => {
      const { payments: p } = payments({
        'GET /v1/transfers?connected_account_id=acct_1&limit=100': noneYet,
        'POST /v1/transfers': { status, body: { detail: 'Busy', error_code: 'IDEMPOTENCY_IN_PROGRESS' } },
      })
      const error = await send(p).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(BachsError)
      expect(error).not.toBeInstanceOf(PaymentRefused)
    },
  )

  it('won’t send between two accounts, or the platform and itself, without calling Bachs', async () => {
    const { stub, payments: p } = payments({})
    await expect(send(p, 'acct_1', 'acct_2')).rejects.toThrow('between the platform and an account')
    await expect(send(p, 'platform', 'platform')).rejects.toThrow('between the platform and an account')
    expect(stub.calls).toEqual([])
  })

  it('takes no transfer fee', () => {
    expect(bachsPayments({ apiKey: SANDBOX_KEY, refuseSandbox: false }).transferFeeKobo).toBe(0)
  })

  describe('canReceiveTransfers', () => {
    const active = { status: 'active' }
    async function can(account: unknown) {
      const { payments: p } = payments({ 'GET /v1/accounts/acct_2': { body: account } })
      return p.canReceiveTransfers('acct_2')
    }

    it.each([
      ['platform_transfers', { platform_transfers: active }],
      ['transfers (the old name)', { transfers: active }],
    ])('is true with %s active', async (_, capabilities) => {
      expect(await can({ id: 'acct_2', is_active: true, capabilities })).toBe(true)
    })

    it.each([
      ['pending', { platform_transfers: { status: 'pending' } }, true],
      ['missing', { payouts: active }, true],
      ['on, but the account is switched off', { platform_transfers: active }, false],
    ])('is false with transfers %s', async (_, capabilities, isActive) => {
      expect(await can({ id: 'acct_2', is_active: isActive, capabilities })).toBe(false)
    })
  })
})
