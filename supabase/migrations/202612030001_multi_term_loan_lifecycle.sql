-- Add an isolated multi-term loan lifecycle. Existing standard-loan RPCs and rows remain unchanged.
alter table public.loans
  add column if not exists term_months integer,
  add column if not exists monthly_interest_rate numeric(8,4);

create table public.loan_term_instalments (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null references public.loans(id) on delete restrict,
  instalment_number integer not null check (instalment_number between 1 and 12),
  due_date date not null,
  principal_due numeric(14,2) not null check (principal_due >= 0),
  interest_due numeric(14,2) not null check (interest_due >= 0),
  amount_due numeric(14,2) not null check (amount_due >= 0),
  principal_paid numeric(14,2) not null default 0 check (principal_paid >= 0),
  interest_paid numeric(14,2) not null default 0 check (interest_paid >= 0),
  amount_paid numeric(14,2) not null default 0 check (amount_paid >= 0),
  outstanding_amount numeric(14,2) not null check (outstanding_amount >= 0),
  status text not null default 'pending' check (status in ('pending','partially_paid','overdue','paid')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (loan_id, instalment_number)
);

create table public.loan_term_payment_allocations (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.instalments(id) on delete restrict,
  term_instalment_id uuid not null references public.loan_term_instalments(id) on delete restrict,
  amount numeric(14,2) not null check (amount > 0),
  principal_amount numeric(14,2) not null default 0 check (principal_amount >= 0),
  interest_amount numeric(14,2) not null default 0 check (interest_amount >= 0),
  created_at timestamptz not null default now(),
  unique (payment_id, term_instalment_id)
);

create index loan_term_instalments_loan_due_idx
  on public.loan_term_instalments (loan_id, due_date, instalment_number);
create index loan_term_payment_allocations_payment_idx
  on public.loan_term_payment_allocations (payment_id);

alter table public.loan_term_instalments enable row level security;
alter table public.loan_term_payment_allocations enable row level security;
grant select, insert, update, delete on public.loan_term_instalments to authenticated;
grant select, insert, update, delete on public.loan_term_payment_allocations to authenticated;

create policy loan_term_instalments_admin_only
  on public.loan_term_instalments for all to authenticated
  using ((select public.is_regnum_admin()))
  with check ((select public.is_regnum_admin()));
create policy loan_term_payment_allocations_admin_only
  on public.loan_term_payment_allocations for all to authenticated
  using ((select public.is_regnum_admin()))
  with check ((select public.is_regnum_admin()));

create or replace function public.create_multi_term_loan(
  p_application_id uuid,
  p_monthly_interest_rate numeric,
  p_term_months integer
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_app public.applications%rowtype;
  v_loan public.loans%rowtype;
  v_principal numeric(14,2);
  v_rate numeric(8,4);
  v_total_interest numeric(14,2);
  v_total numeric(14,2);
  v_monthly_principal numeric(14,2);
  v_monthly_interest numeric(14,2);
  v_principal_due numeric(14,2);
  v_interest_due numeric(14,2);
  v_due_date date;
  v_last_due_date date;
  i integer;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_term_months is null or p_term_months < 1 or p_term_months > 12 then
    raise exception 'Term must be between 1 and 12 months';
  end if;
  if p_monthly_interest_rate is null or p_monthly_interest_rate < 0 then
    raise exception 'Enter a valid monthly interest rate';
  end if;

  select * into v_app
  from public.applications
  where id = p_application_id and status = 'approved'
  for update;
  if not found then raise exception 'Approved application not found'; end if;

  if exists (select 1 from public.loans where application_id = p_application_id) then
    raise exception 'A loan has already been created for this application';
  end if;

  v_principal := round(v_app.loan_amount_requested, 2);
  v_rate := p_monthly_interest_rate;
  v_total_interest := round(v_principal * v_rate / 100 * p_term_months, 2);
  v_total := v_principal + v_total_interest;
  v_monthly_principal := round(v_principal / p_term_months, 2);
  v_monthly_interest := round(v_principal * v_rate / 100, 2);
  v_last_due_date := (current_date + (p_term_months || ' months')::interval)::date;

  insert into public.loans (
    application_id, applicant_id, guarantor_id, principal, interest_rate,
    interest_amount, total_owed, amount_paid, outstanding_balance, loan_type,
    rollover_count, disbursed_at, due_date, status, term_months, monthly_interest_rate
  ) values (
    v_app.id, v_app.applicant_id, v_app.guarantor_id, v_principal, v_rate,
    v_total_interest, v_total, 0, v_total, 'multi_term',
    0, now(), v_last_due_date::timestamptz, 'active', p_term_months, v_rate
  ) returning * into v_loan;

  for i in 1..p_term_months loop
    v_principal_due := case when i = p_term_months
      then v_principal - (v_monthly_principal * (p_term_months - 1))
      else v_monthly_principal end;
    v_interest_due := case when i = p_term_months
      then v_total_interest - (v_monthly_interest * (p_term_months - 1))
      else v_monthly_interest end;
    v_due_date := (current_date + (i || ' months')::interval)::date;

    insert into public.loan_term_instalments (
      loan_id, instalment_number, due_date, principal_due, interest_due,
      amount_due, outstanding_amount, status
    ) values (
      v_loan.id, i, v_due_date, v_principal_due, v_interest_due,
      v_principal_due + v_interest_due, v_principal_due + v_interest_due, 'pending'
    );
  end loop;

  insert into public.loan_logs (loan_id, activity_type, description, amount, balance_after)
  values (
    v_loan.id, 'disbursement',
    'Multi-term loan disbursed. Principal: ₦' || to_char(v_principal, 'FM999,999,999,990.00') ||
    ', Monthly interest rate: ' || v_rate::text || '%, Term: ' || p_term_months::text ||
    ' months, Total interest: ₦' || to_char(v_total_interest, 'FM999,999,999,990.00') ||
    ', Total repayment: ₦' || to_char(v_total, 'FM999,999,999,990.00'),
    v_principal, v_total
  );

  return jsonb_build_object(
    'id', v_loan.id, 'application_id', v_loan.application_id,
    'applicant_id', v_loan.applicant_id, 'guarantor_id', v_loan.guarantor_id,
    'principal', v_principal, 'interest_rate', v_rate,
    'monthly_interest_rate', v_rate, 'term_months', p_term_months,
    'interest_amount', v_total_interest, 'total_owed', v_total,
    'amount_paid', 0, 'outstanding_balance', v_total,
    'loan_type', 'multi_term', 'status', 'active',
    'disbursed_at', v_loan.disbursed_at, 'due_date', v_loan.due_date
  );
end;
$$;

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
  v_new_paid numeric(14,2);
  v_new_status text;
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
  if p_amount > coalesce(v_loan.outstanding_balance, 0) then
    raise exception 'Payment exceeds the current outstanding balance';
  end if;

  insert into public.instalments (
    loan_id, amount_paid, allocated_principal, allocated_interest,
    rollover_number, payment_date, note
  ) values (
    p_loan_id, p_amount, 0, 0, 0, p_payment_date, p_note
  ) returning id into v_payment_id;

  v_remaining := round(p_amount, 2);
  for v_schedule in
    select * from public.loan_term_instalments
    where loan_id = p_loan_id and outstanding_amount > 0
    order by due_date, instalment_number
    for update
  loop
    exit when v_remaining <= 0;
    v_apply := least(v_remaining, v_schedule.outstanding_amount);
    v_principal_remaining := greatest(0, v_schedule.principal_due - v_schedule.principal_paid);
    v_principal_alloc := least(v_apply, v_principal_remaining);
    v_interest_alloc := v_apply - v_principal_alloc;

    update public.loan_term_instalments
    set principal_paid = principal_paid + v_principal_alloc,
        interest_paid = interest_paid + v_interest_alloc,
        amount_paid = amount_paid + v_apply,
        outstanding_amount = greatest(0, outstanding_amount - v_apply),
        status = case
          when greatest(0, outstanding_amount - v_apply) = 0 then 'paid'
          when due_date < current_date then 'overdue'
          else 'partially_paid'
        end,
        updated_at = now()
    where id = v_schedule.id;

    insert into public.loan_term_payment_allocations (
      payment_id, term_instalment_id, amount, principal_amount, interest_amount
    ) values (
      v_payment_id, v_schedule.id, v_apply, v_principal_alloc, v_interest_alloc
    );

    v_total_principal := v_total_principal + v_principal_alloc;
    v_total_interest := v_total_interest + v_interest_alloc;
    v_remaining := v_remaining - v_apply;
  end loop;

  if v_remaining > 0.009 then
    raise exception 'Payment could not be fully allocated to the repayment schedule';
  end if;

  update public.instalments
  set allocated_principal = v_total_principal,
      allocated_interest = v_total_interest
  where id = v_payment_id;

  select coalesce(sum(outstanding_amount), 0)
  into v_new_balance
  from public.loan_term_instalments where loan_id = p_loan_id;
  v_new_paid := coalesce(v_loan.amount_paid, 0) + p_amount;
  v_new_status := case
    when v_new_balance <= 0.009 then 'settled'
    when exists (
      select 1 from public.loan_term_instalments
      where loan_id = p_loan_id and outstanding_amount > 0 and due_date < current_date
    ) then 'overdue'
    else 'active'
  end;

  update public.loans
  set amount_paid = v_new_paid,
      outstanding_balance = greatest(0, v_new_balance),
      status = v_new_status
  where id = p_loan_id;

  insert into public.loan_logs (loan_id, activity_type, description, amount, balance_after)
  values (
    p_loan_id, 'payment',
    'Multi-term repayment received: ₦' || to_char(p_amount, 'FM999,999,999,990.00') ||
    case when nullif(trim(p_note), '') is not null then ' — ' || trim(p_note) else '' end,
    p_amount, greatest(0, v_new_balance)
  );

  if v_new_status = 'settled' then
    insert into public.loan_logs (loan_id, activity_type, description, amount, balance_after)
    values (p_loan_id, 'settled', 'Multi-term loan fully settled.', 0, 0);
  end if;

  return jsonb_build_object(
    'instalment_id', v_payment_id, 'amount_paid', v_new_paid,
    'outstanding_balance', greatest(0, v_new_balance), 'status', v_new_status,
    'allocated_principal', v_total_principal,
    'allocated_interest', v_total_interest, 'rollover_number', 0
  );
end;
$$;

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
    when l.outstanding_balance <= 0 then 'settled'
    when exists (
      select 1 from public.loan_term_instalments s
      where s.loan_id = l.id and s.outstanding_amount > 0 and s.due_date < current_date
    ) then 'overdue'
    else 'active'
  end
  where l.loan_type = 'multi_term' and l.status in ('active','overdue');
end;
$$;

revoke all on function public.create_multi_term_loan(uuid,numeric,integer) from public, anon;
revoke all on function public.record_multi_term_repayment(uuid,numeric,date,text) from public, anon;
revoke all on function public.check_overdue_multi_term_loans() from public, anon;
grant execute on function public.create_multi_term_loan(uuid,numeric,integer) to authenticated;
grant execute on function public.record_multi_term_repayment(uuid,numeric,date,text) to authenticated;
grant execute on function public.check_overdue_multi_term_loans() to authenticated;
