-- REGNUM public-data access hardening.
--
-- IMPORTANT DEPLOYMENT ORDER:
-- 1. Deploy and test token-scoped public-intake Edge Functions.
-- 2. Update borrower and guarantor forms to use those functions only.
-- 3. Test the complete public and admin workflows on a non-production project.
-- 4. Only then apply this migration to production.
--
-- This migration does not modify or delete business rows.
-- The sole administrator is explicitly allowlisted by Supabase Auth UUID.
-- Public invitation workflows must go through token-validating Edge Functions.

begin;

-- Private allowlist: never directly accessible through the Data API.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table if not exists private.regnum_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
revoke all on table private.regnum_admins from public, anon, authenticated;

-- Register the one currently authorised administrator.
insert into private.regnum_admins (user_id)
values ('04fd21b1-1c2e-4f4a-8087-781b5943695f'::uuid)
on conflict (user_id) do nothing;

-- RLS helper. SECURITY DEFINER is required because the allowlist is private.
create or replace function public.is_regnum_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from private.regnum_admins a
    where a.user_id = (select auth.uid())
  );
$$;

revoke all on function public.is_regnum_admin() from public, anon;
grant execute on function public.is_regnum_admin() to authenticated, service_role;

-- Remove all direct anonymous and inherited PUBLIC table privileges.
revoke all on table
  public.applicants, public.applications, public.guarantors,
  public.loans, public.instalments, public.loan_logs, public.rollovers,
  public.capital_injections, public.profit_withdrawals,
  public.investors, public.investments, public.investor_accruals,
  public.investor_payments, public.settings, public.audit_logs
from anon, public;

-- Authenticated clients retain table privileges, but RLS below limits them
-- to the explicitly allowlisted administrator.
grant select, insert, update, delete on table
  public.applicants, public.applications, public.guarantors,
  public.loans, public.instalments, public.loan_logs, public.rollovers,
  public.capital_injections, public.profit_withdrawals,
  public.investors, public.investments, public.investor_accruals,
  public.investor_payments
to authenticated;

grant select, update on table public.settings to authenticated;
grant select on table public.audit_logs to authenticated;

-- Remove every existing policy on the audited business tables. Permissive
-- policies OR together, so leaving even one PUBLIC policy would be unsafe.
do $$
declare
  v_table text;
  v_policy record;
  v_tables text[] := array[
    'applicants','applications','guarantors','loans','instalments',
    'loan_logs','rollovers','capital_injections','profit_withdrawals',
    'investors','investments','investor_accruals','investor_payments',
    'settings','audit_logs'
  ];
begin
  foreach v_table in array v_tables loop
    -- Policies do not protect a table unless row-level security is enabled.
    execute format('alter table public.%I enable row level security', v_table);

    for v_policy in
      select policyname from pg_policies
      where schemaname = 'public' and tablename = v_table
    loop
      execute format('drop policy %I on public.%I', v_policy.policyname, v_table);
    end loop;
  end loop;
end;
$$;

-- Admin-only policies for operational and financial tables.
do $$
declare
  v_table text;
  v_tables text[] := array[
    'applicants','applications','guarantors','loans','instalments',
    'loan_logs','rollovers','capital_injections','profit_withdrawals',
    'investors','investments','investor_accruals','investor_payments'
  ];
begin
  foreach v_table in array v_tables loop
    execute format(
      'create policy %I on public.%I for all to authenticated using ((select public.is_regnum_admin())) with check ((select public.is_regnum_admin()))',
      v_table || '_regnum_admin_only', v_table
    );
  end loop;
end;
$$;

create policy settings_regnum_admin_read
  on public.settings for select to authenticated
  using ((select public.is_regnum_admin()));

create policy settings_regnum_admin_update
  on public.settings for update to authenticated
  using ((select public.is_regnum_admin()))
  with check ((select public.is_regnum_admin()));

create policy audit_logs_regnum_admin_read
  on public.audit_logs for select to authenticated
  using ((select public.is_regnum_admin()));

commit;
