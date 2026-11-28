-- Partner sign-in binding, part 1 of 3: the shared pieces. Security review R1 (2026-11-28).
--
-- SCHEMA: doctors (additive only). Partners live only in doctors.doctor_registrations, and the
-- sandbox.* partner functions read that table too, so the column and the helper cannot live in
-- sandbox. This file changes no existing behaviour: nothing calls the helper until part 2 or 3.
--
-- ORDER:
--   1. this file
--   2. 20261128020000_partner_auth_binding_sandbox.sql   (test on sandbox.gutguard.ph)
--   3. 20261128020000_partner_auth_binding_doctors.sql   (production; atc1989 only)
-- Safe to re-run.
--
-- WHAT IT DOES
--   Before: a partner was whoever held a token carrying the partner's email.
--   After:  doctors.partner_session_email() decides which email a session may act as:
--     - the session must have signed in with an emailed code or magic link (JWT `amr` has `otp`
--       or `magiclink`). A password sign-up never received an email, so it proves nothing.
--       user_metadata.email_verified is not used: the user can edit it.
--     - the first such session binds the registration to its auth user (auth_user_id). From then
--       on only that user opens the account, whatever email another token carries.
--     - an admin changing a partner's email clears the binding, so the new address can bind.
--
-- NOT DONE: the review also asked for MFA (aal2) on request_partner_withdrawal. There is no MFA
-- enrolment screen, so it would block every withdrawal. Left out until that screen exists.
--
-- ROLLBACK (after rolling back parts 2 and 3):
--   drop trigger if exists doctor_registrations_unbind_on_email_change on doctors.doctor_registrations;
--   drop function if exists doctors.unbind_partner_on_email_change();
--   drop function if exists doctors.partner_session_email();
--   alter table doctors.doctor_registrations drop column if exists auth_user_id;

alter table doctors.doctor_registrations add column if not exists auth_user_id uuid;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conrelid = 'doctors.doctor_registrations'::regclass
                   and conname = 'doctor_registrations_auth_user_id_key') then
    alter table doctors.doctor_registrations
      add constraint doctor_registrations_auth_user_id_key unique (auth_user_id);
  end if;
  if not exists (select 1 from pg_constraint
                 where conrelid = 'doctors.doctor_registrations'::regclass
                   and conname = 'doctor_registrations_auth_user_id_fkey') then
    alter table doctors.doctor_registrations
      add constraint doctor_registrations_auth_user_id_fkey
      foreign key (auth_user_id) references auth.users (id) on delete set null;
  end if;
end $$;

-- The email a signed-in session may act as, or NULL when nobody is signed in. The partner
-- functions keep their own `where email = v_email` lookup; this only decides what v_email is.
create or replace function doctors.partner_session_email()
returns text
language plpgsql
security definer
set search_path = doctors, public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text := nullif(lower(trim(coalesce(auth.jwt() ->> 'email', ''))), '');
  v_amr jsonb := auth.jwt() -> 'amr';
  v_bound text;
begin
  if v_uid is null or v_email is null then
    return null;
  end if;

  -- Proof that this session came through the inbox. GoTrue writes `amr`; the user cannot.
  if not exists (
    select 1
    from jsonb_array_elements(case when jsonb_typeof(v_amr) = 'array' then v_amr else '[]'::jsonb end) m
    where m ->> 'method' in ('otp', 'magiclink')
  ) then
    raise exception 'Sign in with the code we email you to open your partner account.' using errcode = '42501';
  end if;

  select d.email into v_bound from doctors.doctor_registrations d where d.auth_user_id = v_uid;
  if found then
    return v_bound;
  end if;

  -- First proven sign-in for this email: bind it. Emails are unique when not blank.
  update doctors.doctor_registrations d
  set auth_user_id = v_uid
  where d.email = v_email and d.auth_user_id is null;
  if found then
    return v_email;
  end if;

  if exists (select 1 from doctors.doctor_registrations d
             where d.email = v_email and d.auth_user_id is distinct from v_uid) then
    raise exception 'This partner account is linked to a different sign-in. Contact GutGuard support.'
      using errcode = '42501';
  end if;

  -- Not a partner (or bound to this user a moment ago by a parallel call): the caller decides.
  return v_email;
end;
$$;

-- Only the security-definer partner functions call it; nobody calls it directly.
revoke all on function doctors.partner_session_email() from public, anon, authenticated;

create or replace function doctors.unbind_partner_on_email_change()
returns trigger
language plpgsql
as $$
begin
  new.auth_user_id := null;
  return new;
end;
$$;

drop trigger if exists doctor_registrations_unbind_on_email_change on doctors.doctor_registrations;
create trigger doctor_registrations_unbind_on_email_change
  before update of email on doctors.doctor_registrations
  for each row
  when (new.email is distinct from old.email)
  execute function doctors.unbind_partner_on_email_change();
