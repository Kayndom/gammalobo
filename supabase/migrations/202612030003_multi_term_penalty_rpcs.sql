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

      select coalesce(sum(amount),0) into v_existing
      from public.loan_penalty_entries
      where term_instalment_id = v_schedule.id
        and entry_type in ('accrual','adjustment')
        and metadata->>'source_key' = v_source;

      if v_existing > 0 then continue; end if;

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
