# Contributing to kitty

Thanks for wanting to help. kitty moves real people's money, so the bar is correctness first and everything else second. This page explains how to contribute without wasting your time or ours.

## Where things stand

kitty is **early**: pools, contributions, spend requests with votes and payouts to the holder’s bank are built. [`AGENTS.md`](AGENTS.md) is the spec, for people and coding agents alike. Read it before you write anything, in particular:

- **§4 Hard rules:** breaking one blocks a merge.
- **§7 The money rules,** including the ones marked **Open**.
- **§10 Build order:** work lands milestone by milestone.

## Before you start

- **Open an issue first** for anything bigger than a typo, and say which milestone it belongs to. A pull request that skips ahead in the build order, or builds an **Open** rule, will be asked to wait.
- **Open rules are the maintainer's call.** If you have a view on how leaving a pool, changing the holder or closing a pool should work, argue it in an issue. Please don't settle it in code.
- **No new runtime dependencies** without agreeing it in an issue first.
- kitty stays **a library**, not a hosted service. Ideas that would make it hold its own Bachs account or other apps' keys are out of scope.

## Setting up

You need Node 22.12 or later.

```sh
npm install
npm test               # Vitest against in-process Postgres (PGlite), no Docker needed
npm run typecheck
npm run format         # Prettier: no semicolons, single quotes, 120 columns
```

On Windows, if PowerShell blocks `npm.ps1`, use `npm.cmd` instead.

PGlite is one connection, so it can't show two calls racing. The race tests in `test/race.test.ts` need a real Postgres 15+ and are skipped without one. Point them at a server whose user may create databases (each run makes a throwaway one and drops it), for example:

```sh
docker run -d --rm --name kitty-pg -e POSTGRES_PASSWORD=kitty -p 55432:5432 postgres:17-alpine
KITTY_TEST_DATABASE_URL=postgres://postgres:kitty@localhost:55432/postgres npm test
```

CI always runs them.

Tests never call the real Bachs. If you're working on the Bachs adapter, use a **sandbox** key (`sk_sandbox_…`) in your own `.env`, and never commit it.

## What a good pull request looks like

- **One thing.** One rule, one fix or one milestone step, not a mix.
- **Tests for every money rule you touch,** including the race and replay cases listed in AGENTS.md §9. A change to how money is split or settled without a test for it won't be merged.
- **Amounts in integer kobo,** ledger entries never edited, and state changes made in one locked SQL function. If you find yourself doing read-then-write from TypeScript, stop and look at §4 again.
- **Docs in the same change.** If you change a rule, update AGENTS.md. If you change the public API or finish a milestone, update the README.
- **Typecheck, tests and the format check pass.**
- **Commit messages** are short imperative sentences: “Add spend requests and votes”, not “added stuff”.

## Reporting a security problem

Please **don't open a public issue** for anything that could let money move without a passing vote, let someone read a pool they're not in, or leak a key. Report it privately through the repository's **Security** tab (“Report a vulnerability”), with steps to reproduce. You'll get a reply before anything is made public.

## Licence

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE), the same as the rest of kitty.
