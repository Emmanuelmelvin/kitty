-- kitty 0003: spending requests and votes.
--
-- A member asks to spend from the pool; the members at that moment vote. A
-- request passes once `need` say yes, fails once that can't happen, and at
-- `closes_at` everyone silent counts as the pool's `silence_counts_as`. Only
-- one request per pool is open (voting, passed or paying) at a time. Paying a
-- passed request comes in a later migration.

create table kitty.requests (
  id uuid primary key default gen_random_uuid(),
  pool_id uuid not null references kitty.pools (id),
  requested_by text not null,
  amount_kobo bigint not null check (amount_kobo > 0 and amount_kobo <= 1000000000),
  -- The provider's payout fee, set aside with the amount when the request opens.
  fee_kobo bigint not null check (fee_kobo >= 0),
  purpose text not null check (length(purpose) between 1 and 120 and purpose = btrim(purpose)),
  destination jsonb not null check (destination = '{"kind": "holder_bank"}'::jsonb),
  status text not null default 'voting'
    check (status in ('voting', 'passed', 'failed', 'paying', 'paid', 'payout_failed')),
  voters int not null check (voters > 0),
  need int not null,
  -- Frozen when it settles; counted live from votes while voting.
  yes int,
  no int,
  closes_at timestamptz not null,
  settled_at timestamptz,
  payout_id text,
  transfer_id text,
  attempts int not null default 0,
  failure_reason text,
  created_at timestamptz not null default now(),
  check (need between 1 and voters),
  check ((status = 'voting') = (settled_at is null)),
  check ((status = 'voting') = (yes is null and no is null)),
  check (status = 'voting' or yes + no <= voters),
  foreign key (pool_id, requested_by) references kitty.members (pool_id, member_ref)
);

-- One open request per pool: the balance never has two spends against it.
create unique index requests_one_open on kitty.requests (pool_id) where status in ('voting', 'passed', 'paying');
create index requests_voting_due on kitty.requests (closes_at) where status = 'voting';
create index requests_pool on kitty.requests (pool_id, created_at);

-- Who may vote: the pool's active members when the request opened, frozen.
create table kitty.request_voters (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references kitty.requests (id),
  member_ref text not null,
  created_at timestamptz not null default now(),
  unique (request_id, member_ref)
);

create table kitty.votes (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null,
  member_ref text not null,
  yes boolean not null,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (request_id, member_ref),
  foreign key (request_id, member_ref) references kitty.request_voters (request_id, member_ref)
);

alter table kitty.entries
  add constraint entries_request foreign key (request_id) references kitty.requests (id);

-- Reading ---------------------------------------------------------------------

-- A request as `p_viewer` sees it: counts, never who voted which way, plus
-- the viewer's own vote and whether they may vote.
create function kitty.request_json(r kitty.requests, p_viewer text) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'id', r.id,
    'pool_id', r.pool_id,
    'requested_by', r.requested_by,
    'amount_kobo', r.amount_kobo,
    'fee_kobo', r.fee_kobo,
    'purpose', r.purpose,
    'destination', r.destination,
    'status', r.status,
    'voters', r.voters,
    'need', r.need,
    'yes', coalesce(r.yes, (select count(*) from kitty.votes v where v.request_id = r.id and v.yes)),
    'no', coalesce(r.no, (select count(*) from kitty.votes v where v.request_id = r.id and not v.yes)),
    'closes_at', r.closes_at,
    'settled_at', r.settled_at,
    'created_at', r.created_at,
    'viewer_vote', (select v.yes from kitty.votes v where v.request_id = r.id and v.member_ref = p_viewer),
    'viewer_can_vote', exists (
      select 1 from kitty.request_voters rv where rv.request_id = r.id and rv.member_ref = p_viewer
    )
  )
$$;

-- The open request (if any) first, then the ten most recent others.
create function kitty.pool_requests(p_pool uuid, p_viewer text) returns jsonb
language sql stable as $$
  select coalesce(
    jsonb_agg(kitty.request_json(r.request, p_viewer) order by r.open desc, (r.request).created_at desc),
    '[]'::jsonb
  )
  from (
    (select q as request, true as open from kitty.requests q
     where q.pool_id = p_pool and q.status in ('voting', 'passed', 'paying'))
    union all
    (select q as request, false as open from kitty.requests q
     where q.pool_id = p_pool and q.status not in ('voting', 'passed', 'paying')
     order by q.created_at desc
     limit 10)
  ) r
$$;

-- Settling --------------------------------------------------------------------

-- Settles one request. The caller holds the pool row's lock. Returns the
-- status after.
create function kitty.settle_request_locked(p_request uuid) returns text
language plpgsql as $$
declare
  v_request kitty.requests;
  v_pool kitty.pools;
  v_yes int;
  v_no int;
  v_silent int;
  v_status text;
begin
  select * into v_request from kitty.requests where id = p_request for update;
  if v_request.status <> 'voting' then
    return v_request.status;
  end if;
  select * into v_pool from kitty.pools where id = v_request.pool_id;

  select count(*) filter (where yes), count(*) filter (where not yes)
  into v_yes, v_no
  from kitty.votes where request_id = p_request;

  if now() >= v_request.closes_at then
    v_silent := v_request.voters - v_yes - v_no;
    if v_pool.silence_counts_as = 'yes' then
      v_yes := v_yes + v_silent;
    else
      v_no := v_no + v_silent;
    end if;
  end if;

  if v_yes >= v_request.need then
    v_status := 'passed';
  elsif v_no > v_request.voters - v_request.need then
    v_status := 'failed';
  else
    return 'voting';
  end if;

  -- Frozen as they stood when it was decided (silence included only if its
  -- time was up). Voters who hadn't voted by then are in neither count.
  update kitty.requests
  set status = v_status, yes = v_yes, no = v_no, settled_at = now()
  where id = p_request;
  return v_status;
end
$$;

-- Settles a pool's open request if it's voting. Locks the pool first, like
-- every other change to it.
create function kitty.settle_pool_requests(p_pool uuid) returns text
language plpgsql as $$
declare
  v_request uuid;
begin
  perform 1 from kitty.pools where id = p_pool for update;
  select id into v_request from kitty.requests where pool_id = p_pool and status = 'voting';
  if v_request is null then
    return null;
  end if;
  return kitty.settle_request_locked(v_request);
end
$$;

-- Pools with a voting request whose time is up, oldest first, for the sweep.
create function kitty.due_request_pools(p_limit int) returns setof uuid
language sql stable as $$
  select pool_id from kitty.requests
  where status = 'voting' and closes_at <= now()
  order by closes_at
  limit p_limit
$$;

-- Asking to spend ---------------------------------------------------------------

create function kitty.request_spend(
  p_pool uuid,
  p_by text,
  p_amount bigint,
  p_purpose text,
  p_destination jsonb,
  p_fee bigint
) returns jsonb
language plpgsql as $$
declare
  v_pool kitty.pools;
  v_purpose text := btrim(coalesce(p_purpose, ''));
  v_balance bigint;
  v_voters int;
  v_request kitty.requests;
begin
  select * into v_pool from kitty.pools where id = p_pool for update;
  if not found then
    perform kitty.refuse('not_found');
  end if;
  if not exists (
    select 1 from kitty.members where pool_id = p_pool and member_ref = p_by and left_at is null
  ) then
    perform kitty.refuse('not_member');
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 1000000000 then
    perform kitty.refuse('amount_bad');
  end if;
  if length(v_purpose) not between 1 and 120 then
    perform kitty.refuse('purpose_bad');
  end if;
  if p_destination is distinct from '{"kind": "holder_bank"}'::jsonb then
    perform kitty.refuse('destination_bad');
  end if;

  -- A voting request whose time is up may settle now and free the pool.
  perform kitty.settle_request_locked(id) from kitty.requests where pool_id = p_pool and status = 'voting';
  if exists (select 1 from kitty.requests where pool_id = p_pool and status in ('voting', 'passed', 'paying')) then
    perform kitty.refuse('request_open');
  end if;

  select coalesce(sum(amount_kobo), 0) into v_balance from kitty.entries where pool_id = p_pool;
  if p_amount + p_fee > v_balance then
    perform kitty.refuse('insufficient_balance');
  end if;

  select count(*) into v_voters from kitty.members where pool_id = p_pool and left_at is null;
  insert into kitty.requests (
    pool_id, requested_by, amount_kobo, fee_kobo, purpose, destination, voters, need, closes_at
  ) values (
    p_pool, p_by, p_amount, p_fee, v_purpose, p_destination, v_voters,
    ceil(v_pool.quorum * v_voters)::int, now() + make_interval(hours => v_pool.silence_hours)
  ) returning * into v_request;

  insert into kitty.request_voters (request_id, member_ref)
  select v_request.id, member_ref from kitty.members where pool_id = p_pool and left_at is null;

  -- Asking counts as a yes.
  insert into kitty.votes (request_id, member_ref, yes) values (v_request.id, p_by, true);
  perform kitty.settle_request_locked(v_request.id);

  select * into v_request from kitty.requests where id = v_request.id;
  return kitty.request_json(v_request, p_by);
end
$$;

-- Voting ----------------------------------------------------------------------

-- p_yes null takes the vote back.
create function kitty.vote(p_request uuid, p_member text, p_yes boolean) returns jsonb
language plpgsql as $$
declare
  v_pool uuid;
  v_request kitty.requests;
begin
  select pool_id into v_pool from kitty.requests where id = p_request;
  if not found then
    perform kitty.refuse('not_found');
  end if;
  perform 1 from kitty.pools where id = v_pool for update;

  if not exists (select 1 from kitty.request_voters where request_id = p_request and member_ref = p_member) then
    perform kitty.refuse('not_voter');
  end if;
  -- Its time may be up: settle it before taking a vote it no longer needs.
  if kitty.settle_request_locked(p_request) <> 'voting' then
    perform kitty.refuse('closed');
  end if;

  if p_yes is null then
    delete from kitty.votes where request_id = p_request and member_ref = p_member;
  else
    insert into kitty.votes (request_id, member_ref, yes) values (p_request, p_member, p_yes)
    on conflict (request_id, member_ref) do update set yes = excluded.yes, updated_at = now();
  end if;
  perform kitty.settle_request_locked(p_request);

  select * into v_request from kitty.requests where id = p_request;
  return kitty.request_json(v_request, p_member);
end
$$;

select kitty.lock_down();

insert into kitty.migrations (name) values ('0003_requests');
