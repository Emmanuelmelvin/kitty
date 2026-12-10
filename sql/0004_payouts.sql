-- kitty 0004: paying passed requests out to the holder's bank.
--
-- Paying is a state machine, one locked SQL call per step, with the provider
-- call in between and no transaction held across it:
--
--   passed ──claim──▶ paying (attempts + 1) ──provider──▶ record:
--     pending: paying, with the payout id saved, until the provider says more
--     paid:    paid, and the ledger written (split across members by stake)
--     failed:  back to passed for another attempt, or payout_failed after 3
--
-- The provider call's idempotency key comes from the request id and the
-- attempt, so a process that dies mid-call replays the same call next run.

alter table kitty.requests
  add column paid_at timestamptz,
  add constraint requests_paid_at check ((status = 'paid') = (paid_at is not null));

create index requests_paying on kitty.requests (settled_at) where status in ('passed', 'paying');
create index requests_payout on kitty.requests (payout_id) where payout_id is not null;

-- A request's spend and fee are written once per member, never twice.
create unique index entries_one_per_request_member
  on kitty.entries (request_id, member_ref, kind) where request_id is not null;

-- How many failed payouts before a request stops trying and waits for a person.
create function kitty.max_payout_attempts() returns int
language sql immutable as $$ select 3 $$;

-- Reading -----------------------------------------------------------------------

-- What the engine needs to pay a request: never shown to members.
create function kitty.payout_json(r kitty.requests) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'id', r.id,
    'pool_id', r.pool_id,
    'status', r.status,
    'amount_kobo', r.amount_kobo,
    'fee_kobo', r.fee_kobo,
    'purpose', r.purpose,
    'attempts', r.attempts,
    'payout_id', r.payout_id,
    'holder_account_id', (select p.holder_account_id from kitty.pools p where p.id = r.pool_id)
  )
$$;

-- A request by id or, with no id, by its current payout id; or null.
create function kitty.find_payout(p_request uuid, p_payout_id text) returns jsonb
language sql stable as $$
  select kitty.payout_json(r)
  from kitty.requests r
  where (p_request is not null and r.id = p_request) or (p_request is null and r.payout_id = p_payout_id)
$$;

-- Requests waiting to be paid (passed) or being paid (paying), longest
-- waiting first; for one pool, or across every pool for the sweep.
create function kitty.due_payouts(p_pool uuid, p_limit int) returns setof jsonb
language sql stable as $$
  select kitty.payout_json(r)
  from kitty.requests r
  where r.status in ('passed', 'paying') and (p_pool is null or r.pool_id = p_pool)
  order by r.settled_at
  limit p_limit
$$;

-- One request as a member sees it, or null.
create function kitty.find_request(p_request uuid, p_viewer text) returns jsonb
language sql stable as $$
  select kitty.request_json(r, p_viewer) from kitty.requests r where r.id = p_request
$$;

-- What members see of a request, now with when it was paid and why paying it
-- failed. Still counts only, never who voted which way.
create or replace function kitty.request_json(r kitty.requests, p_viewer text) returns jsonb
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
    'paid_at', r.paid_at,
    'failure_reason', r.failure_reason,
    'created_at', r.created_at,
    'viewer_vote', (select v.yes from kitty.votes v where v.request_id = r.id and v.member_ref = p_viewer),
    'viewer_can_vote', exists (
      select 1 from kitty.request_voters rv where rv.request_id = r.id and rv.member_ref = p_viewer
    )
  )
$$;

-- Paying ------------------------------------------------------------------------

-- Starts an attempt at paying a passed request: paying, attempts + 1. A
-- request someone else already claimed (or settled) is returned as it is, so
-- the caller carries on from wherever it now stands.
create function kitty.claim_payout(p_request uuid) returns jsonb
language plpgsql as $$
declare
  v_pool uuid;
  v_request kitty.requests;
begin
  select pool_id into v_pool from kitty.requests where id = p_request;
  if not found then
    raise exception 'claim_payout: no request %', p_request;
  end if;
  perform 1 from kitty.pools where id = v_pool for update;

  update kitty.requests
  set status = 'paying', attempts = attempts + 1, payout_id = null, failure_reason = null
  where id = p_request and status = 'passed'
  returning * into v_request;
  if not found then
    select * into v_request from kitty.requests where id = p_request;
  end if;
  return kitty.payout_json(v_request);
end
$$;

-- Writes a paid request into the ledger: the amount as `spend` entries, split
-- across members by stake (largest remainder, ties to the earliest joined),
-- then the provider's fee as `payout_fee` entries, split by what each stake
-- is after the spend. Splitting the fee by the stakes left means no stake can
-- go below zero. The caller holds the pool row's lock.
create function kitty.write_spend_entries(r kitty.requests) returns void
language plpgsql as $$
declare
  v_members text[];
  v_stakes bigint[];
  v_balance bigint;
  v_parts bigint[];
  v_i int;
begin
  select
    array_agg(m.member_ref order by m.seq),
    array_agg(greatest(coalesce(s.stake, 0), 0)::bigint order by m.seq)
  into v_members, v_stakes
  from kitty.members m
  left join (
    select member_ref, sum(amount_kobo) as stake from kitty.entries where pool_id = r.pool_id group by member_ref
  ) s on s.member_ref = m.member_ref
  where m.pool_id = r.pool_id;

  select coalesce(sum(x), 0) into v_balance from unnest(v_stakes) as x;
  if v_balance < r.amount_kobo + r.fee_kobo then
    -- Only one request is open per pool and the balance was checked when it
    -- opened, so this is a bug, not a refusal.
    raise exception 'write_spend_entries: pool % holds % kobo, request % needs %',
      r.pool_id, v_balance, r.id, r.amount_kobo + r.fee_kobo;
  end if;

  v_parts := kitty.split_kobo(r.amount_kobo, v_stakes);
  for v_i in 1 .. array_length(v_members, 1) loop
    if v_parts[v_i] > 0 then
      insert into kitty.entries (pool_id, member_ref, kind, amount_kobo, request_id)
      values (r.pool_id, v_members[v_i], 'spend', -v_parts[v_i], r.id);
      v_stakes[v_i] := v_stakes[v_i] - v_parts[v_i];
    end if;
  end loop;

  if r.fee_kobo > 0 then
    v_parts := kitty.split_kobo(r.fee_kobo, v_stakes);
    for v_i in 1 .. array_length(v_members, 1) loop
      if v_parts[v_i] > 0 then
        insert into kitty.entries (pool_id, member_ref, kind, amount_kobo, request_id)
        values (r.pool_id, v_members[v_i], 'payout_fee', -v_parts[v_i], r.id);
      end if;
    end loop;
  end if;
end
$$;

-- Records what the provider said about attempt p_attempt. Ignored (the row is
-- returned as it is) when the request has moved on: already paid, or onto a
-- later attempt. `paid` writes the ledger in the same call, once.
create function kitty.record_payout(
  p_request uuid,
  p_attempt int,
  p_payout_id text,
  p_status text,
  p_failure_reason text
) returns jsonb
language plpgsql as $$
declare
  v_pool uuid;
  v_request kitty.requests;
begin
  if p_status not in ('pending', 'paid', 'failed') then
    raise exception 'record_payout: unknown status %', p_status;
  end if;
  select pool_id into v_pool from kitty.requests where id = p_request;
  if not found then
    raise exception 'record_payout: no request %', p_request;
  end if;
  perform 1 from kitty.pools where id = v_pool for update;
  select * into v_request from kitty.requests where id = p_request for update;

  if v_request.status <> 'paying' or v_request.attempts <> p_attempt then
    return kitty.payout_json(v_request);
  end if;
  if v_request.payout_id is not null and p_payout_id is distinct from v_request.payout_id then
    raise exception 'record_payout: request % has payout %, not %', p_request, v_request.payout_id, p_payout_id;
  end if;

  if p_status = 'pending' then
    if p_payout_id is null then
      raise exception 'record_payout: a pending payout needs its id';
    end if;
    update kitty.requests set payout_id = p_payout_id where id = p_request returning * into v_request;
  elsif p_status = 'paid' then
    if p_payout_id is null then
      raise exception 'record_payout: a paid payout needs its id';
    end if;
    update kitty.requests set status = 'paid', payout_id = p_payout_id, paid_at = now()
    where id = p_request returning * into v_request;
    perform kitty.write_spend_entries(v_request);
  else
    update kitty.requests
    set status = case when attempts >= kitty.max_payout_attempts() then 'payout_failed' else 'passed' end,
        payout_id = null,
        failure_reason = coalesce(nullif(left(btrim(p_failure_reason), 200), ''), 'failed')
    where id = p_request
    returning * into v_request;
  end if;
  return kitty.payout_json(v_request);
end
$$;

select kitty.lock_down();

insert into kitty.migrations (name) values ('0004_payouts');
