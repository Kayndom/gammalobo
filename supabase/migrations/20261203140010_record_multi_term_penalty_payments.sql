-- Allow separately recording accrued penalty payments without corrupting
-- the scheduled principal/interest allocation ledger.
alter table public.instalments
  add column if not exists payment_category text not null default 'repayment'
  check (payment_category in ('repayment','penalty'));

alter table public.loan_penalty_entries
  drop constraint if exists loan_penalty_entries_entry_type_check;
alter table public.loan_penalty_entries
  add constraint loan_penalty_entries_entry_type_check
  check (entry_type in ('accrual','waiver','adjustment','reversal','payment'));

create or replace function public.record_multi_term_penalty_payment(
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
  v_schedule record;
  v_payment_id uuid;
  v_remaining numeric(14,2);
  v_available numeric(14,2);
  v_apply numeric(14,2);
  v_penalty_balance numeric(14,2);
  v_schedule_balance numeric(14,2);
  v_new_status text;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_amount is null or p_amount <= 0 or p_payment_date is null then
    raise exception 'Enter a valid penalty payment amount and date';
  end if;
  if p_payment_date > current_date then
    raise exception 'Penalty payment date cannot be in the future';
  end if;

  select * into v_loan from public.loans
  where id = p_loan_id and loan_type = 'multi_term'
  for update;
  if not found or v_loan.status not in ('active','overdue') then
    raise exception 'Open multi-term loan not found';
  end if;

  -- Refresh accruals first. A backdated payment can only settle penalties
  -- that had accrued by its effective date; later penalties remain due.
  perform public.accrue_multi_term_penalties(p_loan_id,current_date);

  select coalesce(sum(amount),0) into v_penalty_balance
  from public.loan_penalty_entries
  where loan_id = p_loan_id and effective_date <= p_payment_date;
  if p_amount > greatest(0,v_penalty_balance) + 0.009 then
    raise exception 'Penalty payment exceeds the accrued penalty balance on the selected payment date';
  end if;

  insert into public.instalments (
    loan_id,amount_paid,allocated_principal,allocated_interest,
    rollover_number,payment_date,note,payment_category
  ) values (
    p_loan_id,round(p_amount,2),0,0,0,p_payment_date,
    coalesce(nullif(trim(p_note),''),'Penalty payment'),'penalty'
  ) returning id into v_payment_id;

  v_remaining := round(p_amount,2);
  for v_schedule in
    select s.id,s.instalment_number,s.due_date,
      coalesce(sum(e.amount),0) as penalty_due
    from public.loan_term_instalments s
    left join public.loan_penalty_entries e
      on e.term_instalment_id=s.id and e.effective_date <= p_payment_date
    where s.loan_id=p_loan_id
    group by s.id,s.instalment_number,s.due_date
    having coalesce(sum(e.amount),0)>0
    order by s.due_date,s.instalment_number
  loop
    exit when v_remaining <= 0.009;
    v_apply := least(v_remaining,v_schedule.penalty_due);
    insert into public.loan_penalty_entries (
      loan_id,term_instalment_id,entry_type,amount,effective_date,
      description,metadata,created_by
    ) values (
      p_loan_id,v_schedule.id,'payment',-v_apply,p_payment_date,
      'Penalty payment allocated to instalment '||v_schedule.instalment_number,
      jsonb_build_object('payment_id',v_payment_id,'note',p_note),
      auth.uid()
    );
    v_remaining := v_remaining-v_apply;
  end loop;

  if v_remaining > 0.009 then
    raise exception 'Penalty payment could not be fully allocated';
  end if;

  select coalesce(sum(outstanding_amount),0) into v_schedule_balance
  from public.loan_term_instalments where loan_id=p_loan_id;
  select greatest(0,coalesce(sum(amount),0)) into v_penalty_balance
  from public.loan_penalty_entries where loan_id=p_loan_id;

  v_new_status := case
    when v_schedule_balance <= 0.009 and v_penalty_balance <= 0.009 then 'settled'
    when exists (
      select 1 from public.loan_term_instalments
      where loan_id=p_loan_id and outstanding_amount>0 and due_date<current_date
    ) or v_penalty_balance>0.009 then 'overdue'
    else 'active'
  end;

  update public.loans
  set outstanding_balance=greatest(0,v_schedule_balance),
      status=v_new_status
  where id=p_loan_id;

  insert into public.loan_logs (loan_id,activity_type,description,amount,balance_after)
  values (
    p_loan_id,'penalty_payment',
    'Penalty payment received: ₦'||to_char(round(p_amount,2),'FM999,999,999,990.00')||
    case when nullif(trim(p_note),'') is not null then ' — '||trim(p_note) else '' end,
    round(p_amount,2),v_penalty_balance
  );

  if v_new_status='settled' then
    insert into public.loan_logs (loan_id,activity_type,description,amount,balance_after)
    values (p_loan_id,'settled','Multi-term loan and accrued penalties fully settled.',0,0);
  end if;

  return jsonb_build_object(
    'instalment_id',v_payment_id,'amount_paid',coalesce(v_loan.amount_paid,0),
    'outstanding_balance',greatest(0,v_schedule_balance),
    'outstanding_penalties',v_penalty_balance,'status',v_new_status,
    'allocated_principal',0,'allocated_interest',0,'rollover_number',0
  );
end;
$$;

revoke all on function public.record_multi_term_penalty_payment(uuid,numeric,date,text) from public,anon;
grant execute on function public.record_multi_term_penalty_payment(uuid,numeric,date,text) to authenticated;
