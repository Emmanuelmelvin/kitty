# kitty

**Shared money pots for groups, on [Bachs](https://docs.bachs.io). One person holds the money; everyone controls it.**

Five friends want to go out "sometime". Nobody knows where or when yet, but everyone is happy to chip in ₦10,000 a month so that when the plan comes, the money is already there. That's a kitty. Nigerians have run these for generations as ajo, esusu and contributions, on trust and a WhatsApp group.

The weak spot has always been the same: **the money sits with one person, and so does the power.** The treasurer can spend it, forget about it or disappear with it.

kitty keeps the first part and removes the second.

> **Status: early, sandbox only.** Pools, members, the ledger, contributions through Bachs, spend requests with votes, payouts to the holder’s bank, payments into another account and leaving a pool are built: money can go in, and leaves only when the group votes yes (or a member leaves, as the pool’s rules say). Changing the holder and closing a pool are still to come. [`AGENTS.md`](AGENTS.md) is the full spec.

---

## The idea: custody is not control

A bank account has exactly one legal owner. You can't change that, so kitty doesn't try. It separates **who holds the money** from **who decides what happens to it**.

```
                 ┌──────────────────────────────────────────┐
  Ada ──┐        │  Holder's Bachs connected account        │
  Bayo ─┤  pay   │  (manual payouts, no dashboard)          │
  Chi ──┼──────▶ │                                          │──▶ bank, only when
  Dayo ─┤        │  The holder can't withdraw on their own. │    the group votes yes
  Ebi ──┘        └──────────────────────────────────────────┘
                                   ▲
                                   │ moves money only through
                        ┌──────────┴──────────┐
                        │   kitty's rules     │  quorum, votes, ledger
                        └─────────────────────┘
```

- **Custody:** every contribution is a Bachs destination charge straight into one member's connected account, the *holder*. The app never pools the money in its own balance. (Paying a passed request into another account passes through it on the way, for as long as the second transfer takes: Bachs has no account-to-account transfer.)
- **Control:** that account is set to manual payouts and has no Bachs dashboard, so the holder can't touch it. Money leaves only when kitty's server sees a spend request pass the group's vote.

The result works like a multi-signature account without needing a bank that offers one.

## How a spend works

```
Bayo: "₦45,000 for the beach house on Saturday"
   │
   ▼
request opens ── Bayo's own vote counts as a yes
   │
   ├── Ada  👍
   ├── Chi  👍
   ├── Dayo 👎
   └── Ebi  … silent for 24 hours, counted as a yes
   │
   ▼
4 of 5 ≥ 80% quorum ── passed
   │
   ▼
payout from the holder's account ── ledger entry, split across everyone's stake
```

Every naira that comes in or goes out is a row in an append-only ledger. Balances and stakes are always worked out from the ledger and never stored, so there is nothing to drift out of sync.

## What it is (and isn't)

**It is** a TypeScript library plus Postgres migrations that you drop into your own app. You bring:

- **your Postgres database** (Supabase works fine): kitty keeps everything in its own `kitty` schema;
- **your Bachs account**: kitty never sees anyone else's keys, and the money runs through your platform;
- **your sign-in**: kitty takes a member id you've already verified and trusts it.

**It isn't** a hosted service. If kitty ran its own Bachs account and other apps' users' money went through it, it would become payments infrastructure, with all the licensing that brings. A library keeps the money, the users and the responsibility with each app.

## A look at the API (planned)

```ts
import { createKitty } from 'kitty'
import { bachsPayments } from 'kitty/bachs'

const kitty = createKitty({
  db,                                        // anything with query(sql, params)
  payments: bachsPayments({ apiKey: process.env.BACHS_API_KEY!, webhookSecret: process.env.BACHS_WEBHOOK_SECRET }),
  feeBps: 0,                                 // your cut of each contribution, in basis points
})

const pool = await kitty.createPool({
  ref: 'squad:8f2c…',                        // your own id for the thing this pool belongs to
  holder: { memberRef: 'user_ada', accountId: 'acct_…' },
  members: ['user_ada', 'user_bayo', 'user_chi', 'user_dayo', 'user_ebi'],
  rules: { quorum: 0.8, silenceHours: 24, silenceCountsAs: 'yes', onLeave: 'refund' },
})

const { checkoutUrl } = await kitty.startContribution({
  pool: pool.id, member: 'user_bayo', amountKobo: 1_000_000, returnUrl,
})

await kitty.requestSpend({
  pool: pool.id, by: 'user_bayo', amountKobo: 4_500_000,
  purpose: 'Beach house, Saturday', to: { kind: 'holder_bank' },
})

// Or straight into someone else's connected account (a plan organiser's, say):
//   to: { kind: 'account', accountId: 'acct_tunde' }

await kitty.vote({ request, member: 'user_chi', yes: true })

// A member leaves: with onLeave 'refund', their card payments are refunded and
// the rest goes to their own account (or waits until the app gives one).
await kitty.leave({ pool: pool.id, member: 'user_ebi', accountId: 'acct_ebi' })
await kitty.settle()                         // from a cron: settles contributions, closes votes, pays what passed
```

Every business refusal comes back as a plain code (`{ ok: false, code: 'not_member' }`) for your UI to explain. Only bugs and outages throw.

## Roadmap

1. ~~Scaffold: package, strict TypeScript, Vitest against in-process Postgres (PGlite)~~ Done
2. ~~Pools, members and the ledger~~ Done
3. ~~Contributions through Bachs checkouts and destination charges~~ Done
4. ~~Spend requests, votes and settling~~ Done
5. ~~Payouts from the holder's account~~ Done
6. ~~Paying another account in the app (routed through the platform; Bachs doesn't allow account-to-account transfers)~~ Done
7. Leaving a pool (refund, keep or vote, chosen per pool) Done; changing the holder and closing a pool (rules still to be decided)
8. First user: squad pools in SquadOut

## Before real money

- **Ask Bachs** whether balances held for months in a connected account, with payouts decided by the platform, fit their terms.
- **Ask a lawyer** whether deciding when a group's money moves makes the app a custodian under CBN rules.

Neither question blocks building in the sandbox. Both block going live.

---

## Contributing

Ideas, issues and pull requests are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first: kitty moves real money, so it has a few firm rules.

## Licence

[MIT](LICENSE). Built for SquadOut, and meant to be reused anywhere a group needs to hold money together.
