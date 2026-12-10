-- kitty 0002: contributions, members paying into a pool.
--
-- A contribution starts `pending` with a checkout at the payment provider: a
-- destination charge into the holder's account. It becomes `confirmed` only
-- once the server has asked the provider and seen the checkout completed for
-- its amount, and only then is a ledger entry written. `expired` means the
-- checkout ran out unpaid; a payment that still lands afterwards confirms it.

create table kitty.contributions (
  id uuid primary key default gen_random_uuid(),
  pool_id uuid not null references kitty.pools (id),
  member_ref text not null,
  amount_kobo bigint not null check (amount_kobo > 0 and amount_kobo <= 1000000000),
  platform_fee_kobo bigint not null check (platform_fee_kobo >= 0),
  -- What actually lands in the pool, and so what the member's stake grows by.
  net_kobo bigint not null,
  currency text not null default 'NGN' check (currency = 'NGN'),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'expired')),
  checkout_id text unique,
  checkout_url text,
  payment_id text,
  expires_at timestamptz not null,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  check (net_kobo = amount_kobo - platform_fee_kobo and net_kobo > 0),
  check ((status = 'confirmed') = (confirmed_at is not null)),
  foreign key (pool_id, member_ref) references kitty.members (pool_id, member_ref)
);

-- One waiting checkout per member per pool: the provider can't cancel one,
-- so a second tap goes back to the first.
create unique index contributions_one_pending
  on kitty.contributions (pool_id, member_ref) where status = 'pending';

create index contributions_pending_due on kitty.contributions (expires_at) where status = 'pending';

-- Each contribution is credited once, whatever retries or webhooks repeat.
alter table kitty.entries
  add constraint entries_contribution foreign key (contribution_id) references kitty.contributions (id);
create unique index entries_one_per_contribution
  on kitty.entries (contribution_id) where kind = 'contribution';
alter table kitty.entries
  add constraint entries_contribution_has_id check ((kind = 'contribution') = (contribution_id is not null));

-- The contribution's columns, as the TypeScript side reads them.
create function kitty.contribution_json(c kitty.contributions) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'id', c.id,
    'pool_id', c.pool_id,
    'member_ref', c.member_ref,
    'amount_kobo', c.amount_kobo,
    'platform_fee_kobo', c.platform_fee_kobo,
    'net_kobo', c.net_kobo,
    'status', c.status,
    'checkout_id', c.checkout_id,
    'checkout_url', c.checkout_url,
    'payment_id', c.payment_id,
    'expires_at', c.expires_at,
    'confirmed_at', c.confirmed_at,
    'created_at', c.created_at
  )
$$;

-- Starting one ------------------------------------------------------------------

-- Returns the contribution to take the member to, plus `resumed` when it's
-- one they had already started (the amount may then differ from p_amount),
-- and the holder's account to pay into. A waiting row whose time ran out
-- without a checkout is expired here; one with a checkout is left for the
-- caller to settle first, since it may have been paid.
create function kitty.start_contribution(p_pool uuid, p_member text, p_amount bigint) returns jsonb
language plpgsql as $$
declare
  v_pool kitty.pools;
  v_row kitty.contributions;
  v_fee bigint;
begin
  select * into v_pool from kitty.pools where id = p_pool for update;
  if not found then
    perform kitty.refuse('not_found');
  end if;
  if not exists (
    select 1 from kitty.members where pool_id = p_pool and member_ref = p_member and left_at is null
  ) then
    perform kitty.refuse('not_member');
  end if;

  select * into v_row from kitty.contributions
  where pool_id = p_pool and member_ref = p_member and status = 'pending'
  for update;
  if found and v_row.checkout_id is null and v_row.expires_at <= now() then
    update kitty.contributions set status = 'expired' where id = v_row.id;
  elsif found then
    return jsonb_build_object(
      'contribution', kitty.contribution_json(v_row),
      'resumed', true,
      'holder_account_id', v_pool.holder_account_id
    );
  end if;

  if p_amount is null or p_amount < v_pool.min_contribution_kobo or p_amount > 1000000000 then
    perform kitty.refuse('amount_bad');
  end if;

  v_fee := floor(p_amount * v_pool.fee_bps / 10000.0);
  insert into kitty.contributions (pool_id, member_ref, amount_kobo, platform_fee_kobo, net_kobo, expires_at)
  values (p_pool, p_member, p_amount, v_fee, p_amount - v_fee, now() + interval '35 minutes')
  returning * into v_row;

  return jsonb_build_object(
    'contribution', kitty.contribution_json(v_row),
    'resumed', false,
    'holder_account_id', v_pool.holder_account_id
  );
end
$$;

-- Saves the checkout the provider made for a contribution. Repeating it with
-- the same checkout is fine (an idempotent retry); a different one is a bug.
create function kitty.attach_checkout(p_id uuid, p_checkout_id text, p_checkout_url text) returns void
language plpgsql as $$
declare
  v_row kitty.contributions;
begin
  select * into v_row from kitty.contributions where id = p_id for update;
  if not found then
    raise exception 'attach_checkout: no contribution %', p_id;
  end if;
  if v_row.checkout_id is not null and v_row.checkout_id <> p_checkout_id then
    raise exception 'attach_checkout: contribution % already has checkout %', p_id, v_row.checkout_id;
  end if;
  update kitty.contributions
  set checkout_id = p_checkout_id, checkout_url = p_checkout_url
  where id = p_id;
end
$$;

-- Settling one ------------------------------------------------------------------

-- Confirms a contribution the provider says is paid, and credits the member,
-- once. Works on an expired row too: the money arrived. Returns the row.
create function kitty.confirm_contribution(p_id uuid, p_checkout_id text, p_payment_id text) returns jsonb
language plpgsql as $$
declare
  v_row kitty.contributions;
begin
  select * into v_row from kitty.contributions where id = p_id for update;
  if not found then
    raise exception 'confirm_contribution: no contribution %', p_id;
  end if;
  if v_row.checkout_id is not null and v_row.checkout_id <> p_checkout_id then
    raise exception 'confirm_contribution: contribution % has checkout %, not %', p_id, v_row.checkout_id, p_checkout_id;
  end if;
  if v_row.status = 'confirmed' then
    return kitty.contribution_json(v_row);
  end if;

  update kitty.contributions
  set status = 'confirmed', confirmed_at = now(), checkout_id = p_checkout_id, payment_id = p_payment_id
  where id = p_id
  returning * into v_row;

  insert into kitty.entries (pool_id, member_ref, kind, amount_kobo, contribution_id)
  values (v_row.pool_id, v_row.member_ref, 'contribution', v_row.net_kobo, v_row.id);

  return kitty.contribution_json(v_row);
end
$$;

-- Marks a waiting contribution expired once the provider says its checkout
-- ended unpaid (or, with no checkout, once its time ran out). Returns the row.
create function kitty.expire_contribution(p_id uuid) returns jsonb
language plpgsql as $$
declare
  v_row kitty.contributions;
begin
  update kitty.contributions set status = 'expired'
  where id = p_id and status = 'pending'
  returning * into v_row;
  if not found then
    select * into v_row from kitty.contributions where id = p_id;
  end if;
  return kitty.contribution_json(v_row);
end
$$;

-- Reading -----------------------------------------------------------------------

-- A contribution by id or by checkout, or null.
create function kitty.find_contribution(p_id uuid, p_checkout_id text) returns jsonb
language sql stable as $$
  select kitty.contribution_json(c)
  from kitty.contributions c
  where (p_id is not null and c.id = p_id) or (p_id is null and c.checkout_id = p_checkout_id)
$$;

-- Waiting contributions worth asking the provider about. For one member (who
-- is looking at the pool, or starting again), all of theirs: they may have
-- just paid. For a sweep, any whose time ran out and any with a checkout
-- older than two minutes (its webhook may be lost). Oldest first.
create function kitty.due_contributions(p_pool uuid, p_member text, p_limit int) returns setof jsonb
language sql stable as $$
  select kitty.contribution_json(c)
  from kitty.contributions c
  where c.status = 'pending'
    and (p_pool is null or c.pool_id = p_pool)
    and (p_member is null or c.member_ref = p_member)
    and (
      p_member is not null
      or c.expires_at <= now()
      or (c.checkout_id is not null and c.created_at <= now() - interval '2 minutes')
    )
  order by c.created_at
  limit p_limit
$$;

-- A member's own contributions to a pool, newest first (for getPool).
create function kitty.member_contributions(p_pool uuid, p_member text) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(kitty.contribution_json(c) order by c.created_at desc), '[]'::jsonb)
  from kitty.contributions c
  where c.pool_id = p_pool and c.member_ref = p_member
$$;

select kitty.lock_down();

insert into kitty.migrations (name) values ('0002_contributions');
