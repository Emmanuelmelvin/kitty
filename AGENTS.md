# AGENTS.md: kitty

Rules for any agent building this repository. Read all of it before you start. It is the spec: nothing is built yet, and the code must follow what's written here. If something you need isn't covered, or a rule looks wrong, **ask the user before deciding**. Rules marked **Open** are not decided: don't build them until the user decides.

## 1. What kitty is

A TypeScript library plus Postgres migrations for **group money pots** on Bachs (https://docs.bachs.io). A group of members fund a pool, and money leaves it only when the group votes yes.

- **Custody** sits with one member, the **holder**: every contribution is a Bachs destination charge into the holder's connected account. The app never pools members' money in its own Bachs balance. The one exception (agreed with the user, December 2026): paying a passed request into another connected account passes through the app's balance for as long as the second transfer takes, because Bachs has no account-to-account transfer (§7, Spending step 2). The same goes for paying a leaver back: Bachs refunds from the platform's balance, so each refund's money passes through it (§7, Leaving).
- **Control** sits with the group: the holder's connected account is on manual payouts and has no Bachs dashboard, so only the app's server can move the money, and kitty's rules decide when.

kitty is a **library each app installs**, not a hosted service. Each app brings its own Postgres, its own Bachs account and keys, and its own sign-in. kitty never runs a Bachs account of its own and never handles another app's keys. Don't add anything that would turn it into a hosted service (an HTTP server, multi-tenant app ids, shared keys) without asking.

The first user is **SquadOut** (a group planner for friend groups in Nigeria; its repo has the reference Bachs code these rules came from). There, a squad of friends gets a pool, and a plan's cost can be paid from it. kitty itself must know nothing about squads, plans or SquadOut.

## 2. Vocabulary

| Word | Meaning |
|---|---|
| **app** | The project that installs kitty (SquadOut first). |
| **pool** | One pot of money. Belongs to something in the app, named by an opaque `ref` (`squad:<uuid>`). |
| **member** | Someone in a pool, named by an opaque `member_ref` from the app (its user id). kitty never sees emails, names or tokens. |
| **holder** | The member whose Bachs connected account holds the pool's money. Exactly one per pool. |
| **contribution** | A member paying into the pool, through a Bachs checkout. |
| **request** | A proposal to spend money from the pool. Members vote on it. |
| **vote** | One member's yes or no on a request. |
| **entry** | One row in the ledger. Every movement of money is entries; nothing else is. |
| **balance** | The pool's money: the sum of its entries. Never stored. |
| **stake** | One member's part of the balance: the sum of their entries. Never stored. |
| **voters** | The active members when a request opens, frozen on the request. |

## 3. Stack and layout

- **TypeScript**, strict (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), ESM only, Node 22.12+ (Vitest needs it, and Node 20 is past end of life; CI runs 22 and 24). Compile with `tsc` to `dist/`. No framework.
- **Postgres 15+** for all state and every money rule. Supabase works; so does any Postgres.
- **Runtime dependencies: none** if possible. `node:crypto` for webhook signatures and `fetch` for Bachs. Adding a dependency needs the user's OK.
- **Dev:** Vitest, `@electric-sql/pglite` (real Postgres in-process, so tests need no Docker), Prettier (no semicolons, single quotes, 120 columns, same as SquadOut).
- **Package exports:** `kitty` (the engine, types, money helpers, migrations) and `kitty/bachs` (the Bachs payments adapter and webhook verification).

```
sql/                     migrations, numbered: 0001_pools.sql, 0002_contributions.sql …
src/index.ts             public exports for `kitty`
src/engine.ts            createKitty(): the public functions, one file per area below if it grows
src/db.ts                the Db interface, listMigrations() and migrate()
src/logger.ts            the Logger type and the silent default
src/payments.ts          the Payments interface (what an adapter must do)
src/money.ts             kobo helpers, splitting, formatting for adapters
src/results.ts           the Result type and refusable(), which maps SQL refusals
src/bachs/index.ts       public exports for `kitty/bachs`
src/bachs/client.ts      bachsRequest, BachsError, config from a key
src/bachs/payments.ts    bachsPayments(): Payments on Bachs
src/bachs/webhook.ts     verifyBachsSignature, parseBachsEvent
test/                    *.test.ts; test/helpers has the PGlite harness and a fake Payments
```

## 4. Hard rules (blocking if broken)

### Money
- **All amounts are integer kobo** (`bigint` in SQL, `number` in TypeScript; safe far beyond any real pool), named with a `Kobo` suffix in TypeScript (`amountKobo`) and `_kobo` in SQL. No floats anywhere in money code.
- **Drivers disagree on `bigint`:** PGlite returns a number, `pg` a string, postgres.js a string or a `BigInt`. Read every amount from the database through one helper in `src/money.ts` (`toKobo(value: unknown)`) that accepts all three and throws on anything that isn't a safe integer. Never `Number()` a database value inline.
- Convert to Bachs's format **only inside the Bachs adapter**: Bachs takes money as a decimal string in naira (`"4500.00"`), never kobo. One helper does it: `nairaString(kobo)`.
- Splitting an amount across members uses **largest remainder** in kobo, so the parts always add up to the whole exactly. Ties go to the earliest-joined member. One function in `src/money.ts`, mirrored in SQL; test both against each other.
- Currency is **NGN only** for now. Store it on every money row anyway (`currency text not null default 'NGN'`, checked).

### The ledger
- `kitty.entries` is **append-only**. Revoke update and delete, and add a trigger that refuses them. A mistake is fixed with a reversing entry, never an edit.
- **Balance and stakes are never stored.** Work them out from entries. If it gets slow, add a cache later, with a test that it matches the sum.
- Every entry has a `member_ref`. A pool-wide movement (a spend, a fee) is written as one entry per member, split by stake (see §7), so a stake is always just the sum of that member's entries.

### Where the rules live
- **Every state change is one call to one SQL function** in the `kitty` schema, which locks the pool row (`select … for update`) first. Two votes, two spends or a vote and a settle at the same moment then can't both win. TypeScript never does read-then-write against the database for money.
- The `kitty` schema is **not reachable through any API**: revoke everything from `public`, `anon` and `authenticated`, and enable row level security with no policies on every table (Supabase exposes some schemas automatically; this keeps kitty shut even if someone exposes it). Only the app's server, through the `Db` adapter, gets in.
- **Never hold a database transaction open across a Bachs call.** The pattern is a state machine: save the intent (one SQL call) → call Bachs with an idempotency key made from the row id (and attempt) → save the result (one SQL call). If the process dies in between, the next run replays the Bachs call with the same key and gets the same answer.

### Trust
- kitty runs **on the server only**. The app has already signed the person in; every function takes the acting `member_ref` and trusts it. Say so in the doc comment of `createKitty`.
- **Never trust a webhook payload or a redirect** to say a payment happened. Ask Bachs for the object (`GET` the checkout, payout or refund) and check amount, currency and reference against the row.
- Settle **from three places**: the webhook, whenever the pool is read (`getPool` settles first), and `settle()` from the app's cron. A lost webhook must never strand money.
- **Never reuse an idempotency key after Bachs refused the request.** Check the balance first (`availableKobo`) so a request that would fail for lack of funds is never sent; wait for the next run instead.

### Results and errors
- Business refusals **return** `{ ok: false, code }` with a `snake_case` code from a closed union per function (`not_member`, `request_open`, `quorum_bad`, `insufficient_balance` …). SQL functions raise them with `perform kitty.refuse('<code>')`, which raises SQLSTATE `KT001` with the code as the message; `refusable(codes, run)` in `src/results.ts` turns the listed codes into results and rethrows anything else (a code the function doesn't list means the SQL and the TypeScript disagree). Malformed ids (not a uuid) are refused as `not_found` in TypeScript before reaching SQL. Success returns `{ ok: true, … }`.
- Bugs, outages and Bachs 5xx **throw**.
- kitty returns codes, not sentences: the app writes the words people see.

### Logging and secrets
- No `console.*`. `createKitty` takes an optional `logger` (`{ debug, info, warn, error }`, each `(message, meta?)`); default is silent. Put ids and amounts in `meta`.
- Never log keys, webhook secrets, checkout URLs, emails or anything personal. `member_ref` and ids are fine.

## 5. Public API

```ts
type Db = { query<T = unknown>(sql: string, params?: unknown[]): Promise<T[]> }  // pg, postgres.js, PGlite all fit
// Called without params it must accept several statements and run them as one implicit transaction
// (the simple query protocol): pg's query(text), PGlite's exec, postgres.js's unsafe(text).

createKitty(config: {
  db: Db
  payments: Payments
  feeBps?: number          // the app's cut of each contribution, 0–1000 basis points, default 0
  logger?: Logger
  now?: () => Date         // tests only
}): Kitty

migrate(db: Db): Promise<{ applied: string[] }>   // applies sql/ in order; each file records itself, so running by hand works too

interface Kitty {
  createPool(input: { ref: string; holder: { memberRef: string; accountId: string };
                      members: string[]; rules?: Partial<Rules> }): Promise<Result<{ pool: Pool }>>
  addMember(input: { pool: string; by: string; memberRef: string }): Promise<Result>
  getPool(input: { pool: string; viewer: string }): Promise<Result<PoolView>>   // settles the viewer's own first
  startContribution(input: { pool: string; member: string; amountKobo: number; returnUrl?: string; email?: string })
    : Promise<Result<{ contribution: Contribution; checkoutUrl: string; resumed: boolean }>>
  settleContribution(input: { contributionId?: string; checkoutId?: string }): Promise<Result<{ contribution: Contribution }>>
  requestSpend(input: { pool: string; by: string; amountKobo: number; purpose: string;
                        to: Destination }): Promise<Result<{ request: Request }>>
  vote(input: { request: string; member: string; yes: boolean | null }): Promise<Result<{ request: Request }>>  // null takes it back
  leave(input: { pool: string; member: string; accountId?: string }): Promise<Result<{ request: Request | null }>>
  setLeaverAccount(input: { pool: string; member: string; accountId: string }): Promise<Result<{ request: Request }>>
  getLeave(input: { pool: string; member: string }): Promise<Result<{ request: Request; owedKobo: number; hasAccount: boolean }>>
  settle(input?: { pool?: string; limit?: number }): Promise<SettleReport>       // cron
  handleWebhook(input: { rawBody: string; headers: Headers })
    : Promise<Result<{ handled: boolean; retryLater: boolean; event?: PaymentEvent }>>  // verifies, then settles what it names
}

type Rules = { quorum: number; silenceHours: number; silenceCountsAs: 'yes' | 'no'; minContributionKobo: number;
               onLeave: 'refund' | 'keep' | 'vote' }
type Destination = { kind: 'holder_bank' } | { kind: 'account'; accountId: string }
```

Defaults: `quorum` 0.8 (allowed 0.5–1), `silenceHours` 24 (allowed 1–168), `silenceCountsAs` `'yes'`, `minContributionKobo` 10_000 (₦100), `onLeave` `'refund'` (the user's choice, December 2026). Rules are fixed when the pool is created; changing them is **Open**.

`PoolView` is what a member may see: the pool, its rules, the balance (`balanceKobo`: what the members still in hold) and what's set aside for leavers not yet paid back (`setAsideKobo`), every member's stake, open and recent requests with vote counts (and the viewer's own vote), and the viewer's own contributions. **Counts, not who voted which way.**

### The Payments interface

The engine talks to money only through this. Tests use a fake; `kitty/bachs` is the real one.

```ts
interface Payments {
  accountReady(accountId: string): Promise<boolean>   // can receive destination charges and pay out
  createCheckout(input: { key: string; reference: string; amountKobo: number; destinationAccountId: string;
                          platformFeeKobo: number; returnUrl?: string; email?: string;
                          expiresInMinutes: number }): Promise<{ checkoutId: string; checkoutUrl: string }>
  getCheckout(checkoutId: string): Promise<{ status: 'open' | 'completed' | 'expired' | 'cancelled';
                                             amountKobo: number; currency: string; reference: string | null;
                                             paymentId: string | null }>
  availableKobo(accountId: string): Promise<number>
  payout(input: { key: string; reference: string; accountId: string; amountKobo: number; narration: string })
    : Promise<{ payoutId: string; status: 'pending' | 'paid' | 'failed'; failureReason?: string }>
    // throws PaymentRefused only when the provider certainly did nothing; any other throw is retried with the same key
  getPayout(accountId: string, payoutId: string): Promise<{ status: 'pending' | 'paid' | 'failed'; failureReason?: string }>
  canReceiveTransfers(accountId: string): Promise<boolean>   // somewhere a passed request can pay into
  transfer(input: { key: string; fromAccountId: string | 'platform'; toAccountId: string | 'platform';
                    amountKobo: number; description: string }): Promise<{ transferId: string }>
    // platform ↔ account only; done once it answers; the same key is the same transfer however long after;
    // throws PaymentRefused only when the provider certainly did nothing
  payoutFeeKobo: number                                // ₦50 on Bachs today
  transferFeeKobo: number                              // both transfers of an `account` spend together; 0 on Bachs
  refund(input: { key: string; reference: string; paymentId: string; amountKobo: number; reason: string })
    : Promise<{ refundId: string; status: 'pending' | 'paid' | 'failed'; failureReason?: string }>  // from the platform's balance
  getRefund(refundId: string): Promise<{ status: 'pending' | 'paid' | 'failed'; failureReason?: string }>
  parseWebhook(rawBody: string, headers: Headers)      // checks the signature first
    : { ok: true; event: PaymentEvent } | { ok: false; code: 'bad_signature' | 'bad_json' }
}

type PaymentEvent = { id: string | null; type: string; checkoutId: string | null; payoutId: string | null;
                      reference: string | null;
                      kind: 'checkout_paid' | 'checkout_expired' | 'payout_paid' | 'payout_failed' | 'refund_paid'
                            | 'refund_failed' | 'other' }

class PaymentRefused extends Error { code: string }   // exported from `kitty`; `code` is snake_case
```

`key` is the idempotency key, always built by the engine from row ids: `kitty_contribution_<id>`, `kitty_payout_<request id>_<attempt>`, and for paying another account `kitty_transfer_<request id>_out_<attempt>`, `kitty_transfer_<request id>_in_<try>` and `kitty_transfer_<request id>_back_<try>`, and for paying a leaver back `kitty_leave_<part id>_out_<try>`, `kitty_leave_<part id>_in_<try>`, `kitty_leave_<part id>_back_<try>` and `kitty_refund_<part id>` (also the refund's reference). A payout's `reference` is its key, so a retry can find a payout the provider already made.

## 6. Data model (`kitty` schema)

Every table: `uuid` primary key (`gen_random_uuid()`), `created_at timestamptz not null default now()`, RLS on with no policies, grants revoked.

**Every migration file** runs as one simple query (all or nothing), ends with `select kitty.lock_down();` (RLS on every table, and every grant taken from PUBLIC, `anon`, `authenticated` and `service_role`; new functions are executable by PUBLIC by default, so this must run again each time), then `insert into kitty.migrations (name) values ('<file name without .sql>');`. `migrate` refuses a file that doesn't record itself.

| Table | Columns that matter |
|---|---|
| `pools` | `ref text unique not null`, `holder_ref text not null`, `holder_account_id text not null`, `quorum numeric not null`, `silence_hours int not null`, `silence_counts_as text not null`, `min_contribution_kobo bigint not null`, `fee_bps int not null`, `currency text not null`, `status text not null` (`open`; more is **Open**), `on_leave text not null` (`refund`, `keep`, `vote`) |
| `members` | `pool_id`, `member_ref text not null`, `seq` (identity: join order, which breaks ties in a split), `joined_at`, `left_at` (null while in); unique `(pool_id, member_ref)`. A deferred foreign key from `pools (id, holder_ref)` keeps the holder a member. |
| `contributions` | `pool_id`, `member_ref`, `amount_kobo bigint > 0`, `platform_fee_kobo bigint >= 0`, `net_kobo bigint` (amount − fee, checked), `status` (`pending`, `confirmed`, `expired`), `checkout_id` (unique), `checkout_url`, `payment_id`, `expires_at`, `confirmed_at`; at most one `pending` per member per pool (partial unique index). `entries.contribution_id` references it, a `contribution` entry must have one, and there is at most one per contribution (`entries_one_per_contribution`), so retries and repeated webhooks can never credit twice. |
| `requests` | `pool_id`, `requested_by`, `amount_kobo bigint > 0`, `fee_kobo bigint >= 0` (the payout fee, set aside when it opens), `purpose text` (1–120 characters), `destination jsonb`, `status` (`voting`, `passed`, `failed`, `paying`, `paid`, `payout_failed`), `voters int`, `need int`, `yes int`, `no int` (frozen when settled), `closes_at`, `settled_at`, `paid_at` (set exactly when `paid`), `payout_id` (the current attempt's), `transfer_out_id` (holder → platform), `transfer_id` (platform → destination, set exactly when an `account` request is `paid`), `transfer_back_id` (platform → holder, when the destination kept refusing), `transfer_attempts int` (refused `in` and `back` transfers), `attempts int`, `failure_reason`; `destination` is `{"kind":"holder_bank"}` or `{"kind":"account","accountId":…}` and nothing else (`kitty.destination_ok`); at most one `voting` or `passed` or `paying` request per pool (partial unique index) |
| `leave_parts` | one step-by-step part of paying a leaver back: `request_id`, `kind` (`refund` of one payment, `contribution_id` and `charge_id`; or `account`, `account_id`), `amount_kobo`, `step` (`out`, `refund`, `refunding`, `in`, `back`, `done`, `failed`), `tries`, `transfer_out_id`, `refund_id`, `transfer_in_id`, `transfer_back_id`, `failure_reason`; one per payment ever (a provider takes one refund per payment), one under way per request |
| `request_voters` | `request_id`, `member_ref`: the voters, frozen when the request opens |
| `votes` | `request_id`, `member_ref`, `yes boolean`, `updated_at`; unique `(request_id, member_ref)`; only for frozen voters |
| `entries` | `pool_id`, `member_ref not null`, `kind` (`contribution`, `spend`, `payout_fee`, `reversal`, `refund` (to a leaver, with `leave_part_id`, one per part), `reassign` (a leaver's stake shared out)), `amount_kobo bigint` (+ in, − out, never 0), `contribution_id`, `request_id`, append-only; at most one entry per request, member and kind (`entries_one_per_request_member`), so a request is never written twice |
| `migrations` | `name text primary key`, `applied_at` |

Indexes on every foreign key and on the columns `settle()` scans (`status`, `closes_at`, `expires_at`).

## 7. The money rules

### Creating a pool
- 2–50 members (`members_bad`), each ref 1–200 characters (`member_ref_bad`), no duplicates (`members_duplicate`), the holder among them (`holder_not_member`). `ref` 1–200 characters (`ref_bad`) and unique (`ref_taken`). The holder’s account id 1–200 characters (`holder_account_bad`). Rules in range (`rules_bad`).
- `payments.accountReady(holder.accountId)` must be true (`holder_not_ready`). Making that account (Bachs Connect onboarding, the bank account form, manual payouts) is **the app's job**, as SquadOut does in `host-payouts.server.ts`. The app must set the holder's account to manual payouts before creating the pool; say so in the doc comment.
- Any member can add a member (`addMember`); the new member's stake starts at 0 and they vote on requests opened after they join. Refusals: `not_found`, `not_member`, `member_ref_bad`, `already_member`, `pool_full` (50).
- `getPool` refuses `not_found` and `not_member`. It settles first (the viewer's own waiting contributions, and the pool's voting request if its time is up), then returns the pool, its rules, the balance, the active members with their stakes in join order, the viewer's own contributions (newest first), and the open request followed by the ten most recent others.

### Contributing
- Any active member, at least `min_contribution_kobo`, at most ₦10,000,000 per contribution (`amount_bad`).
- `startContribution` writes a `pending` row (expires in 35 minutes), then creates a checkout: a **destination charge** into the holder's account, with `platform_fee_kobo = floor(amount × fee_bps / 10_000)` going to the app. Reference `kitty_<contribution id>`, idempotency key `kitty_contribution_<id>`, open 30 minutes. A member with a `pending` row gets that row's checkout URL back instead of a new one (`resumed: true`; its amount may differ from the one asked for), since Bachs can't cancel a checkout. Before starting, the member's own waiting contributions are settled, so a checkout they've just paid isn't mistaken for an open one.
- The holder's account is checked (`accountReady`) before each new checkout (`holder_not_ready`; the waiting row is expired so it blocks nothing). A checkout call that fails leaves the row without a checkout; the next start retries with the **same idempotency key**, so the provider hands back the checkout it may already have made. `returnUrl` gets `contribution=<id>` added for the page the member comes back to.
- `platform_fee` is left out of the Bachs checkout when it's 0: **check with Bachs** whether `"0.00"` is accepted.
- Confirmed only by `settleContribution`, after `getCheckout` says `completed` with the same amount, currency and reference (anything else is `checkout_mismatch`, logged as an error, and nothing changes). One SQL call then marks it `confirmed`, saves `payment_id` and writes one `contribution` entry of `net_kobo` for that member. A completed checkout for an expired row still confirms: the money arrived.
- The **stake is the net amount** (what actually landed in the pool). The app shows the fee before payment.
- **Settling runs from three places:** `getPool` settles the viewer's own waiting contributions (any age: they may have just paid; a provider outage is logged and the pool still reads), `handleWebhook` (finds the contribution by its `kitty_<id>` reference, or by checkout when the event has none; `retryLater` when the provider says paid but the checkout isn't completed yet), and `settle()` for the app's cron, which sweeps waiting contributions whose time ran out or whose checkout is over two minutes old, one failure not stopping the rest. A checkout the provider says `expired` or `cancelled` expires the row; a row that never got a checkout expires once its 35 minutes are up.

### Spending
- Any active member opens a request (`requestSpend`). Refused when another request is open (`request_open`; a voting request whose time is up is settled first, so it may free the pool), when `amount_kobo` + the payout fee is more than the balance (`insufficient_balance`), when the purpose is empty or over 120 characters once trimmed (`purpose_bad`), when the amount isn't 1 kobo to ₦10,000,000 (`amount_bad`), when the destination isn't `holder_bank` or an `account` with an id of 1–200 characters, or is the holder's own account (`destination_bad`), or when that account can't receive transfers (`destination_not_ready`, from `canReceiveTransfers`, checked before anyone votes). Also `not_found` and `not_member`. The fee (`payoutFeeKobo`, or `transferFeeKobo` for an `account`) is saved on the request (`fee_kobo`) so the balance check and the later payment agree.
- Opening freezes the voters (active members now), `voters` and `need = ceil(quorum × voters)`, sets `closes_at = now + silence_hours`, and records the requester's **yes**.
- `vote`: frozen voters only (`not_voter`), only while `voting` (`closed`). `yes: null` takes your vote back.
- **Settling a request** (on every vote, on read and from `settle()`):
  - **passes** as soon as `yes >= need`;
  - **fails** as soon as `no > voters − need` (the quorum can't be reached);
  - at `closes_at`, every voter who hasn't voted counts as `silence_counts_as`, then the two rules above decide.
  - The counts are frozen on the row. Only counts are ever shown, not who voted which way.
- **Paying a passed request** (state machine, each step saved before the next):
  1. `holder_bank`: check `availableKobo(holder) >= amount + fee_kobo`; otherwise wait (`no_funds`, logged, retried next run; no attempt or key used). Then claim it (`passed` → `paying`, `attempts + 1`, one locked SQL call) and `payout` from the holder's account to their bank, key and reference `kitty_payout_<request id>_<attempt>`. Then record the answer (one locked SQL call, ignored if the request has moved on): `pending` saves the payout id and stays `paying`; `paid` writes the ledger; `failed` goes back to `passed` with `failure_reason`, or after 3 failed attempts to `payout_failed`, logged as an error for the app's admin. `payout_failed` frees the pool for another request, and nothing has left it.
     - A payout the provider **refused** (`PaymentRefused`: it did nothing) is a failed attempt, and the next one uses a new key. Anything else that goes wrong (no answer, a 5xx) leaves the request `paying` with no payout id, and the next run replays the **same key**, so a payout made with a lost answer is found, not made twice.
     - Paying runs straight after the vote (or `requestSpend`) that passes a request, when the pool is read (`getPool`), from `settle()`, and from the `payout.paid` and `payout.failed` webhooks. A failure while paying never undoes the vote: it's logged and the next run carries on. A webhook only advances a request still `paying` (asking the provider, never trusting the payload; `retryLater` when it says paid and the provider doesn't yet); the next attempt after a failure is left to the sweep.
  2. `account` (to another connected account, e.g. a plan organiser's): Bachs has no transfer between two accounts (`400`), so it's routed through the platform's balance, two transfers, each saved before the next (`0005_transfers.sql`):
     - **out**, holder → platform, key `kitty_transfer_<id>_out_<attempt>`, after the same `availableKobo` check and claim as a payout. Refused: nothing moved, so it's a failed attempt like a failed payout (back to `passed`, or `payout_failed` after 3).
     - **in**, platform → destination, key `kitty_transfer_<id>_in_<try>`. Done: `paid`, and the ledger written as for a payout. Refused: stays `paying` with `failure_reason` (the money waits in the platform's balance) and the next run tries again with the next key.
     - **back**, platform → holder, key `kitty_transfer_<id>_back_<try>`, straight after the 3rd refused `in`, tried every run until it works (each failure logged as an error); then `payout_failed`, and nothing has left the pool.
     - A transfer with no answer (a timeout, a 5xx) is replayed with the **same key**; the adapter finds a transfer made with it first. An `in` that went through always pays the request, even from a try another run has since counted as refused, and a transfer kitty made but couldn't record is logged as an error for the app's admin.
- When the request is `paid`, the same SQL call writes the ledger: `spend` entries of `−amount_kobo` split across members by stake (largest remainder, ties to the earliest joined), then `payout_fee` entries of `−fee_kobo` (when there was one) split by each stake **after the spend**, so no stake can go below zero. One entry per member with a non-zero part. The pool pays the payout fee, not the app.

### Leaving (decided by the user, December 2026)
- What a leaver gets is a pool rule, `onLeave`, chosen at creation: `refund` (default), `keep` or `vote`.
- `leave({ pool, member, accountId? })`: members leave themselves (removing someone else is for later). Refused for the holder (`holder_cannot_leave`, until changing the holder is decided), while a spend is open (`request_open`), while their own contribution is `pending` (`contribution_pending`), for a bad account id or the holder's own (`account_bad`), or one that can't receive transfers (`account_not_ready`). Also `not_found`, `not_member`.
- Leaving sets them aside at once (`left_at`). Their stake stays theirs in the ledger, but it's no longer in the balance: spends, their balance check and their split only count the members still in. What's owed is always the leaver's stake: their current share, not everything they put in, and fees already taken aren't returned. Nothing owed: they just go.
- **keep:** their stake is shared out among the members still in, by stake (largest remainder), or evenly when nobody else holds anything: `reassign` entries, no money moves.
- **vote:** a `leave` request opens, voted on by the members still in with the pool's quorum and silence rules (the leaver doesn't vote, and nobody's vote is counted for them). Passed: paid back as for `refund`. Failed: shared out as for `keep`.
- **refund:** a `leave` request opens already `passed` and is paid straight away. Paying a leaver back goes in parts, one at a time, each step saved before the next (`0006_leaving.sql`):
  - a **refund part** for each of their confirmed payments not yet tried, newest first, up to what's owed (at most its net): holder → platform (after an `availableKobo` check), then a refund of that charge (Bachs takes refunds from the platform's balance). Refused or failed (Bachs can't refund NGN bank transfers, per its refunds guide's table): the money goes back platform → holder, and the next part is tried. Each payment is tried once, ever.
  - then an **account part** for whatever's still owed: holder → platform → the leaver's own connected account (as in Spending step 2; 3 refusals of the account send it back and clear the account). With no account, the request is `waiting_account`: the money stays in the holder's account, set aside, and the pool carries on. `setLeaverAccount` gives one and picks it up again.
  - Each part that reaches the leaver writes a `refund` entry; nothing owed, `paid`.
- Leave requests don't hold the pool up: only spends count for `request_open` (one spend open at a time, as before), since a leaver's set-aside stake can't compete with a spend. One unfinished leave per member.
- `getLeave` is the leaver's own view (they can no longer `getPool`): their latest leave, `owedKobo` and `hasAccount`, so the app can ask for an account.
- Someone who left can be added back once nothing is owed (`still_leaving` until then); they start at 0, last in the join order.
- Settling: as for payouts (straight away, `getPool`, `settle()`), and `refund.paid` / `refund.failed` webhooks find the part by its `kitty_refund_<part id>` reference and ask Bachs.
- Known edge: a checkout a leaver paid that only completes after they've left (its row had expired) credits their set-aside stake, which then needs the app's admin.

### Open (ask the user; don't build until decided)
- **Changing the holder,** and what happens if the holder disappears: moving the whole balance to a new holder's account needs a transfer between accounts (see Spending, step 2).
- **Closing a pool:** a vote to close, then everyone's stake paid out or refunded.
- **Changing rules** after creation.
- **Fees:** whether `feeBps` should be per pool rather than per app.
- **Rotating ajo** (each round's pot goes to one member in turn): a different product on the same engine; not in the first version.

## 8. Bachs, as SquadOut found it

These come from SquadOut's working integration (`src/lib/bachs.server.ts`, `plan-payments.server.ts`, `host-payouts.server.ts`, `refunds.server.ts`, `bachs-webhook.server.ts` in that repo). **Check each against https://docs.bachs.io before relying on it**, and update this section when something differs.

- **Base URLs:** `https://sandbox-api.bachs.io` for `sk_sandbox_…` keys, `https://api.bachs.io` for `sk_live_…`. The URL follows the key; refuse a sandbox key when `NODE_ENV=production`.
- **Headers:** `Authorization: Bearer <key>`, `Idempotency-Key: <key>` on every create, and `X-Account-Id: <connected account>` to act as that account (its balance, payouts, transfers).
- **Money** is a decimal string in naira with a `currency: "NGN"` beside it.
- **Errors** come as `{ detail, error_code, errors[] }`. `INSUFFICIENT_BALANCE` means wait and retry next run, never with a reused key after a refusal.
- **Checkout:** `POST /v1/checkout-sessions` with `pricing: { currency, amount }`, `reference`, `metadata`, optional `customer: { email }`, `success_url`, `cancel_url`, `expires_in_minutes`, and for a destination charge `transfer_data: { destination: <account id> }` plus `platform_fee` (naira string). Answers `{ checkout_id, checkout_url, status, expires_at }`. Bachs's processing fee comes out of the platform fee, so with `feeBps` 0 the app pays it: **tell the user this before building**; the default fee may need to cover it.
- **Reading a checkout:** `GET /v1/checkout-sessions/{id}` → `status` (`open`, `completed`, `expired`, `cancelled`), `amount`, `currency`, `reference`, `charge.payment_id` (the `ch_…` a refund names).
- **Balance:** `GET /v1/balances` as the account (`X-Account-Id`); read the available NGN amount.
- **Manual payouts:** `POST /v1/balance_settings` as the account, `{ schedule_by_currency: { NGN: { interval: "manual" } } }`. Connected accounts have no Bachs dashboard, so they can't withdraw on their own: **this is what kitty's control rests on.**
- **Balance:** `GET /v1/balances` as the account answers `{ account_id, balances: [{ currency, available_balance, pending_balance, reserve_balance }] }`; payouts and transfers draw on `available_balance` only (checked against the docs, December 2026).
- **Bank destinations:** `GET /v1/payouts/destinations?currency=NGN&limit=100` as the account answers `{ destinations, total, limit, offset }`, each with `id` (`pd_…`), `type`, `currency`, `is_usable`, `created_at`; use the newest usable NGN `bank_account`.
- **Payout:** `POST /v1/payouts` as the account, `{ destination, amount, reference, narration }` (no `currency`: it follows the destination; `reference` up to 128 of `A-Za-z0-9._-`, unique per account; `narration` up to 100). Answers the payout: `id` (`pay_…`), `status` (`pending`, `processing`, `completed`, `failed`; success is `completed`), `amount`, `fee`, `total_debited`, `reference`, `failure_reason` (only when failed). Bachs adds a **₦50 flat fee** on NGN bank payouts on top, from the same account (fees page; an account can be on other rates). `INSUFFICIENT_BALANCE` is a `400`. The same key with the same body answers the first response again; with a different body `409 IDEMPOTENCY_CONFLICT`; while the first is still running `409 IDEMPOTENCY_IN_PROGRESS`.
- **Finding a payout:** `GET /v1/payouts/{id}` as the account; or `GET /v1/payouts?reference=<ref>` answers `{ total, items }`, an exact match, so at most one. kitty looks by reference before every new payout.
- **Transfer:** `POST /v1/transfers` with `{ destination, amount, currency, description?, metadata?, transfer_group? }` (no `reference`). From the platform, `destination` is a connected account id; as a connected account (`X-Account-Id`), `destination: "self"` sends it back to the platform. **One connected account can't transfer to another** (`400`). Answers `id` (`tr_…`) and `status` `paid` (settled at once) or `pending`; there's no failed state, a failure is the call's error (`400 INSUFFICIENT_BALANCE`, `400 ORGANIZATION_IN_DEBT`, `403` when transfers are off or payouts paused). Both sides need `platform_transfers` active. It can't be reversed, only sent back with a new transfer. No transfer fee is listed. An idempotency key is remembered for 24 hours only, so kitty puts its key in `metadata.kitty_key` and looks for it first with `GET /v1/transfers?connected_account_id=<id>&limit=100` (as the platform, both directions, newest first; `{ items, pagination }`). Only `transfer.created` is sent as a webhook, so kitty doesn't listen for transfers. (The docs, December 2026.)
- **Unknown `X-Account-Id`:** a misspelled or unknown account id isn't refused; the call silently runs as the platform. kitty only sends ids the app gave it at `createPool`, after `accountReady`.
- **Payout webhooks:** `payout.paid` and `payout.failed` carry the payout id as `data.withdrawal_id` (not `id`) and its `reference`; `payout.failed` carries no reason, so kitty reads it from the payout.
- **Refunds** (the docs, December 2026): `POST /v1/refunds` as the platform with `{ charge_id, reference (≤ 128, unique), amount? (naira string; omitted refunds all that's left), idempotency_key? (24 hours), fee_bearer?: "org" | "customer", reason? }`; kitty sends the amount and `fee_bearer: "customer"`, so any fee Bachs passes on comes out of the refund, not the platform. Answers `refund_id`, `status` (`processing`, then `success`; webhooks say `paid`, so kitty takes both), `requested_amount`, `refunded_amount`. **One refund per payment** (`409` "A refund already exists for this charge"; a failed refund doesn't count). A destination charge's refund is taken from the **platform's** balance, and neither the platform fee nor Bachs's processing fee comes back. Refused with `400 BAD_REQUEST`: "Refunds are not supported for this charge", "Charge is not refundable in status …", "Insufficient balance to refund", "Refund amount … exceeds refundable balance". The refunds guide's table lists NGN **bank transfers as not refundable** (no sentence says so; kitty finds out by trying). `GET /v1/refunds/{id}` reads one; the `by-charge` path isn't documented. Webhooks `refund.created`, `refund.paid`, `refund.failed` carry `refund_id`, `charge_id`, `reference`, `status`.
- **Connected accounts** (the app makes them, not kitty): `POST /v1/accounts`, individual, `NG`, `configuration.recipient.capabilities` `transfers` and `payouts`. Bachs refuses emails with a `+` alias and the platform's own email.
- **New Connect API, 17 December 2026** (the docs, December 2026): Bachs switches each platform over, all its accounts at once. Accounts are made with a top-level `capabilities` object instead of `configuration`, and `transfers` is renamed `platform_transfers` (`payouts` stays). Some endpoints and the `capability.updated` webhook still answer the old names for a while, so `accountReady` accepts both. Transfers, payouts, payout destinations, balances, checkouts with platform fees, `X-Account-Id` and webhook signing don't change. SquadOut's account creation must move to the new shape before then.
- **Webhooks:** HMAC-SHA256 of `"{timestamp}.{raw body}"` with the endpoint secret, in `X-Bachs-Signature-V2: t=…,v1=…` (any `v1` may match, for secret rotation), or the older `X-Bachs-Timestamp` + `X-Bachs-Signature`. Refuse anything signed more than 300 seconds away. Compare with `timingSafeEqual`. Events kitty cares about: `checkout.completed`, `checkout.expired`, `collection.succeeded`, `payout.paid`, `payout.failed`, `account.updated`, `capability.updated`. The endpoint needs event source `all` for Connect events. The app owns the webhook route and passes kitty's references (`kitty_…`) to `handleWebhook`.
- **Sandbox:** Bachs refuses `localhost` and private IPs as redirect URLs (send none locally; the app re-reads on return). Test card `4242 4242 4242 4242`. Only UBA (`033`) with account `0000000000` resolves.

## 9. Tests

Run against PGlite with the real migrations and a fake `Payments` whose clock and answers the test controls. Every rule in §7 gets a test. `test/helpers/db.ts` gives each test a fresh in-process Postgres (`createTestDb()`).

**PGlite is a single connection**, so it runs calls one after another and can't prove the row locks. The race tests below (the first three) need a real Postgres with several connections: they run when `KITTY_TEST_DATABASE_URL` is set and are skipped otherwise, and CI sets it with a Postgres service container. The URL must let its user create databases: each run makes a throwaway one and drops it. `pg` is a dev dependency for these only.

These must exist before a milestone counts as done:

- Two votes at once that would each pass the request: it passes once, and pays once.
- Two `requestSpend` calls at once: one wins, the other gets `request_open`.
- A settle racing a vote at `closes_at`: one result, frozen counts consistent.
- `settle()` and `settleContribution` run twice in a row change nothing the second time.
- A Bachs call that "fails" after Bachs did the work (the fake records it, then throws): the retry uses the same key and the row ends up right.
- Splitting: random amounts and stakes, parts always sum to the whole, TypeScript and SQL agree.
- Ledger: update and delete on `kitty.entries` are refused.
- No balance: a payout isn't attempted, and no key is burned.

The Bachs adapter gets its own tests with a stubbed `fetch`: amounts become naira strings, headers are set, errors map to `BachsError`, webhook signatures verify (v2, older pair, rotated secret, too old, tampered body).

## 10. Build order

Each milestone ends with typecheck, tests and format passing, and one commit.

0. **Scaffold** (done): `package.json` (name `kitty`, `license: MIT`, `type: module`, exports for `.` and `./bachs`), `tsconfig.json`, Prettier, Vitest, the PGlite harness, a GitHub Actions workflow running typecheck, test and format check.
1. **Pools, members and the ledger** (done): `0001_pools.sql`, `migrate`, `createPool`, `addMember`, `getPool` (without settling yet), money helpers.
2. **Contributions** (done): `0002_contributions.sql`, `startContribution`, `settleContribution`, the fake adapter, then `kitty/bachs` (client, `createCheckout`, `getCheckout`, `accountReady`, webhook verification, `handleWebhook`).
3. **Requests and votes** (done): `0003_requests.sql`, `requestSpend`, `vote`, settling, `settle()`, the race tests on a real Postgres.
4. **Payouts** (done): `0004_payouts.sql`, paying passed requests to `holder_bank`, the ledger split, payout webhooks.
5. **Transfers to another account** (done): `0005_transfers.sql`, `account` destinations, routed through the platform (§7, Spending step 2), `canReceiveTransfers` and `transfer` on Bachs.
6. **The Open rules,** each once the user decides. Leaving (done): `0006_leaving.sql`, `onLeave`, `leave`, `setLeaverAccount`, `getLeave`, refunds on Bachs. Changing the holder, closing a pool, changing rules and per-pool fees are still **Open**.
7. **SquadOut integration** happens in the SquadOut repo, not here.

Don't publish to npm. Until the user says otherwise, SquadOut installs kitty from GitHub.

## 11. Commands and housekeeping

- On the user's Windows machine PowerShell blocks `npm.ps1`: use `npm.cmd` (`npm.cmd test`, `npm.cmd run typecheck`, `npm.cmd run build`, `npm.cmd run format`, `npm.cmd run format:check`).
- Format before committing. Commit messages are short imperative sentences (“Add spend requests and votes”).
- Never commit `.env` or keys. Keep a `.env.example` with `BACHS_TEST_API_KEY` and `BACHS_TEST_WEBHOOK_SECRET` (empty) once the Bachs adapter exists; tests never call the real Bachs.
- Docs and code comments: plain English, smart punctuation in prose (’ “ ” …), say why rather than what.
- Keep the README's roadmap and API sketch in step with what's built, and update this file in the same change as any rule it records. `CONTRIBUTING.md` repeats the setup commands and the pull request rules: keep it in step too.
- kitty is MIT licensed (`LICENSE`). Don't copy in code under another licence without asking.
