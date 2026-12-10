-- kitty 0001: pools, members and the ledger.
--
-- Run by `migrate(db)`, or by hand in file-name order. Each file records
-- itself in kitty.migrations, so both ways agree on what has run. A file runs
-- as one implicit transaction (one simple query), so it applies whole or not
-- at all.

create schema if not exists kitty;

create table kitty.migrations (
  name text primary key,
  applied_at timestamptz not null default now()
);

-- Refusals ------------------------------------------------------------------

-- Business refusals are raised with SQLSTATE KT001 and the refusal code as the
-- message (`not_member`, `ref_taken` …). The TypeScript side turns them into
-- `{ ok: false, code }`; any other error is a bug or an outage and is thrown.
create function kitty.refuse(p_code text) returns void
language plpgsql as $$
begin
  raise exception using errcode = 'KT001', message = p_code;
end
$$;

-- Pools and members -----------------------------------------------------------

create table kitty.pools (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique check (length(ref) between 1 and 200),
  holder_ref text not null,
  holder_account_id text not null check (length(holder_account_id) between 1 and 200),
  quorum numeric not null check (quorum >= 0.5 and quorum <= 1),
  silence_hours int not null check (silence_hours between 1 and 168),
  silence_counts_as text not null check (silence_counts_as in ('yes', 'no')),
  -- ₦1 to ₦10,000,000.
  min_contribution_kobo bigint not null check (min_contribution_kobo between 100 and 1000000000),
  fee_bps int not null check (fee_bps between 0 and 1000),
  currency text not null default 'NGN' check (currency = 'NGN'),
  status text not null default 'open' check (status in ('open')),
  created_at timestamptz not null default now()
);

create table kitty.members (
  id uuid primary key default gen_random_uuid(),
  pool_id uuid not null references kitty.pools (id),
  member_ref text not null check (length(member_ref) between 1 and 200),
  -- Join order: ties in a split go to the earliest-joined member.
  seq bigint generated always as identity,
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  created_at timestamptz not null default now(),
  unique (pool_id, member_ref)
);

-- The holder is always one of the pool's members. Deferred, because a pool is
-- created before its members, in the same transaction.
alter table kitty.pools
  add constraint pools_holder_is_member foreign key (id, holder_ref)
  references kitty.members (pool_id, member_ref) deferrable initially deferred;

-- The ledger ------------------------------------------------------------------

-- Every movement of money, one row per member. Balance and stakes are always
-- sums of these rows and never stored. Append-only: a mistake is fixed with a
-- reversing entry. contribution_id and request_id get their foreign keys in
-- the migrations that add those tables.
create table kitty.entries (
  id uuid primary key default gen_random_uuid(),
  pool_id uuid not null references kitty.pools (id),
  member_ref text not null,
  kind text not null check (kind in ('contribution', 'spend', 'payout_fee', 'reversal')),
  amount_kobo bigint not null check (amount_kobo <> 0),
  currency text not null default 'NGN' check (currency = 'NGN'),
  contribution_id uuid,
  request_id uuid,
  created_at timestamptz not null default now(),
  foreign key (pool_id, member_ref) references kitty.members (pool_id, member_ref)
);

create index entries_pool_member on kitty.entries (pool_id, member_ref);

create function kitty.entries_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'kitty.entries is append-only: write a reversing entry instead'
    using errcode = 'KT002';
end
$$;

create trigger entries_no_update_or_delete
  before update or delete on kitty.entries
  for each row execute function kitty.entries_append_only();

create trigger entries_no_truncate
  before truncate on kitty.entries
  for each statement execute function kitty.entries_append_only();

-- Splitting money ---------------------------------------------------------------

-- Splits p_total kobo across p_weights by largest remainder, so the parts
-- always add up to p_total exactly. Ties go to the lowest index, so callers
-- pass weights in join order. Mirrors splitKobo() in src/money.ts; the tests
-- check the two agree.
create function kitty.split_kobo(p_total bigint, p_weights bigint[]) returns bigint[]
language plpgsql immutable as $$
declare
  v_n int := coalesce(array_length(p_weights, 1), 0);
  v_sum numeric := 0;
  v_parts bigint[] := '{}';
  v_given bigint := 0;
  v_i int;
begin
  if p_total is null or p_total < 0 then
    raise exception 'split_kobo: the total must be 0 or more, got %', p_total;
  end if;
  if v_n = 0 then
    raise exception 'split_kobo: there must be at least one weight';
  end if;
  for v_i in 1 .. v_n loop
    if p_weights[v_i] is null or p_weights[v_i] < 0 then
      raise exception 'split_kobo: weights must be 0 or more, got %', p_weights[v_i];
    end if;
    v_sum := v_sum + p_weights[v_i];
  end loop;
  if v_sum = 0 then
    raise exception 'split_kobo: the weights add up to 0';
  end if;

  for v_i in 1 .. v_n loop
    v_parts := v_parts || floor(p_total::numeric * p_weights[v_i] / v_sum)::bigint;
    v_given := v_given + v_parts[v_i];
  end loop;

  for v_i in
    select t.idx::int
    from unnest(p_weights) with ordinality as t (weight, idx)
    order by mod(p_total::numeric * t.weight, v_sum) desc, t.idx
    limit p_total - v_given
  loop
    v_parts[v_i] := v_parts[v_i] + 1;
  end loop;

  return v_parts;
end
$$;

-- Creating a pool -------------------------------------------------------------

create function kitty.create_pool(
  p_ref text,
  p_holder_ref text,
  p_holder_account_id text,
  p_members text[],
  p_quorum numeric,
  p_silence_hours int,
  p_silence_counts_as text,
  p_min_contribution_kobo bigint,
  p_fee_bps int
) returns uuid
language plpgsql as $$
declare
  v_pool uuid;
  v_member text;
begin
  if p_ref is null or length(p_ref) not between 1 and 200 then
    perform kitty.refuse('ref_bad');
  end if;
  if p_members is null or coalesce(array_length(p_members, 1), 0) not between 2 and 50 then
    perform kitty.refuse('members_bad');
  end if;
  if exists (select 1 from unnest(p_members) as m (ref) where m.ref is null or length(m.ref) not between 1 and 200) then
    perform kitty.refuse('member_ref_bad');
  end if;
  if (select count(distinct m.ref) from unnest(p_members) as m (ref)) <> array_length(p_members, 1) then
    perform kitty.refuse('members_duplicate');
  end if;
  if p_holder_ref is null or not (p_holder_ref = any (p_members)) then
    perform kitty.refuse('holder_not_member');
  end if;
  if p_holder_account_id is null or length(p_holder_account_id) not between 1 and 200 then
    perform kitty.refuse('holder_account_bad');
  end if;
  if p_quorum is null or p_quorum < 0.5 or p_quorum > 1
    or p_silence_hours is null or p_silence_hours not between 1 and 168
    or p_silence_counts_as is null or p_silence_counts_as not in ('yes', 'no')
    or p_min_contribution_kobo is null or p_min_contribution_kobo not between 100 and 1000000000
  then
    perform kitty.refuse('rules_bad');
  end if;

  begin
    insert into kitty.pools (
      ref, holder_ref, holder_account_id, quorum, silence_hours, silence_counts_as,
      min_contribution_kobo, fee_bps
    ) values (
      p_ref, p_holder_ref, p_holder_account_id, p_quorum, p_silence_hours, p_silence_counts_as,
      p_min_contribution_kobo, p_fee_bps
    ) returning id into v_pool;
  exception when unique_violation then
    perform kitty.refuse('ref_taken');
  end;

  -- One at a time, so seq follows the order the app gave.
  foreach v_member in array p_members loop
    insert into kitty.members (pool_id, member_ref) values (v_pool, v_member);
  end loop;

  return v_pool;
end
$$;

-- Adding a member -------------------------------------------------------------

create function kitty.add_member(p_pool uuid, p_by text, p_member_ref text) returns void
language plpgsql as $$
begin
  perform 1 from kitty.pools where id = p_pool for update;
  if not found then
    perform kitty.refuse('not_found');
  end if;
  if not exists (
    select 1 from kitty.members where pool_id = p_pool and member_ref = p_by and left_at is null
  ) then
    perform kitty.refuse('not_member');
  end if;
  if p_member_ref is null or length(p_member_ref) not between 1 and 200 then
    perform kitty.refuse('member_ref_bad');
  end if;
  if exists (select 1 from kitty.members where pool_id = p_pool and member_ref = p_member_ref) then
    perform kitty.refuse('already_member');
  end if;
  if (select count(*) from kitty.members where pool_id = p_pool and left_at is null) >= 50 then
    perform kitty.refuse('pool_full');
  end if;

  insert into kitty.members (pool_id, member_ref) values (p_pool, p_member_ref);
end
$$;

-- Reading a pool --------------------------------------------------------------

-- What one member may see of a pool, as jsonb (so bigint sums arrive as JSON
-- numbers whatever the driver). Members are listed in join order.
create function kitty.pool_view(p_pool uuid, p_viewer text) returns jsonb
language plpgsql stable as $$
declare
  v_pool kitty.pools;
begin
  select * into v_pool from kitty.pools where id = p_pool;
  if not found then
    perform kitty.refuse('not_found');
  end if;
  if not exists (
    select 1 from kitty.members where pool_id = p_pool and member_ref = p_viewer and left_at is null
  ) then
    perform kitty.refuse('not_member');
  end if;

  return jsonb_build_object(
    'id', v_pool.id,
    'ref', v_pool.ref,
    'holder_ref', v_pool.holder_ref,
    'currency', v_pool.currency,
    'status', v_pool.status,
    'fee_bps', v_pool.fee_bps,
    'created_at', v_pool.created_at,
    'rules', jsonb_build_object(
      'quorum', v_pool.quorum,
      'silence_hours', v_pool.silence_hours,
      'silence_counts_as', v_pool.silence_counts_as,
      'min_contribution_kobo', v_pool.min_contribution_kobo
    ),
    'balance_kobo', (select coalesce(sum(e.amount_kobo), 0) from kitty.entries e where e.pool_id = p_pool),
    'members', (
      select coalesce(
        jsonb_agg(
          jsonb_build_object(
            'member_ref', m.member_ref,
            'joined_at', m.joined_at,
            'stake_kobo', coalesce(s.stake, 0)
          )
          order by m.seq
        ),
        '[]'::jsonb
      )
      from kitty.members m
      left join (
        select e.member_ref, sum(e.amount_kobo) as stake
        from kitty.entries e
        where e.pool_id = p_pool
        group by e.member_ref
      ) s on s.member_ref = m.member_ref
      where m.pool_id = p_pool and m.left_at is null
    )
  );
end
$$;

-- Locking the schema down -------------------------------------------------------

-- Only the app's server, through the Db adapter, gets into kitty. Row level
-- security is on with no policies, and every grant is taken away from PUBLIC
-- and from Supabase's API roles, in case someone exposes the schema. New
-- functions are executable by PUBLIC by default, so every migration ends by
-- calling this again.
create function kitty.lock_down() returns void
language plpgsql as $$
declare
  v_table text;
  v_role text;
begin
  for v_table in select tablename from pg_tables where schemaname = 'kitty' loop
    execute format('alter table kitty.%I enable row level security', v_table);
  end loop;

  revoke all on schema kitty from public;
  revoke all on all tables in schema kitty from public;
  revoke all on all sequences in schema kitty from public;
  revoke execute on all functions in schema kitty from public;

  foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = v_role) then
      execute format('revoke all on schema kitty from %I', v_role);
      execute format('revoke all on all tables in schema kitty from %I', v_role);
      execute format('revoke all on all sequences in schema kitty from %I', v_role);
      execute format('revoke execute on all functions in schema kitty from %I', v_role);
    end if;
  end loop;
end
$$;

select kitty.lock_down();

insert into kitty.migrations (name) values ('0001_pools');
