-- Admin RPCs for saving a per-loan penalty snapshot and accruing daily liabilities.
-- This migration intentionally does not change legacy or single-term repayment RPCs.

create or replace function public.set_multi_term_penalty_policy(
  p_loan_id uuid,
  p_penalty_method text,
  p_rate numeric default 0,
  p_fixed_fee numeric default 0,
  p_grace_days integer default 0,
  p_cap_per_instalment numeric default null
) returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id uuid;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_penalty_method not in ('none','daily_percentage','fixed_daily_fee','one_time_percentage','one_time_fixed_fee','end_of_instalment_percentage') then
    raise exception 'Unsupported penalty method';
  end if;
  if coalesce(p_rate,0) < 0 or coalesce(p_fixed_fee,0) < 0
     or coalesce(p_grace_days,-1) < 0 or p_grace_days > 365
     or (p_cap_per_instalment is not null and p_cap_per_instalment < 0) then
    raise exception 'Invalid penalty settings';
  end if;
  if not exists (
    select 1 from public.loans where id = p_loan_id and loan_type = 'multi_term'
  ) then
    raise exception 'Multi-term loan not found';
  end if;

  insert into public.loan_penalty_policies (
    loan_id, penalty_method, rate, fixed_fee, grace_days,
    cap_per_instalment, policy_snapshot, created_by
  ) values (
    p_loan_id, p_penalty_method, coalesce(p_rate,0), coalesce(p_fixed_fee,0),
    p_grace_days, p_cap_per_instalment,
    jsonb_build_object(
      'method',p_penalty_method,'rate',coalesce(p_rate,0),
      'fixed_fee',coalesce(p_fixed_fee,0),'grace_days',p_grace_days,
      'cap_per_instalment',p_cap_per_instalment,
      'basis','unpaid_instalment_balance'
    ), auth.uid()
  )
  on conflict (loan_id) do update set
    penalty_method = excluded.penalty_method,
    rate = excluded.rate,
    fixed_fee = excluded.fixed_fee,
    grace_days = excluded.grace_days,
    cap_per_instalment = excluded.cap_per_instalment,
    policy_snapshot = excluded.policy_snapshot
  where not exists (
    select 1 from public.loan_penalty_entries e
    where e.loan_id = excluded.loan_id
  )
  returning id into v_id;

  if v_id is null then
    raise exception 'Penalty policy is locked after the first penalty entry; use an audited adjustment instead';
  end if;
  return v_id;
end;
$$;

create or replace function public.accrue_multi_term_penalties(
  p_loan_id uuid,
  p_through_date date default current_date
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_policy public.loan_penalty_policies%rowtype;
  v_schedule record;
  v_day date;
  v_unpaid numeric(14,2);
  v_existing numeric(14,2);
  v_daily numeric(14,2);
  v_total_added numeric(14,2) := 0;
  v_cap_remaining numeric(14,2);
  v_eligible_start date;
  v_source text;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_through_date is null then raise exception 'Accrual date is required'; end if;

  select * into v_policy
  from public.loan_penalty_policies
  where loan_id = p_loan_id
  for update;
  if not found then
    return jsonb_build_object('loan_id',p_loan_id,'added',0,'message','No penalty policy configured');
  end if;
  if v_policy.penalty_method = 'none' then
    return jsonb_build_object('loan_id',p_loan_id,'added',0,'message','Penalty policy is no penalty');
  end if;

  for v_schedule in
    select s.* from public.loan_term_instalments s
    where s.loan_id = p_loan_id
    order by s.due_date, s.instalment_number
    for update
  loop
    v_eligible_start := v_schedule.due_date + v_policy.grace_days + 1;
    if p_through_date < v_eligible_start then continue; end if;

    for v_day in
      select d::date
      from generate_series(v_eligible_start::timestamp, p_through_date::timestamp, interval '1 day') d
    loop
      -- Reconstruct the instalment balance at the end of this date using actual payment dates.
      select greatest(0, v_schedule.amount_due - coalesce(sum(a.amount),0))
      into v_unpaid
      from public.loan_term_payment_allocations a
      join public.instalments p on p.id = a.payment_id
      where a.term_instalment_id = v_schedule.id
        and p.payment_date <= v_day;

      if v_unpaid <= 0 then continue; end if;

      v_source := 'daily:' || v_schedule.id::text || ':' || v_day::text;
      if v_policy.penalty_method in ('daily_percentage','fixed_daily_fee') then
        v_daily := case
          when v_policy.penalty_method = 'daily_percentage'
            then round(v_unpaid * v_policy.rate / 100, 2)
          else v_policy.fixed_fee
        end;
      elsif v_day = v_eligible_start and v_policy.penalty_method = 'one_time_percentage' then
        v_daily := round(v_unpaid * v_policy.rate / 100, 2);
      elsif v_day = v_eligible_start and v_policy.penalty_method = 'one_time_fixed_fee' then
        v_daily := v_policy.fixed_fee;
      elsif v_day = (v_schedule.due_date + interval '1 month')::date
          and v_policy.penalty_method = 'end_of_instalment_percentage' then
        v_daily := round(v_unpaid * v_policy.rate / 100, 2);
      else
        v_daily := 0;
      end if;

      if v_daily <= 0 then continue; end if;

      -- source_key is the idempotency key for this instalment/date pair.
      if exists (
        select 1 from public.loan_penalty_entries
        where source_key = v_source
      ) then
        continue;
      end if;

      if v_policy.cap_per_instalment is not null then
        select greatest(0, v_policy.cap_per_instalment - coalesce(sum(amount),0))
        into v_cap_remaining
        from public.loan_penalty_entries
        where term_instalment_id = v_schedule.id;
        v_daily := least(v_daily, coalesce(v_cap_remaining,0));
      end if;
      if v_daily <= 0 then continue; end if;

      insert into public.loan_penalty_entries (
        loan_id, term_instalment_id, entry_type, amount,
        effective_date, description, source_key, metadata, created_by
      ) values (
        p_loan_id, v_schedule.id, 'accrual', v_daily, v_day,
        'Penalty accrued for overdue instalment ' || v_schedule.instalment_number,
        v_source, jsonb_build_object('source_key',v_source,'unpaid_balance',v_unpaid,'method',v_policy.penalty_method),
        auth.uid()
      );
      v_total_added := v_total_added + v_daily;
    end loop;
  end loop;

  return jsonb_build_object('loan_id',p_loan_id,'added',v_total_added,'through_date',p_through_date);
end;
$$;

revoke all on function public.set_multi_term_penalty_policy(uuid,text,numeric,numeric,integer,numeric) from public, anon;
revoke all on function public.accrue_multi_term_penalties(uuid,date) from public, anon;
grant execute on function public.set_multi_term_penalty_policy(uuid,text,numeric,numeric,integer,numeric) to authenticated;
grant execute on function public.accrue_multi_term_penalties(uuid,date) to authenticated;

-- Backdated payments and waivers are reconciled by appending correction entries,
-- never by editing the original penalty ledger.
create or replace function public.waive_multi_term_penalty(
  p_entry_id uuid,
  p_amount numeric,
  p_reason text
) returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_entry public.loan_penalty_entries%rowtype;
  v_remaining numeric(14,2);
  v_waiver_id uuid;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_amount is null or p_amount <= 0 or nullif(trim(p_reason),'') is null then
    raise exception 'Enter a positive waiver amount and reason';
  end if;
  select * into v_entry from public.loan_penalty_entries
  where id = p_entry_id and entry_type in ('accrual','adjustment')
  for update;
  if not found then raise exception 'Penalty entry not found'; end if;

  select greatest(0, sum(amount)) into v_remaining
  from public.loan_penalty_entries
  where term_instalment_id = v_entry.term_instalment_id;
  if p_amount > coalesce(v_remaining,0) then
    raise exception 'Waiver exceeds the remaining penalty on this instalment';
  end if;

  insert into public.loan_penalty_entries (
    loan_id, term_instalment_id, entry_type, amount,
    effective_date, description, metadata, created_by
  ) values (
    v_entry.loan_id, v_entry.term_instalment_id, 'waiver', -round(p_amount,2),
    current_date, 'Penalty waived: ' || trim(p_reason),
    jsonb_build_object('waived_entry_id',p_entry_id,'reason',trim(p_reason)),
    auth.uid()
  ) returning id into v_waiver_id;

  insert into public.loan_logs (loan_id, activity_type, description, amount, balance_after)
  select v_entry.loan_id, 'penalty_waiver',
    'Penalty waiver of ₦' || to_char(round(p_amount,2),'FM999,999,999,990.00') || ': ' || trim(p_reason),
    -round(p_amount,2),
    coalesce(sum(e.amount),0)
  from public.loan_penalty_entries e where e.loan_id = v_entry.loan_id;
  return v_waiver_id;
end;
$$;

create or replace function public.create_multi_term_rollover_request(
  p_loan_id uuid,
  p_consent_token_hash text,
  p_structure text,
  p_term_months integer,
  p_interest_rate numeric
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_loan public.loans%rowtype;
  v_number integer;
  v_principal numeric(14,2);
  v_interest numeric(14,2);
  v_penalties numeric(14,2);
  v_request public.multi_term_rollover_requests%rowtype;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_structure not in ('single_term','multi_term')
     or (p_structure = 'multi_term' and (p_term_months is null or p_term_months < 1 or p_term_months > 12))
     or p_interest_rate is null or p_interest_rate < 0
     or coalesce(length(p_consent_token_hash),0) < 32 then
    raise exception 'Invalid rollover proposal';
  end if;

  select * into v_loan from public.loans where id = p_loan_id and loan_type = 'multi_term' for update;
  if not found then raise exception 'Multi-term loan not found'; end if;
  if v_loan.status not in ('active','overdue') or v_loan.due_date::date > current_date then
    raise exception 'Only a matured multi-term loan can be proposed for rollover';
  end if;

  perform public.accrue_multi_term_penalties(p_loan_id,current_date);

  select coalesce(sum(greatest(0,s.principal_due-s.principal_paid)),0),
         coalesce(sum(greatest(0,s.interest_due-s.interest_paid)),0)
  into v_principal,v_interest
  from public.loan_term_instalments s where s.loan_id = p_loan_id;

  select coalesce(sum(amount),0) into v_penalties
  from public.loan_penalty_entries where loan_id = p_loan_id;

  if v_principal + v_interest + v_penalties <= 0 then
    raise exception 'There is no outstanding amount to roll over';
  end if;

  select coalesce(max(request_number),0)+1 into v_number
  from public.multi_term_rollover_requests where loan_id = p_loan_id;

  insert into public.multi_term_rollover_requests (
    loan_id, request_number, status, unpaid_principal,
    unpaid_earned_interest, accrued_penalties, proposed_principal,
    proposed_structure, proposed_term_months, proposed_interest_rate,
    consent_token_hash, consent_sent_at, reconciliation_snapshot
  ) values (
    p_loan_id,v_number,'awaiting_borrower_consent',
    v_principal,v_interest,v_penalties,
    round(v_principal+v_interest+v_penalties,2),
    p_structure,case when p_structure='multi_term' then p_term_months else null end,
    p_interest_rate,p_consent_token_hash,now(),
    jsonb_build_object(
      'loan_id',p_loan_id,'unpaid_principal',v_principal,
      'unpaid_earned_interest',v_interest,'accrued_penalties',v_penalties,
      'proposed_principal',round(v_principal+v_interest+v_penalties,2),
      'structure',p_structure,'term_months',p_term_months,
      'interest_rate',p_interest_rate,'captured_at',now()
    )
  ) returning * into v_request;

  insert into public.loan_logs (loan_id,activity_type,description,amount,balance_after)
  values (p_loan_id,'rollover_proposed',
    'Multi-term rollover proposal sent for borrower consent. Principal ₦' ||
    to_char(v_principal,'FM999,999,999,990.00') || ', unpaid earned interest ₦' ||
    to_char(v_interest,'FM999,999,999,990.00') || ', penalties ₦' ||
    to_char(v_penalties,'FM999,999,999,990.00') || '. No rollover or new disbursement has occurred.',
    round(v_principal+v_interest+v_penalties,2),v_loan.outstanding_balance);

  return jsonb_build_object(
    'request_id',v_request.id,'request_number',v_number,
    'status',v_request.status,'unpaid_principal',v_principal,
    'unpaid_earned_interest',v_interest,'accrued_penalties',v_penalties,
    'proposed_principal',v_request.proposed_principal,
    'structure',p_structure,'term_months',p_term_months,
    'interest_rate',p_interest_rate
  );
end;
$$;

revoke all on function public.waive_multi_term_penalty(uuid,numeric,text) from public,anon;
revoke all on function public.create_multi_term_rollover_request(uuid,text,text,integer,numeric) from public,anon;
grant execute on function public.waive_multi_term_penalty(uuid,numeric,text) to authenticated;
grant execute on function public.create_multi_term_rollover_request(uuid,text,text,integer,numeric) to authenticated;
