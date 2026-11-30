-- Persistent token-scoped throttling for public invitation endpoints.
-- The Edge Function calls this before any token-scoped read or write.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table if not exists private.public_intake_rate_limits (
  token_hash text not null,
  action text not null,
  window_started_at timestamptz not null,
  request_count integer not null check (request_count >= 0),
  primary key (token_hash, action)
);
revoke all on table private.public_intake_rate_limits from public, anon, authenticated;

create or replace function public.consume_public_intake_rate_limit(
  p_token text,
  p_action text,
  p_limit integer default 12,
  p_window_seconds integer default 600
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
  v_hash text;
begin
  if p_token is null or length(p_token) > 64
     or p_action is null or length(p_action) > 40
     or p_limit < 1 or p_limit > 100
     or p_window_seconds < 30 or p_window_seconds > 3600 then
    return false;
  end if;

  v_hash := md5(p_token);

  -- Keep the private throttle table bounded.
  delete from private.public_intake_rate_limits
  where window_started_at < now() - interval '2 days';

  insert into private.public_intake_rate_limits (
    token_hash, action, window_started_at, request_count
  ) values (
    v_hash, p_action, now(), 1
  )
  on conflict (token_hash, action) do update
  set
    request_count = case
      when current_limit.window_started_at
           < now() - make_interval(secs => p_window_seconds)
        then 1
      else current_limit.request_count + 1
    end,
    window_started_at = case
      when private.public_intake_rate_limits.window_started_at
           < now() - make_interval(secs => p_window_seconds)
        then now()
      else private.public_intake_rate_limits.window_started_at
    end
  returning request_count into v_count;

  return v_count <= p_limit;
end;
$$;

revoke all on function public.consume_public_intake_rate_limit(text,text,integer,integer)
  from public, anon, authenticated;
grant execute on function public.consume_public_intake_rate_limit(text,text,integer,integer)
  to service_role;

comment on table private.public_intake_rate_limits is
  'Private rolling-window request counters keyed by a hash of public invitation token and action.';
