-- A penalty policy is a contract snapshot: once the loan is created it cannot be
-- edited in place. The application terms and loan-creation trigger own the snapshot.
create or replace function public.prevent_multi_term_penalty_policy_mutation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'A loan penalty policy is immutable after loan creation; create a new loan with agreed terms or use an audited waiver';
end;
$$;

drop trigger if exists loan_penalty_policies_immutable on public.loan_penalty_policies;
create trigger loan_penalty_policies_immutable
  before update or delete on public.loan_penalty_policies
  for each row execute function public.prevent_multi_term_penalty_policy_mutation();

revoke all on function public.prevent_multi_term_penalty_policy_mutation() from public,anon;
revoke all on function public.set_multi_term_penalty_policy(uuid,text,numeric,numeric,integer,numeric) from public,anon,authenticated;
