import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestDb } from './helpers/db.js'

// Checks that the test database can do what kitty's migrations will need:
// its own schema, uuids, bigint money, plpgsql functions that lock a row and
// raise refusal codes, and row level security.

describe('the test database', () => {
  let test: Awaited<ReturnType<typeof createTestDb>>

  beforeEach(async () => {
    test = await createTestDb()
  })

  afterEach(async () => {
    await test.close()
  })

  it('runs Postgres 15 or later', async () => {
    const [row] = await test.db.query<{ version: number }>(
      "select current_setting('server_version_num')::int as version",
    )
    expect(row?.version).toBeGreaterThanOrEqual(150000)
  })

  it('runs a locking plpgsql function in its own schema', async () => {
    await test.pg.exec(`
      create schema kitty;
      create table kitty.pots (
        id uuid primary key default gen_random_uuid(),
        balance_kobo bigint not null default 0
      );
      alter table kitty.pots enable row level security;

      create function kitty.add(p_pot uuid, p_kobo bigint) returns bigint
      language plpgsql as $$
      declare
        v_balance bigint;
      begin
        select balance_kobo into v_balance from kitty.pots where id = p_pot for update;
        if not found then
          raise exception 'not_found';
        end if;
        update kitty.pots set balance_kobo = v_balance + p_kobo where id = p_pot;
        return v_balance + p_kobo;
      end
      $$;
    `)

    const [pot] = await test.db.query<{ id: string }>('insert into kitty.pots default values returning id')
    expect(pot?.id).toMatch(/^[0-9a-f-]{36}$/)

    const [after] = await test.db.query<{ balance: unknown; as_text: string }>(
      'select kitty.add($1, $2) as balance, kitty.add($1, 0)::text as as_text',
      [pot?.id, 1_000_000_000_000],
    )
    // Drivers disagree on bigint: PGlite gives a number, `pg` a string,
    // postgres.js a string or a BigInt. kitty reads every amount through one
    // helper that accepts all three (AGENTS.md §4).
    expect(typeof after?.balance).toBe('number')
    expect(after?.as_text).toBe('1000000000000')

    await expect(test.db.query('select kitty.add($1, 1)', ['00000000-0000-0000-0000-000000000000'])).rejects.toThrow(
      'not_found',
    )
  })
})
