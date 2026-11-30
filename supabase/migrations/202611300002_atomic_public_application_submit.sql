-- Atomic public borrower application submission.
-- Called only by the public-intake Edge Function using the service-role key.
-- All applicant, guarantor and application writes commit together or roll back together.

create or replace function public.submit_public_application(
  p_token text,
  p_form jsonb,
  p_keep_guarantor boolean default false,
  p_previous_guarantor_id uuid default null,
  p_guarantor jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_application_id uuid;
  v_applicant_id uuid;
  v_existing_ids uuid[];
  v_guarantor_id uuid;
  v_guarantor_token uuid;
  v_consent_token uuid;
  v_is_returning boolean := false;
  v_full_name text := nullif(btrim(p_form->>'full_name'), '');
  v_phone text := nullif(btrim(p_form->>'phone'), '');
  v_email text := lower(nullif(btrim(p_form->>'email'), ''));
  v_bvn text := nullif(btrim(p_form->>'bvn'), '');
  v_nin text := nullif(btrim(p_form->>'nin'), '');
begin
  if p_token is null or length(p_token) > 64 then
    raise exception 'Invalid application link';
  end if;
  if jsonb_typeof(p_form) <> 'object' then
    raise exception 'Application details are required';
  end if;
  if v_full_name is null or v_phone is null then
    raise exception 'Name and phone number are required';
  end if;
  if v_bvn is null and v_nin is null then
    raise exception 'Please provide at least your BVN or NIN';
  end if;

  -- Lock the invitation so simultaneous submissions cannot both proceed.
  select a.id into v_application_id
  from public.applications a
  where a.loanee_token::text = p_token
    and a.status = 'pending_loanee'
  for update;

  if v_application_id is null then
    raise exception 'Invalid or already-submitted application link';
  end if;

  -- Match all supplied identifiers. More than one matching applicant is ambiguous.
  select array_agg(distinct a.id)
    into v_existing_ids
  from public.applicants a
  where
    (v_phone is not null and a.phone = v_phone)
    or (v_bvn is not null and a.bvn = v_bvn)
    or (v_nin is not null and a.nin = v_nin)
    or (v_email is not null and lower(coalesce(a.email,'')) = v_email);

  if coalesce(cardinality(v_existing_ids), 0) > 1 then
    raise exception 'These details match multiple records. Please contact REGNUM.';
  end if;

  if coalesce(cardinality(v_existing_ids), 0) = 1 then
    v_applicant_id := v_existing_ids[1];
    v_is_returning := true;

    if exists (
      select 1 from public.applicants a
      where a.id = v_applicant_id and (
        (v_phone is not null and nullif(a.phone,'') is not null and a.phone <> v_phone)
        or (v_bvn is not null and nullif(a.bvn,'') is not null and a.bvn <> v_bvn)
        or (v_nin is not null and nullif(a.nin,'') is not null and a.nin <> v_nin)
        or (v_email is not null and nullif(a.email,'') is not null and lower(a.email) <> v_email)
      )
    ) then
      raise exception 'The details entered do not agree with the existing record.';
    end if;

    update public.applicants a
    set full_name = v_full_name,
        phone = v_phone,
        email = coalesce(v_email, a.email),
        address = coalesce(nullif(btrim(p_form->>'address'), ''), a.address),
        occupation = coalesce(nullif(btrim(p_form->>'occupation'), ''), a.occupation),
        bvn = coalesce(v_bvn, a.bvn),
        nin = coalesce(v_nin, a.nin),
        bank_name = coalesce(nullif(btrim(p_form->>'bank_name'), ''), a.bank_name),
        account_number = coalesce(nullif(btrim(p_form->>'account_number'), ''), a.account_number),
        account_name = coalesce(nullif(btrim(p_form->>'account_name'), ''), a.account_name)
    where a.id = v_applicant_id;
  else
    insert into public.applicants (
      full_name, phone, email, address, occupation, bvn, nin,
      bank_name, account_number, account_name
    ) values (
      v_full_name, v_phone, v_email,
      nullif(btrim(p_form->>'address'), ''),
      nullif(btrim(p_form->>'occupation'), ''),
      v_bvn, v_nin,
      nullif(btrim(p_form->>'bank_name'), ''),
      nullif(btrim(p_form->>'account_number'), ''),
      nullif(btrim(p_form->>'account_name'), '')
    )
    returning id into v_applicant_id;
  end if;

  if coalesce(p_keep_guarantor, false) then
    if p_previous_guarantor_id is null then
      raise exception 'Please verify the previous guarantor again.';
    end if;

    select g.id into v_guarantor_id
    from public.guarantors g
    where g.id = p_previous_guarantor_id
      and g.applicant_id = v_applicant_id;

    if v_guarantor_id is null then
      raise exception 'The previous guarantor could not be verified.';
    end if;
    v_consent_token := gen_random_uuid();
  else
    if nullif(btrim(p_guarantor->>'full_name'), '') is null
       or nullif(btrim(p_guarantor->>'phone'), '') is null then
      raise exception 'Guarantor name and phone are required.';
    end if;

    insert into public.guarantors (
      applicant_id, full_name, phone, email, relationship, submitted_at
    ) values (
      v_applicant_id,
      btrim(p_guarantor->>'full_name'),
      btrim(p_guarantor->>'phone'),
      lower(nullif(btrim(p_guarantor->>'email'), '')),
      '',
      null
    )
    returning id into v_guarantor_id;
    v_guarantor_token := gen_random_uuid();
  end if;

  update public.applications
  set applicant_id = v_applicant_id,
      guarantor_id = v_guarantor_id,
      status = 'pending_guarantor',
      guarantor_token = v_guarantor_token,
      guarantor_consent_token = v_consent_token,
      keep_guarantor = coalesce(p_keep_guarantor, false),
      is_returning_loanee = v_is_returning
  where id = v_application_id
    and status = 'pending_loanee';

  if not found then
    raise exception 'Application is no longer available for submission';
  end if;

  return jsonb_build_object(
    'submitted', true,
    'is_returning', v_is_returning
  );
end;
$$;

revoke all on function public.submit_public_application(text,jsonb,boolean,uuid,jsonb)
  from public, anon, authenticated;
grant execute on function public.submit_public_application(text,jsonb,boolean,uuid,jsonb)
  to service_role;

comment on function public.submit_public_application(text,jsonb,boolean,uuid,jsonb) is
  'Atomic borrower intake transaction. Execute only through the public-intake Edge Function service role.';
