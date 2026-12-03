-- Configurable borrower rollover-consent link expiry.
-- Each proposal snapshots the configured expiry at creation so later setting changes
-- do not alter links already sent to borrowers.
alter table public.settings
  add column if not exists rollover_consent_expiry_days integer not null default 7
  check (rollover_consent_expiry_days between 1 and 30);

alter table public.multi_term_rollover_requests
  add column if not exists consent_expires_at timestamptz;

-- The live settings table was empty at inspection. Seed one defaults row only
-- when no settings record exists so the existing admin Settings page can load
-- and operators can change the expiry without touching borrower/loan records.
insert into public.settings (
  standard_interest_rate,
  penalty_interest_rate,
  loan_duration_days,
  monthly_earnings_rate,
  rollover_consent_expiry_days
)
select 18, 20, 30, 10, 7
where not exists (select 1 from public.settings);

create or replace function public.snapshot_rollover_consent_expiry()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days integer;
begin
  if new.consent_token_hash is not null and new.consent_sent_at is not null
     and new.consent_expires_at is null then
    select coalesce(rollover_consent_expiry_days,7)
      into v_days
      from public.settings
      order by id
      limit 1;
    new.consent_expires_at := new.consent_sent_at + make_interval(days => coalesce(v_days,7));
  end if;
  return new;
end;
$$;

drop trigger if exists multi_term_rollover_consent_expiry_snapshot
  on public.multi_term_rollover_requests;
create trigger multi_term_rollover_consent_expiry_snapshot
  before insert on public.multi_term_rollover_requests
  for each row execute function public.snapshot_rollover_consent_expiry();

revoke all on function public.snapshot_rollover_consent_expiry() from public, anon, authenticated;
