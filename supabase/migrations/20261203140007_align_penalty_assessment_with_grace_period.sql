-- The end-of-instalment assessment occurs at the next scheduled due date,
-- but never before this instalment's configured grace period has expired.
-- This is a narrow correction to the reconciliation routine added in 005.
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
  v_daily numeric(14,2);
  v_expected numeric(14,2);
  v_existing numeric(14,2);
  v_before_day numeric(14,2);
  v_cap_remaining numeric(14,2);
  v_eligible_start date;
  v_assessment_date date;
  v_day_key text;
  v_delta numeric(14,2);
  v_total_delta numeric(14,2) := 0;
  v_loan_status text;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_through_date is null then raise exception 'Accrual date is required'; end if;

  select status into v_loan_status from public.loans
  where id = p_loan_id and loan_type = 'multi_term' for update;
  if not found then raise exception 'Multi-term loan not found'; end if;
  if v_loan_status not in ('active','overdue') then
    return jsonb_build_object('loan_id',p_loan_id,'adjustment',0,'message','Penalty accrual stopped because this loan is no longer open');
  end if;

  select * into v_policy from public.loan_penalty_policies
  where loan_id = p_loan_id for update;
  if not found or v_policy.penalty_method = 'none' then
    return jsonb_build_object('loan_id',p_loan_id,'adjustment',0,'message','No penalty policy configured');
  end if;

  for v_schedule in
    select s.* from public.loan_term_instalments s
    where s.loan_id = p_loan_id
    order by s.due_date,s.instalment_number
    for update
  loop
    v_eligible_start := v_schedule.due_date + v_policy.grace_days + 1;
    select greatest(v_eligible_start,coalesce(min(next_s.due_date),(v_schedule.due_date + interval '1 month')::date))
    into v_assessment_date
    from public.loan_term_instalments next_s
    where next_s.loan_id = p_loan_id
      and next_s.due_date > v_schedule.due_date;

    if p_through_date < v_eligible_start then continue; end if;

    for v_day in
      select d::date from generate_series(v_eligible_start::timestamp,p_through_date::timestamp,interval '1 day') d
    loop
      v_day_key := 'daily:' || v_schedule.id::text || ':' || v_day::text;

      select greatest(0,v_schedule.amount_due-coalesce(sum(a.amount),0))
      into v_unpaid
      from public.loan_term_payment_allocations a
      join public.instalments p on p.id = a.payment_id
      where a.term_instalment_id = v_schedule.id
        and p.payment_date <= v_day;

      v_daily := case
        when v_unpaid <= 0 then 0
        when v_policy.penalty_method = 'daily_percentage'
          then round(v_unpaid*v_policy.rate/100,2)
        when v_policy.penalty_method = 'fixed_daily_fee'
          then v_policy.fixed_fee
        when v_policy.penalty_method = 'one_time_percentage' and v_day = v_eligible_start
          then round(v_unpaid*v_policy.rate/100,2)
        when v_policy.penalty_method = 'one_time_fixed_fee' and v_day = v_eligible_start
          then v_policy.fixed_fee
        when v_policy.penalty_method = 'end_of_instalment_percentage' and v_day = v_assessment_date
          then round(v_unpaid*v_policy.rate/100,2)
        else 0
      end;

      select coalesce(sum(amount),0) into v_before_day
      from public.loan_penalty_entries
      where term_instalment_id = v_schedule.id
        and effective_date < v_day
        and entry_type in ('accrual','adjustment','reversal');

      if v_policy.cap_per_instalment is not null then
        v_cap_remaining := greatest(0,v_policy.cap_per_instalment-v_before_day);
        v_daily := least(v_daily,v_cap_remaining);
      end if;
      v_expected := round(greatest(0,v_daily),2);

      select coalesce(sum(amount),0) into v_existing
      from public.loan_penalty_entries
      where term_instalment_id = v_schedule.id
        and effective_date = v_day
        and (
          metadata->>'day_key' = v_day_key
          or metadata->>'source_key' = v_day_key
          or source_key = v_day_key
        );

      v_delta := round(v_expected-v_existing,2);
      if abs(v_delta) >= 0.01 then
        insert into public.loan_penalty_entries (
          loan_id,term_instalment_id,entry_type,amount,effective_date,
          description,source_key,metadata,created_by
        ) values (
          p_loan_id,v_schedule.id,
          case when v_delta > 0 then 'accrual' else 'reversal' end,
          v_delta,v_day,
          case when v_delta > 0
            then 'Penalty accrued/reconciled for instalment ' || v_schedule.instalment_number
            else 'Penalty reversed after payment-date reconciliation for instalment ' || v_schedule.instalment_number
          end,
          'reconcile:' || gen_random_uuid()::text,
          jsonb_build_object('day_key',v_day_key,'expected_penalty',v_expected,'previous_net_penalty',v_existing,'unpaid_balance',v_unpaid),
          auth.uid()
        );
        v_total_delta := v_total_delta+v_delta;
      end if;
    end loop;
  end loop;

  return jsonb_build_object('loan_id',p_loan_id,'net_adjustment',round(v_total_delta,2),'through_date',p_through_date,'reconciled',true);
end;
$$;

revoke all on function public.accrue_multi_term_penalties(uuid,date) from public,anon;
grant execute on function public.accrue_multi_term_penalties(uuid,date) to authenticated;


-- A loan with no scheduled balance can still owe penalties. Preserve its
-- overdue status so it can be reconciled or rolled over instead of settling it.
create or replace function public.check_overdue_multi_term_loans()
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;

  update public.loan_term_instalments
  set status = case
    when outstanding_amount <= 0 then 'paid'
    when due_date < current_date then 'overdue'
    when amount_paid > 0 then 'partially_paid'
    else 'pending'
  end,
  updated_at = now()
  where status <> case
    when outstanding_amount <= 0 then 'paid'
    when due_date < current_date then 'overdue'
    when amount_paid > 0 then 'partially_paid'
    else 'pending'
  end;

  update public.loans l
  set status = case
    when l.outstanding_balance <= 0.009 and coalesce((
      select sum(e.amount) from public.loan_penalty_entries e where e.loan_id=l.id
    ),0) <= 0.009 then 'settled'
    when l.outstanding_balance <= 0.009 then 'overdue'
    when exists (
      select 1 from public.loan_term_instalments s
      where s.loan_id=l.id and s.outstanding_amount>0 and s.due_date<current_date
    ) then 'overdue'
    else 'active'
  end
  where l.loan_type='multi_term' and l.status in ('active','overdue');
end;
$$;

revoke all on function public.check_overdue_multi_term_loans() from public,anon;
grant execute on function public.check_overdue_multi_term_loans() to authenticated;
