-- REGNUM public-data access hardening.
--
-- IMPORTANT DEPLOYMENT ORDER:
-- 1. Deploy the token-scoped public-intake Edge Function.
-- 2. Deploy the frontend changes so /apply, /guarantor and /consent use that function.
-- 3. Test borrower and guarantor links end-to-end on a non-production project.
-- 4. Only then apply this migration to the production database.
--
-- This migration does not modify or delete business rows. It removes direct
-- unauthenticated table access and keeps authenticated workspace access.
-- Public invitation workflows must go through the Edge Function, which
-- validates the relevant one-time/bearer token and returns only required fields.

begin;

-- Remove broad grants inherited directly or through PUBLIC.
revoke all on table
  public.applicants,
  public.applications,
  public.guarantors,
  public.loans,
  public.instalments,
  public.loan_logs,
  public.rollovers,
  public.capital_injections,
  public.profit_withdrawals,
  public.investors,
  public.investments,
  public.investor_accruals,
  public.investor_payments,
  public.settings,
  public.audit_logs
from anon, public;

-- Admin workspace uses the authenticated Supabase session.
grant select, insert, update, delete on table
  public.applicants,
  public.applications,
  public.guarantors,
  public.loans,
  public.instalments,
  public.loan_logs,
  public.rollovers,
  public.capital_injections,
  public.profit_withdrawals,
  public.investors,
  public.investments,
  public.investor_accruals,
  public.investor_payments
to authenticated;

grant select, update on table public.settings to authenticated;
grant select on table public.audit_logs to authenticated;

-- Replace every existing policy on these tables. In particular, remove
-- permissive PUBLIC policies: permissive policies combine with OR.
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
    for v_policy in
      select policyname
      from pg_policies
      where schemaname = 'public' and tablename = v_table
    loop
      execute format('drop policy %I on public.%I', v_policy.policyname, v_table);
    end loop;
  end loop;
end;
$$;

-- Authenticated administrator policies. The app currently has no public
-- sign-up route; access still requires a valid Supabase Auth session.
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
      'create policy %I on public.%I for all to authenticated using (auth.uid() is not null) with check (auth.uid() is not null)',
      v_table || '_authenticated_access', v_table
    );
  end loop;
end;
$$;

create policy settings_authenticated_read
  on public.settings for select to authenticated
  using (auth.uid() is not null);

create policy settings_authenticated_update
  on public.settings for update to authenticated
  using (auth.uid() is not null)
  with check (auth.uid() is not null);

create policy audit_logs_authenticated_read
  on public.audit_logs for select to authenticated
  using (auth.uid() is not null);

commit;
