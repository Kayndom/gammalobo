-- Additive foundation for configurable multi-term instalment penalties and consent-led rollover.
-- Existing single-term loans, repayments and rollover RPCs are deliberately untouched.

create table if not exists public.loan_penalty_policies (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null unique references public.loans(id) on delete restrict,
  penalty_method text not null check (penalty_method in (
    'none','daily_percentage','fixed_daily_fee',
    'one_time_percentage','one_time_fixed_fee','end_of_instalment_percentage'
  )),
  rate numeric(12,6) not null default 0 check (rate >= 0),
  fixed_fee numeric(14,2) not null default 0 check (fixed_fee >= 0),
  grace_days integer not null default 0 check (grace_days between 0 and 365),
  cap_per_instalment numeric(14,2) check (cap_per_instalment is null or cap_per_instalment >= 0),
  calculation_basis text not null default 'unpaid_instalment_balance'
    check (calculation_basis = 'unpaid_instalment_balance'),
  policy_snapshot jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id)
);

create table if not exists public.loan_penalty_entries (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null references public.loans(id) on delete restrict,
  term_instalment_id uuid not null references public.loan_term_instalments(id) on delete restrict,
  entry_type text not null check (entry_type in ('accrual','waiver','adjustment','reversal')),
  amount numeric(14,2) not null check (amount <> 0),
  effective_date date not null,
  description text not null,
  source_key text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id),
  constraint loan_penalty_entries_source_key_unique unique (source_key)
);

create index if not exists loan_penalty_entries_loan_date_idx
  on public.loan_penalty_entries (loan_id, effective_date, created_at);
create index if not exists loan_penalty_entries_instalment_idx
  on public.loan_penalty_entries (term_instalment_id, effective_date);

create table if not exists public.multi_term_rollover_requests (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null references public.loans(id) on delete restrict,
  request_number integer not null,
  status text not null default 'draft' check (status in (
    'draft','awaiting_borrower_consent','borrower_accepted','borrower_declined',
    'approved','cancelled','completed'
  )),
  unpaid_principal numeric(14,2) not null default 0 check (unpaid_principal >= 0),
  unpaid_earned_interest numeric(14,2) not null default 0 check (unpaid_earned_interest >= 0),
  accrued_penalties numeric(14,2) not null default 0 check (accrued_penalties >= 0),
  proposed_principal numeric(14,2) not null default 0 check (proposed_principal >= 0),
  proposed_structure text check (proposed_structure in ('single_term','multi_term')),
  proposed_term_months integer check (proposed_term_months between 1 and 12),
  proposed_interest_rate numeric(8,4) check (proposed_interest_rate >= 0),
  consent_token_hash text,
  consent_sent_at timestamptz,
  consented_at timestamptz,
  consent_note text,
  reviewed_by uuid references auth.users(id),
  reviewed_at timestamptz,
  completed_loan_id uuid references public.loans(id) on delete restrict,
  reconciliation_snapshot jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (loan_id, request_number),
  check (
    (proposed_structure is distinct from 'multi_term')
    or proposed_term_months is not null
  )
);

create unique index if not exists multi_term_rollover_one_open_request
  on public.multi_term_rollover_requests (loan_id)
  where status in ('draft','awaiting_borrower_consent','borrower_accepted');

alter table public.loan_penalty_policies enable row level security;
alter table public.loan_penalty_entries enable row level security;
alter table public.multi_term_rollover_requests enable row level security;

grant select, insert, update, delete on public.loan_penalty_policies to authenticated;
grant select, insert, update, delete on public.loan_penalty_entries to authenticated;
grant select, insert, update, delete on public.multi_term_rollover_requests to authenticated;

drop policy if exists loan_penalty_policies_admin_only on public.loan_penalty_policies;
create policy loan_penalty_policies_admin_only on public.loan_penalty_policies
  for all to authenticated
  using ((select public.is_regnum_admin()))
  with check ((select public.is_regnum_admin()));

drop policy if exists loan_penalty_entries_admin_only on public.loan_penalty_entries;
create policy loan_penalty_entries_admin_only on public.loan_penalty_entries
  for all to authenticated
  using ((select public.is_regnum_admin()))
  with check ((select public.is_regnum_admin()));

drop policy if exists multi_term_rollover_requests_admin_only on public.multi_term_rollover_requests;
create policy multi_term_rollover_requests_admin_only on public.multi_term_rollover_requests
  for all to authenticated
  using ((select public.is_regnum_admin()))
  with check ((select public.is_regnum_admin()));

-- Penalty entries are append-only. Corrections must be separate waiver/adjustment/reversal rows.
create or replace function public.prevent_loan_penalty_entry_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'Penalty ledger entries are append-only; add a waiver, adjustment or reversal entry instead';
end;
$$;

drop trigger if exists loan_penalty_entries_no_mutation on public.loan_penalty_entries;
create trigger loan_penalty_entries_no_mutation
  before update or delete on public.loan_penalty_entries
  for each row execute function public.prevent_loan_penalty_entry_mutation();

revoke all on function public.prevent_loan_penalty_entry_mutation() from public, anon;
