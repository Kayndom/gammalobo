-- Multi-month instalment lending foundation.
-- Additive only: existing loans and payment records are not rewritten.

alter table public.settings
  add column if not exists max_loan_term_months integer not null default 12
    check (max_loan_term_months between 1 and 12),
  add column if not exists daily_overdue_penalty_rate numeric(8,4) not null default 0
    check (daily_overdue_penalty_rate >= 0),
  add column if not exists overdue_grace_period_days integer not null default 7
    check (overdue_grace_period_days between 0 and 90),
  add column if not exists overdue_penalty_cap_percent numeric(8,4) not null default 10
    check (overdue_penalty_cap_percent >= 0);

alter table public.loans
  add column if not exists loan_term_months integer,
  add column if not exists repayment_frequency text not null default 'monthly'
    check (repayment_frequency in ('monthly', 'single_maturity')),
  add column if not exists interest_model text not null default 'legacy_flat'
    check (interest_model in ('legacy_flat', 'flat_monthly'));

create table if not exists public.loan_repayment_schedule (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null references public.loans(id) on delete restrict,
  instalment_number integer not null check (instalment_number > 0),
  due_date date not null,
  principal_due numeric(14,2) not null check (principal_due >= 0),
  interest_due numeric(14,2) not null check (interest_due >= 0),
  amount_due numeric(14,2) not null check (amount_due >= 0),
  amount_paid numeric(14,2) not null default 0 check (amount_paid >= 0),
  status text not null default 'upcoming'
    check (status in ('upcoming', 'due', 'partial', 'paid', 'overdue')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (loan_id, instalment_number),
  check (amount_paid <= amount_due)
);

create index if not exists loan_repayment_schedule_due_idx
  on public.loan_repayment_schedule (due_date, status);

create table if not exists public.loan_overdue_penalties (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null references public.loans(id) on delete restrict,
  schedule_id uuid not null references public.loan_repayment_schedule(id) on delete restrict,
  charge_date date not null,
  overdue_balance_basis numeric(14,2) not null check (overdue_balance_basis >= 0),
  daily_rate_percent numeric(8,4) not null check (daily_rate_percent >= 0),
  amount numeric(14,2) not null check (amount >= 0),
  created_at timestamptz not null default now(),
  unique (schedule_id, charge_date)
);

create index if not exists loan_overdue_penalties_loan_idx
  on public.loan_overdue_penalties (loan_id, charge_date);

alter table public.loan_repayment_schedule enable row level security;
alter table public.loan_overdue_penalties enable row level security;

drop policy if exists loan_repayment_schedule_regnum_admin_only on public.loan_repayment_schedule;
create policy loan_repayment_schedule_regnum_admin_only
  on public.loan_repayment_schedule for all to authenticated
  using (public.is_regnum_admin())
  with check (public.is_regnum_admin());

drop policy if exists loan_overdue_penalties_regnum_admin_only on public.loan_overdue_penalties;
create policy loan_overdue_penalties_regnum_admin_only
  on public.loan_overdue_penalties for all to authenticated
  using (public.is_regnum_admin())
  with check (public.is_regnum_admin());

-- Generate equal monthly instalments for a newly disbursed multi-month loan.
-- The first due date is one calendar month after disbursement.
create or replace function public.generate_loan_repayment_schedule(
  p_loan_id uuid,
  p_term_months integer
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_loan public.loans%rowtype;
  v_max_months integer;
  v_monthly_interest numeric(14,2);
  v_principal_base numeric(14,2);
  v_interest_base numeric(14,2);
  v_principal numeric(14,2);
  v_interest numeric(14,2);
  v_due date;
  v_start date;
  v_i integer;
  v_total numeric(14,2) := 0;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  if p_term_months is null or p_term_months < 1 then
    raise exception 'Loan term must be at least one month';
  end if;

  select * into v_loan from public.loans where id = p_loan_id for update;
  if not found then raise exception 'Loan not found'; end if;
  if exists (select 1 from public.loan_repayment_schedule where loan_id = p_loan_id) then
    raise exception 'A repayment schedule already exists for this loan';
  end if;
  select max_loan_term_months into v_max_months
    from public.settings order by id limit 1;
  if p_term_months > coalesce(v_max_months, 12) then
    raise exception 'Requested term exceeds the administrator maximum';
  end if;

  v_start := coalesce(v_loan.disbursed_at::date, current_date);
  v_monthly_interest := round(v_loan.principal * v_loan.interest_rate / 100, 2);
  v_principal_base := trunc(v_loan.principal / p_term_months, 2);
  v_interest_base := v_monthly_interest;

  for v_i in 1..p_term_months loop
    v_principal := case when v_i = p_term_months
      then round(v_loan.principal - (v_principal_base * (p_term_months - 1)), 2)
      else v_principal_base end;
    v_interest := case when v_i = p_term_months
      then round((v_monthly_interest * p_term_months) -
        (v_interest_base * (p_term_months - 1)), 2)
      else v_interest_base end;
    v_due := (v_start + make_interval(months => v_i))::date;

    insert into public.loan_repayment_schedule
      (loan_id, instalment_number, due_date, principal_due, interest_due, amount_due)
    values
      (p_loan_id, v_i, v_due, v_principal, v_interest, v_principal + v_interest);
    v_total := v_total + v_principal + v_interest;
  end loop;

  update public.loans
    set loan_term_months = p_term_months,
        repayment_frequency = 'monthly',
        interest_model = 'flat_monthly'
    where id = p_loan_id;

  return jsonb_build_object(
    'loan_id', p_loan_id,
    'term_months', p_term_months,
    'monthly_interest', v_monthly_interest,
    'total_repayment', v_total
  );
end;
$$;

revoke all on function public.generate_loan_repayment_schedule(uuid, integer) from public;
grant execute on function public.generate_loan_repayment_schedule(uuid, integer) to authenticated;

-- Accrue simple daily penalties idempotently. This records charges but does not
-- compound them or add them to principal. A zero configured rate disables accrual.
create or replace function public.accrue_daily_overdue_penalties(p_as_of date default current_date)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_settings public.settings%rowtype;
  v_schedule record;
  v_day date;
  v_basis numeric(14,2);
  v_existing numeric(14,2);
  v_cap numeric(14,2);
  v_charge numeric(14,2);
  v_inserted integer := 0;
begin
  if auth.uid() is null or not public.is_regnum_admin() then
    raise exception 'Administrator access required';
  end if;
  select * into v_settings from public.settings order by id limit 1;
  if not found or coalesce(v_settings.daily_overdue_penalty_rate, 0) <= 0 then
    return 0;
  end if;

  for v_schedule in
    select s.*, l.id as parent_loan_id
    from public.loan_repayment_schedule s
    join public.loans l on l.id = s.loan_id
    where s.amount_paid < s.amount_due
      and s.due_date + coalesce(v_settings.overdue_grace_period_days, 7) < p_as_of
      and l.status not in ('settled', 'cancelled')
    order by s.due_date, s.instalment_number
    for update of s
  loop
    v_basis := greatest(0, v_schedule.amount_due - v_schedule.amount_paid);
    v_cap := round(v_schedule.amount_due *
      coalesce(v_settings.overdue_penalty_cap_percent, 10) / 100, 2);
    select coalesce(sum(amount), 0) into v_existing
      from public.loan_overdue_penalties where schedule_id = v_schedule.id;

    v_day := v_schedule.due_date +
      coalesce(v_settings.overdue_grace_period_days, 7) + 1;
    while v_day <= p_as_of and v_existing < v_cap and v_basis > 0 loop
      if not exists (
        select 1 from public.loan_overdue_penalties
        where schedule_id = v_schedule.id and charge_date = v_day
      ) then
        v_charge := least(
          round(v_basis * v_settings.daily_overdue_penalty_rate / 100, 2),
          greatest(0, v_cap - v_existing)
        );
        if v_charge > 0 then
          insert into public.loan_overdue_penalties
            (loan_id, schedule_id, charge_date, overdue_balance_basis, daily_rate_percent, amount)
          values
            (v_schedule.loan_id, v_schedule.id, v_day, v_basis,
             v_settings.daily_overdue_penalty_rate, v_charge)
          on conflict (schedule_id, charge_date) do nothing;
          if found then
            v_existing := v_existing + v_charge;
            v_inserted := v_inserted + 1;
          end if;
        end if;
      end if;
      v_day := v_day + 1;
    end loop;
  end loop;
  return v_inserted;
end;
$$;

revoke all on function public.accrue_daily_overdue_penalties(date) from public;
grant execute on function public.accrue_daily_overdue_penalties(date) to authenticated;
