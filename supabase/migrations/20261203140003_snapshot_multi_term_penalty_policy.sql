-- Snapshot admin-selected penalty terms from application to the multi-term loan at disbursement.
alter table public.applications
  add column if not exists penalty_method text not null default 'none'
    check (penalty_method in ('none','daily_percentage','fixed_daily_fee','one_time_percentage','one_time_fixed_fee','end_of_instalment_percentage')),
  add column if not exists penalty_rate numeric(12,6) not null default 0 check (penalty_rate >= 0),
  add column if not exists penalty_fixed_fee numeric(14,2) not null default 0 check (penalty_fixed_fee >= 0),
  add column if not exists penalty_grace_days integer not null default 0 check (penalty_grace_days between 0 and 365),
  add column if not exists penalty_cap_per_instalment numeric(14,2) check (penalty_cap_per_instalment is null or penalty_cap_per_instalment >= 0);

create or replace function public.snapshot_multi_term_penalty_policy()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_app public.applications%rowtype;
begin
  if new.loan_type <> 'multi_term' or new.application_id is null then
    return new;
  end if;

  select * into v_app from public.applications where id = new.application_id;
  if not found then
    raise exception 'Application record not found while saving penalty policy';
  end if;

  insert into public.loan_penalty_policies (
    loan_id, penalty_method, rate, fixed_fee, grace_days,
    cap_per_instalment, policy_snapshot, created_by
  ) values (
    new.id, v_app.penalty_method, v_app.penalty_rate, v_app.penalty_fixed_fee,
    v_app.penalty_grace_days, v_app.penalty_cap_per_instalment,
    jsonb_build_object(
      'method',v_app.penalty_method,'rate',v_app.penalty_rate,
      'fixed_fee',v_app.penalty_fixed_fee,'grace_days',v_app.penalty_grace_days,
      'cap_per_instalment',v_app.penalty_cap_per_instalment,
      'basis','unpaid_instalment_balance',
      'source_application_id',v_app.id
    ), auth.uid()
  );
  return new;
end;
$$;

drop trigger if exists loans_snapshot_multi_term_penalty_policy on public.loans;
create trigger loans_snapshot_multi_term_penalty_policy
  after insert on public.loans
  for each row execute function public.snapshot_multi_term_penalty_policy();

revoke all on function public.snapshot_multi_term_penalty_policy() from public, anon;
