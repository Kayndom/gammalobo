-- Reconcile daily penalties against the dated payment-allocation ledger.
-- This corrects historical accruals when a backdated payment is entered later.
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
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_through_date is null then raise exception 'Accrual date is required'; end if;

  perform 1 from public.loans where id = p_loan_id and loan_type = 'multi_term' for update;
  if not found then raise exception 'Multi-term loan not found'; end if;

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
    select coalesce(min(next_s.due_date), (v_schedule.due_date + interval '1 month')::date)
    into v_assessment_date
    from public.loan_term_instalments next_s
    where next_s.loan_id = p_loan_id
      and next_s.due_date > v_schedule.due_date;

    if p_through_date < v_eligible_start then continue; end if;

    for v_day in
      select d::date from generate_series(
        v_eligible_start::timestamp,p_through_date::timestamp,interval '1 day'
      ) d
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
        and effective_date < v_day;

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

  return jsonb_build_object(
    'loan_id',p_loan_id,'net_adjustment',round(v_total_delta,2),
    'through_date',p_through_date,'reconciled',true
  );
end;
$$;

-- Keep the existing instalment allocation order. Reconcile penalties only after
-- the dated payment and its schedule allocations have been recorded.
create or replace function public.record_multi_term_repayment(
  p_loan_id uuid,
  p_amount numeric,
  p_payment_date date,
  p_note text default null
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_loan public.loans%rowtype;
  v_schedule public.loan_term_instalments%rowtype;
  v_payment_id uuid;
  v_remaining numeric(14,2);
  v_apply numeric(14,2);
  v_principal_remaining numeric(14,2);
  v_principal_alloc numeric(14,2);
  v_interest_alloc numeric(14,2);
  v_total_principal numeric(14,2) := 0;
  v_total_interest numeric(14,2) := 0;
  v_new_balance numeric(14,2);
  v_penalty_balance numeric(14,2) := 0;
  v_new_paid numeric(14,2);
  v_new_status text;
  v_penalty_result jsonb;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_amount is null or p_amount <= 0 or p_payment_date is null then
    raise exception 'Enter a valid payment amount and date';
  end if;

  select * into v_loan from public.loans where id = p_loan_id for update;
  if not found or v_loan.loan_type <> 'multi_term' then
    raise exception 'Multi-term loan not found';
  end if;
  if v_loan.status not in ('active','overdue') then
    raise exception 'This loan is not open for repayment';
  end if;
  if p_amount > coalesce(v_loan.outstanding_balance,0) then
    raise exception 'Payment exceeds the current outstanding balance';
  end if;

  insert into public.instalments (
    loan_id,amount_paid,allocated_principal,allocated_interest,
    rollover_number,payment_date,note
  ) values (p_loan_id,p_amount,0,0,0,p_payment_date,p_note)
  returning id into v_payment_id;

  v_remaining := round(p_amount,2);
  for v_schedule in
    select * from public.loan_term_instalments
    where loan_id = p_loan_id and outstanding_amount > 0
    order by due_date,instalment_number
    for update
  loop
    exit when v_remaining <= 0;
    v_apply := least(v_remaining,v_schedule.outstanding_amount);
    v_principal_remaining := greatest(0,v_schedule.principal_due-v_schedule.principal_paid);
    v_principal_alloc := least(v_apply,v_principal_remaining);
    v_interest_alloc := v_apply-v_principal_alloc;

    update public.loan_term_instalments
    set principal_paid = principal_paid+v_principal_alloc,
        interest_paid = interest_paid+v_interest_alloc,
        amount_paid = amount_paid+v_apply,
        outstanding_amount = greatest(0,outstanding_amount-v_apply),
        status = case
          when greatest(0,outstanding_amount-v_apply)=0 then 'paid'
          when due_date < current_date then 'overdue'
          else 'partially_paid'
        end,
        updated_at = now()
    where id = v_schedule.id;

    insert into public.loan_term_payment_allocations (
      payment_id,term_instalment_id,amount,principal_amount,interest_amount
    ) values (v_payment_id,v_schedule.id,v_apply,v_principal_alloc,v_interest_alloc);

    v_total_principal := v_total_principal+v_principal_alloc;
    v_total_interest := v_total_interest+v_interest_alloc;
    v_remaining := v_remaining-v_apply;
  end loop;

  if v_remaining > 0.009 then
    raise exception 'Payment could not be fully allocated to the repayment schedule';
  end if;

  update public.instalments
  set allocated_principal = v_total_principal,
      allocated_interest = v_total_interest
  where id = v_payment_id;

  v_penalty_result := public.accrue_multi_term_penalties(p_loan_id,current_date);

  select coalesce(sum(outstanding_amount),0) into v_new_balance
  from public.loan_term_instalments where loan_id = p_loan_id;
  select greatest(0,coalesce(sum(amount),0)) into v_penalty_balance
  from public.loan_penalty_entries where loan_id = p_loan_id;

  v_new_paid := coalesce(v_loan.amount_paid,0)+p_amount;
  v_new_status := case
    -- Penalties remain a separate liability. Do not mark the loan settled
    -- merely because its scheduled principal and interest have been paid.
    when v_new_balance <= 0.009 and v_penalty_balance > 0.009 then 'overdue'
    when v_new_balance <= 0.009 then 'settled'
    when exists (
      select 1 from public.loan_term_instalments
      where loan_id = p_loan_id and outstanding_amount > 0 and due_date < current_date
    ) then 'overdue'
    else 'active'
  end;

  update public.loans
  set amount_paid = v_new_paid,
      outstanding_balance = greatest(0,v_new_balance),
      status = v_new_status
  where id = p_loan_id;

  insert into public.loan_logs (loan_id,activity_type,description,amount,balance_after)
  values (
    p_loan_id,'payment',
    'Multi-term repayment received: ₦' || to_char(p_amount,'FM999,999,999,990.00') ||
    case when nullif(trim(p_note),'') is not null then ' — ' || trim(p_note) else '' end,
    p_amount,greatest(0,v_new_balance)
  );

  if v_new_status = 'settled' then
    insert into public.loan_logs (loan_id,activity_type,description,amount,balance_after)
    values (p_loan_id,'settled','Multi-term loan fully settled.',0,0);
  elsif v_new_balance <= 0.009 and v_penalty_balance > 0.009 then
    insert into public.loan_logs (loan_id,activity_type,description,amount,balance_after)
    values (
      p_loan_id,'penalty_outstanding',
      'Scheduled principal and interest are paid; accrued penalties of ₦' ||
      to_char(v_penalty_balance,'FM999,999,999,990.00') || ' remain outstanding for maturity reconciliation.',
      v_penalty_balance,0
    );
  end if;

  return jsonb_build_object(
    'instalment_id',v_payment_id,'amount_paid',v_new_paid,
    'outstanding_balance',greatest(0,v_new_balance),'outstanding_penalties',v_penalty_balance,'status',v_new_status,
    'allocated_principal',v_total_principal,'allocated_interest',v_total_interest,
    'penalty_reconciliation',v_penalty_result,'rollover_number',0
  );
end;
$$;

revoke all on function public.accrue_multi_term_penalties(uuid,date) from public,anon;
revoke all on function public.record_multi_term_repayment(uuid,numeric,date,text) from public,anon;
grant execute on function public.accrue_multi_term_penalties(uuid,date) to authenticated;
grant execute on function public.record_multi_term_repayment(uuid,numeric,date,text) to authenticated;
