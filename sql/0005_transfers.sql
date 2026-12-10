-- kitty 0005: paying a passed request into another connected account.
--
-- Bachs won't move money from one connected account to another, so it goes
-- in two transfers through the app's own balance, each saved before the next:
--
--   passed ──claim──▶ paying (attempts + 1)
--     out:  holder → platform, key kitty_transfer_<id>_out_<attempt>.
--           Refused: back to passed, or payout_failed after 3 (nothing moved).
--     in:   platform → destination, key kitty_transfer_<id>_in_<n>.
--           Done: paid, and the ledger written. Refused: tried again next
--           run; after 3 refusals the money goes back to the holder.
--     back: platform → holder, key kitty_transfer_<id>_back_<n>, until it
--           works; then payout_failed, and nothing has left the pool.
--
-- `transfer_attempts` counts refused `in` and `back` transfers, so each try
-- after a refusal has a key of its own, and a try whose answer was lost is
-- replayed with the same one.

-- Where a request's money may go: the holder's bank, or another connected account.
create function kitty.destination_ok(d jsonb) returns boolean
language sql immutable as $$
  select case
    when d is null or jsonb_typeof(d) <> 'object' then false
    when d = '{"kind": "holder_bank"}'::jsonb then true
    else coalesce(
      d ->> 'kind' = 'account'
        and jsonb_typeof(d -> 'accountId') = 'string'
        and length(d ->> 'accountId') between 1 and 200
        and d - 'kind' - 'accountId' = '{}'::jsonb,
      false
    )
  end
$$;

alter table kitty.requests drop constraint requests_destination_check;
alter table kitty.requests
  add constraint requests_destination_check check (kitty.destination_ok(destination)),
  -- The money on its way: out of the holder's account, then on to the destination or back.
  add column transfer_out_id text,
  add column transfer_back_id text,
  add column transfer_attempts int not null default 0 check (transfer_attempts >= 0),
  add constraint requests_transfers_account_only check (
    destination ->> 'kind' = 'account'
    or (transfer_out_id is null and transfer_id is null and transfer_back_id is null and transfer_attempts = 0)
  ),
  add constraint requests_transfer_order check (
    (transfer_id is null and transfer_back_id is null) or transfer_out_id is not null
  ),
  add constraint requests_transfer_one_end check (transfer_id is null or transfer_back_id is null),
  add constraint requests_paid_by_transfer check (
    destination ->> 'kind' <> 'account' or (status = 'paid') = (transfer_id is not null)
  );

-- Reading -----------------------------------------------------------------------

-- What the engine needs to pay a request, now with where it goes and how far
-- the transfers have got. Never shown to members.
create or replace function kitty.payout_json(r kitty.requests) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'id', r.id,
    'pool_id', r.pool_id,
    'status', r.status,
    'amount_kobo', r.amount_kobo,
    'fee_kobo', r.fee_kobo,
    'purpose', r.purpose,
    'destination', r.destination,
    'attempts', r.attempts,
    'payout_id', r.payout_id,
    'transfer_out_id', r.transfer_out_id,
    'transfer_id', r.transfer_id,
    'transfer_back_id', r.transfer_back_id,
    'failure_reason', r.failure_reason,
    -- The transfer to make next, and which try at it (its key is built from both).
    'transfer_leg', case
      when r.destination ->> 'kind' <> 'account' then null
      when r.transfer_out_id is null then 'out'
      when r.transfer_attempts < kitty.max_payout_attempts() then 'in'
      else 'back'
    end,
    'transfer_try', case
      when r.destination ->> 'kind' <> 'account' then null
      when r.transfer_out_id is null then r.attempts
      when r.transfer_attempts < kitty.max_payout_attempts() then r.transfer_attempts + 1
      else r.transfer_attempts - kitty.max_payout_attempts() + 1
    end,
    'holder_account_id', (select p.holder_account_id from kitty.pools p where p.id = r.pool_id)
  )
$$;

-- Asking to spend ---------------------------------------------------------------

-- As in 0003, now also taking another connected account as the destination
-- (never the holder's own: that money is already there).
create or replace function kitty.request_spend(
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
  if not kitty.destination_ok(p_destination)
    or p_destination ->> 'accountId' is not distinct from v_pool.holder_account_id then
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

-- Paying by transfer ------------------------------------------------------------

-- Locks the pool, then the request; null when there's no such request.
create function kitty.lock_transfer(p_request uuid) returns kitty.requests
language plpgsql as $$
declare
  v_pool uuid;
  v_request kitty.requests;
begin
  select pool_id into v_pool from kitty.requests where id = p_request;
  if not found then
    raise exception 'lock_transfer: no request %', p_request;
  end if;
  perform 1 from kitty.pools where id = v_pool for update;
  select * into v_request from kitty.requests where id = p_request for update;
  if v_request.destination ->> 'kind' <> 'account' then
    raise exception 'lock_transfer: request % isn''t paid by transfer', p_request;
  end if;
  return v_request;
end
$$;

-- The holder → platform transfer of attempt p_attempt went through. Ignored
-- (the row is returned as it is) when the request has moved on.
create function kitty.record_transfer_out(p_request uuid, p_attempt int, p_transfer_id text) returns jsonb
language plpgsql as $$
declare
  v_request kitty.requests := kitty.lock_transfer(p_request);
begin
  if p_transfer_id is null or btrim(p_transfer_id) = '' then
    raise exception 'record_transfer_out: a transfer needs its id';
  end if;
  if v_request.status <> 'paying' or v_request.attempts <> p_attempt then
    return kitty.payout_json(v_request);
  end if;
  if v_request.transfer_out_id is not null then
    if v_request.transfer_out_id <> p_transfer_id then
      raise exception 'record_transfer_out: request % has transfer %, not %',
        p_request, v_request.transfer_out_id, p_transfer_id;
    end if;
    return kitty.payout_json(v_request);
  end if;
  update kitty.requests set transfer_out_id = p_transfer_id where id = p_request returning * into v_request;
  return kitty.payout_json(v_request);
end
$$;

-- The holder → platform transfer of attempt p_attempt was refused: nothing
-- moved, so it's a failed attempt like a failed payout.
create function kitty.refuse_transfer_out(p_request uuid, p_attempt int, p_failure_reason text) returns jsonb
language plpgsql as $$
declare
  v_request kitty.requests := kitty.lock_transfer(p_request);
begin
  if v_request.status <> 'paying' or v_request.attempts <> p_attempt or v_request.transfer_out_id is not null then
    return kitty.payout_json(v_request);
  end if;
  update kitty.requests
  set status = case when attempts >= kitty.max_payout_attempts() then 'payout_failed' else 'passed' end,
      failure_reason = coalesce(nullif(left(btrim(p_failure_reason), 200), ''), 'failed')
  where id = p_request
  returning * into v_request;
  return kitty.payout_json(v_request);
end
$$;

-- What became of try p_try of the platform → destination transfer (p_leg
-- 'in') or the platform → holder one (p_leg 'back'): its id when it went
-- through, null when it was refused. Ignored when the request has moved on.
-- `in` going through pays the request and writes the ledger, once; `back`
-- going through ends it as payout_failed, with nothing gone from the pool.
create function kitty.record_transfer(
  p_request uuid,
  p_leg text,
  p_try int,
  p_transfer_id text,
  p_failure_reason text
) returns jsonb
language plpgsql as $$
declare
  v_request kitty.requests := kitty.lock_transfer(p_request);
  v_now jsonb;
begin
  if p_leg not in ('in', 'back') then
    raise exception 'record_transfer: unknown leg %', p_leg;
  end if;
  v_now := kitty.payout_json(v_request);
  if v_request.status <> 'paying' or v_request.transfer_out_id is null then
    return v_now;
  end if;
  -- Money that reached the destination pays the request, even from a try
  -- another run has since counted as refused: it arrived, so it's paid.
  if not (p_leg = 'in' and p_transfer_id is not null)
    and (v_now ->> 'transfer_leg' <> p_leg or (v_now ->> 'transfer_try')::int <> p_try) then
    return v_now;
  end if;

  if p_transfer_id is null then
    update kitty.requests
    set transfer_attempts = transfer_attempts + 1,
        failure_reason = case
          when p_leg = 'in' then coalesce(nullif(left(btrim(p_failure_reason), 200), ''), 'failed')
          else failure_reason
        end
    where id = p_request
    returning * into v_request;
  elsif p_leg = 'in' then
    update kitty.requests set status = 'paid', transfer_id = p_transfer_id, paid_at = now()
    where id = p_request returning * into v_request;
    perform kitty.write_spend_entries(v_request);
  else
    update kitty.requests set status = 'payout_failed', transfer_back_id = p_transfer_id
    where id = p_request returning * into v_request;
  end if;
  return kitty.payout_json(v_request);
end
$$;

select kitty.lock_down();

insert into kitty.migrations (name) values ('0005_transfers');
