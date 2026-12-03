-- Complete the multi-term maturity rollover: explicit borrower consent,
-- separate linked loan record, no cash disbursement, and immutable source history.

alter table public.loans
  add column if not exists previous_loan_id uuid references public.loans(id) on delete restrict;
create index if not exists loans_previous_loan_id_idx on public.loans(previous_loan_id);

create or replace function public.finalize_multi_term_rollover_request(
  p_request_id uuid
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_request public.multi_term_rollover_requests%rowtype;
  v_old public.loans%rowtype;
  v_new public.loans%rowtype;
  v_policy public.loan_penalty_policies%rowtype;
  v_unpaid_principal numeric(14,2);
  v_unpaid_interest numeric(14,2);
  v_penalties numeric(14,2);
  v_new_principal numeric(14,2);
  v_new_interest numeric(14,2);
  v_new_total numeric(14,2);
  v_monthly_principal numeric(14,2);
  v_monthly_interest numeric(14,2);
  v_principal_due numeric(14,2);
  v_interest_due numeric(14,2);
  v_due_date date;
  v_last_due date;
  v_rollover_number integer;
  i integer;
  v_rollover_id uuid;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;

  select * into v_request from public.multi_term_rollover_requests
  where id = p_request_id for update;
  if not found then raise exception 'Rollover proposal not found'; end if;
  if v_request.status <> 'borrower_accepted' then
    raise exception 'Borrower consent is required before final approval';
  end if;

  select * into v_old from public.loans
  where id = v_request.loan_id and loan_type = 'multi_term' for update;
  if not found then raise exception 'Original multi-term loan not found'; end if;
  if v_old.status not in ('active','overdue') or v_old.due_date::date > current_date then
    raise exception 'The original loan must be matured and still open';
  end if;

  -- Refresh through today, then refuse finalisation if the borrower has made
  -- any payment or the liability otherwise changed after consenting.
  perform public.accrue_multi_term_penalties(v_old.id,current_date);
  select coalesce(sum(greatest(0,s.principal_due-s.principal_paid)),0),
         coalesce(sum(greatest(0,s.interest_due-s.interest_paid)),0)
  into v_unpaid_principal,v_unpaid_interest
  from public.loan_term_instalments s where s.loan_id = v_old.id;
  select greatest(0,coalesce(sum(e.amount),0)) into v_penalties
  from public.loan_penalty_entries e where e.loan_id = v_old.id;

  if abs(round(v_unpaid_principal+v_unpaid_interest+v_penalties,2)-v_request.proposed_principal) > 0.01
     or abs(v_unpaid_principal-v_request.unpaid_principal) > 0.01
     or abs(v_unpaid_interest-v_request.unpaid_earned_interest) > 0.01
     or abs(v_penalties-v_request.accrued_penalties) > 0.01 then
    raise exception 'The outstanding amount changed after consent. Create and send an updated proposal for fresh borrower consent.';
  end if;

  v_new_principal := round(v_request.proposed_principal,2);
  v_rollover_number := coalesce(v_old.rollover_count,0)+1;

  if v_request.proposed_structure = 'multi_term' then
    if v_request.proposed_term_months is null or v_request.proposed_term_months < 1
       or v_request.proposed_term_months > 12 then
      raise exception 'Invalid multi-term duration';
    end if;
    v_new_interest := round(v_new_principal*v_request.proposed_interest_rate/100*v_request.proposed_term_months,2);
    v_new_total := v_new_principal+v_new_interest;
    v_last_due := (current_date+(v_request.proposed_term_months||' months')::interval)::date;
    insert into public.loans (
      previous_loan_id,application_id,applicant_id,guarantor_id,principal,
      interest_rate,interest_amount,total_owed,amount_paid,outstanding_balance,
      loan_type,rollover_count,disbursed_at,due_date,status,term_months,monthly_interest_rate
    ) values (
      v_old.id,null,v_old.applicant_id,v_old.guarantor_id,v_new_principal,
      v_request.proposed_interest_rate,v_new_interest,v_new_total,0,v_new_total,
      'multi_term',v_rollover_number,now(),v_last_due::timestamptz,'active',
      v_request.proposed_term_months,v_request.proposed_interest_rate
    ) returning * into v_new;

    v_monthly_principal := round(v_new_principal/v_request.proposed_term_months,2);
    v_monthly_interest := round(v_new_principal*v_request.proposed_interest_rate/100,2);
    for i in 1..v_request.proposed_term_months loop
      v_principal_due := case when i=v_request.proposed_term_months
        then v_new_principal-(v_monthly_principal*(v_request.proposed_term_months-1))
        else v_monthly_principal end;
      v_interest_due := case when i=v_request.proposed_term_months
        then v_new_interest-(v_monthly_interest*(v_request.proposed_term_months-1))
        else v_monthly_interest end;
      v_due_date := (current_date+(i||' months')::interval)::date;
      insert into public.loan_term_instalments (
        loan_id,instalment_number,due_date,principal_due,interest_due,
        amount_due,outstanding_amount,status
      ) values (
        v_new.id,i,v_due_date,v_principal_due,v_interest_due,
        v_principal_due+v_interest_due,v_principal_due+v_interest_due,'pending'
      );
    end loop;
  else
    -- A single-term rollover is one 30-day period. Its agreed rate applies
    -- once to the capitalised principal.
    v_new_interest := round(v_new_principal*v_request.proposed_interest_rate/100,2);
    v_new_total := v_new_principal+v_new_interest;
    v_last_due := current_date+30;
    insert into public.loans (
      previous_loan_id,application_id,applicant_id,guarantor_id,principal,
      interest_rate,interest_amount,total_owed,amount_paid,outstanding_balance,
      loan_type,rollover_count,disbursed_at,due_date,status
    ) values (
      v_old.id,null,v_old.applicant_id,v_old.guarantor_id,v_new_principal,
      v_request.proposed_interest_rate,v_new_interest,v_new_total,0,v_new_total,
      'standard',v_rollover_number,now(),v_last_due::timestamptz,'active'
    ) returning * into v_new;
  end if;

  -- Carry the existing penalty settings to the new term as a fresh policy
  -- snapshot. Accrual starts from the new instalment due dates.
  select * into v_policy from public.loan_penalty_policies where loan_id=v_old.id;
  if found then
    insert into public.loan_penalty_policies (
      loan_id,penalty_method,rate,fixed_fee,grace_days,cap_per_instalment,
      calculation_basis,policy_snapshot,created_by
    ) values (
      v_new.id,v_policy.penalty_method,v_policy.rate,v_policy.fixed_fee,
      v_policy.grace_days,v_policy.cap_per_instalment,v_policy.calculation_basis,
      v_policy.policy_snapshot||jsonb_build_object('copied_from_loan_id',v_old.id,'snapshot_at',now()),
      auth.uid()
    );
  end if;

  select coalesce(max(rollover_number),0)+1 into v_rollover_number
  from public.rollovers where loan_id=v_old.id;
  insert into public.rollovers (
    loan_id,rollover_number,previous_outstanding,new_principal,
    new_interest_rate,new_interest_amount,new_total_owed,rolled_over_at,new_due_date
  ) values (
    v_old.id,v_rollover_number,v_new_principal,v_new_principal,
    v_request.proposed_interest_rate,v_new_interest,v_new_total,now(),v_last_due
  ) returning id into v_rollover_id;

  update public.loans
  set status='rolled_over',outstanding_balance=0,
      rollover_count=coalesce(rollover_count,0)+1,last_rolled_over_at=now()
  where id=v_old.id;

  insert into public.loan_logs (loan_id,activity_type,description,amount,balance_after)
  values (
    v_old.id,'rollover_transfer',
    'Outstanding liability transferred to linked loan '||v_new.id::text||
    ' after borrower consent. No cash was disbursed. Transferred capitalised amount: ₦'||
    to_char(v_new_principal,'FM999,999,999,990.00'),
    v_new_principal,0
  );
  insert into public.loan_logs (loan_id,activity_type,description,amount,balance_after)
  values (
    v_new.id,'rollover_origin',
    'Created from matured loan '||v_old.id::text||
    ' after borrower consent. This is a liability transfer, not a cash disbursement. Principal: ₦'||
    to_char(v_new_principal,'FM999,999,999,990.00')||
    ', interest: ₦'||to_char(v_new_interest,'FM999,999,999,990.00')||
    ', total: ₦'||to_char(v_new_total,'FM999,999,999,990.00'),
    v_new_principal,v_new_total
  );

  update public.multi_term_rollover_requests
  set status='completed',completed_loan_id=v_new.id,reviewed_by=auth.uid(),
      reviewed_at=now(),updated_at=now()
  where id=v_request.id;

  return jsonb_build_object(
    'request_id',v_request.id,'original_loan_id',v_old.id,'new_loan_id',v_new.id,
    'new_principal',v_new_principal,'new_interest',v_new_interest,
    'new_total_owed',v_new_total,'new_due_date',v_last_due,
    'structure',v_request.proposed_structure,
    'term_months',v_request.proposed_term_months,'cash_disbursed',false,
    'rollover_id',v_rollover_id
  );
end;
$$;

revoke all on function public.finalize_multi_term_rollover_request(uuid) from public,anon;
grant execute on function public.finalize_multi_term_rollover_request(uuid) to authenticated;
