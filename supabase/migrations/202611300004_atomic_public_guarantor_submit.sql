-- Atomic guarantor submission and consent confirmation.
-- Executed only by the public-intake Edge Function service role.

create or replace function public.submit_public_guarantor(
  p_token text,
  p_form jsonb default '{}'::jsonb,
  p_consent_only boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_application_id uuid;
  v_guarantor_id uuid;
begin
  if p_token is null or length(p_token) > 64 then
    raise exception 'Invalid guarantor invitation link';
  end if;

  -- Lock the invitation row and select only the token type requested.
  if coalesce(p_consent_only, false) then
    select a.id, a.guarantor_id
      into v_application_id, v_guarantor_id
    from public.applications a
    where a.guarantor_consent_token::text = p_token
      and a.status = 'pending_guarantor'
    for update;
  else
    select a.id, a.guarantor_id
      into v_application_id, v_guarantor_id
    from public.applications a
    where a.guarantor_token::text = p_token
      and a.status = 'pending_guarantor'
    for update;
  end if;

  if v_application_id is null or v_guarantor_id is null then
    raise exception 'Invalid or already-used guarantor link';
  end if;

  if coalesce(p_consent_only, false) then
    update public.applications
    set status = 'pending_review',
        guarantor_consent_token = null
    where id = v_application_id
      and status = 'pending_guarantor';
  else
    if jsonb_typeof(p_form) <> 'object' then
      raise exception 'Guarantor details are required';
    end if;
    if nullif(btrim(p_form->>'bvn'), '') is null
       and nullif(btrim(p_form->>'nin'), '') is null then
      raise exception 'Please provide at least your BVN or NIN';
    end if;

    update public.guarantors
    set address = nullif(btrim(p_form->>'address'), ''),
        occupation = nullif(btrim(p_form->>'occupation'), ''),
        bvn = nullif(btrim(p_form->>'bvn'), ''),
        nin = nullif(btrim(p_form->>'nin'), ''),
        relationship = nullif(btrim(p_form->>'relationship'), ''),
        submitted_at = now()
    where id = v_guarantor_id;

    if not found then
      raise exception 'Guarantor record could not be found';
    end if;

    update public.applications
    set status = 'pending_review',
        guarantor_token = null
    where id = v_application_id
      and status = 'pending_guarantor';
  end if;

  if not found then
    raise exception 'Application is no longer awaiting guarantor action';
  end if;

  return jsonb_build_object('submitted', true, 'status', 'pending_review');
end;
$$;

revoke all on function public.submit_public_guarantor(text,jsonb,boolean)
  from public, anon, authenticated;
grant execute on function public.submit_public_guarantor(text,jsonb,boolean)
  to service_role;

comment on function public.submit_public_guarantor(text,jsonb,boolean) is
  'Atomic guarantor details submission or consent confirmation. Service-role only.';
