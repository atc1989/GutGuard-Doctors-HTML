-- Checks for the partner_auth_binding migrations. Run with: bash supabase/partner-binding.test.sh
-- Do NOT run against Supabase: it inserts fake users and partners.

\set ON_ERROR_STOP on

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a1', 'a@x.ph'),      -- partner A's real sign-in
  ('00000000-0000-0000-0000-0000000000a2', 'a@x.ph'),      -- someone else holding A's email
  ('00000000-0000-0000-0000-0000000000b1', 'b@x.ph'),
  ('00000000-0000-0000-0000-0000000000c1', 'new@x.ph'),
  ('00000000-0000-0000-0000-0000000000d1', 'nobody@x.ph');

insert into doctors.doctor_registrations (id, full_name, email, mobile, specialty, practice_location, routing_slug, store_type) values
  ('00000000-0000-0000-0000-00000000000a', 'Dr A', 'a@x.ph', '09170000001', '', '', 'dr-a', 'main'),
  ('00000000-0000-0000-0000-00000000000b', 'Dr B', 'b@x.ph', '09170000002', '', '', 'dr-b', 'main');

-- A session: who (auth user id tail), which email, how they signed in, plus any extra claims.
create function pg_temp.act(p_sub text, p_email text, p_method text, p_extra jsonb default '{}') returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', (jsonb_build_object(
    'sub', '00000000-0000-0000-0000-0000000000' || p_sub, 'role', 'authenticated', 'email', p_email, 'aal', 'aal1')
    || case when p_method is null then '{}'::jsonb
            else jsonb_build_object('amr', jsonb_build_array(jsonb_build_object('method', p_method, 'timestamp', 1))) end
    || p_extra)::text, false);
end $$;

-- Runs p_stmt as the `authenticated` role. p_expect is 'ok', or a pattern the error must match.
create function pg_temp.expect(p_label text, p_stmt text, p_expect text) returns void language plpgsql as $$
declare v_result text := 'ok';
begin
  begin
    set local role authenticated;
    execute p_stmt;
    reset role;
  exception when others then
    reset role;
    v_result := sqlerrm;
  end;
  if (p_expect = 'ok' and v_result = 'ok') or (p_expect <> 'ok' and v_result ~* p_expect) then
    raise notice 'PASS | % | %', p_label, left(v_result, 80);
  else
    raise notice 'FAIL | % | wanted "%", got "%"', p_label, p_expect, left(v_result, 120);
  end if;
end $$;

create function pg_temp.bound(p_label text, p_reg text, p_user text) returns void language plpgsql as $$
declare v_actual uuid;
begin
  select auth_user_id into v_actual from doctors.doctor_registrations where id = ('00000000-0000-0000-0000-0000000000' || p_reg)::uuid;
  if v_actual is not distinct from ('00000000-0000-0000-0000-0000000000' || p_user)::uuid then
    raise notice 'PASS | % | auth_user_id = %', p_label, coalesce(v_actual::text, 'null');
  else
    raise notice 'FAIL | % | auth_user_id = %', p_label, coalesce(v_actual::text, 'null');
  end if;
end $$;

-- 1. Emailed code binds on the first call and works, in both schemas and every partner function.
select pg_temp.act('a1', 'A@x.ph', 'otp');
select pg_temp.expect('A, emailed code: doctors.partner_wallet', 'select doctors.partner_wallet()', 'ok');
select pg_temp.bound('A is bound to the first proven sign-in', '0a', 'a1');
select pg_temp.expect('A: sandbox.partner_wallet', 'select sandbox.partner_wallet()', 'ok');
select pg_temp.expect('A: doctors.partner_dashboard', 'select doctors.partner_dashboard()', 'ok');
select pg_temp.expect('A: sandbox.partner_dashboard', 'select sandbox.partner_dashboard()', 'ok');
select pg_temp.expect('A: doctors.get_main_store_dashboard', 'select doctors.get_main_store_dashboard()', 'ok');
select pg_temp.expect('A: sandbox.get_main_store_dashboard', 'select sandbox.get_main_store_dashboard()', 'ok');
select pg_temp.expect('A: doctors.get_main_store_reports', 'select doctors.get_main_store_reports()', 'ok');
select pg_temp.expect('A: sandbox.get_main_store_reports', 'select sandbox.get_main_store_reports()', 'ok');
-- Past the caller check: these stop on the business rule, not on sign-in.
select pg_temp.expect('A: doctors.request_partner_withdrawal reaches the balance check',
  $s$select doctors.request_partner_withdrawal(500, 'gcash', 'A', '0917')$s$, 'available balance');
select pg_temp.expect('A: sandbox.convert_partner_points reaches the points check',
  'select sandbox.convert_partner_points(300)', 'not have enough');

-- 2. Same email, different user id: refused everywhere (the review's done-check).
select pg_temp.act('a2', 'a@x.ph', 'otp');
select pg_temp.expect('other user, A''s email: doctors.partner_wallet', 'select doctors.partner_wallet()', 'different sign-in');
select pg_temp.expect('other user, A''s email: sandbox.partner_wallet', 'select sandbox.partner_wallet()', 'different sign-in');
select pg_temp.expect('other user, A''s email: doctors.partner_dashboard', 'select doctors.partner_dashboard()', 'different sign-in');
select pg_temp.expect('other user, A''s email: sandbox.get_main_store_reports', 'select sandbox.get_main_store_reports()', 'different sign-in');
select pg_temp.expect('other user, A''s email: doctors.request_partner_withdrawal',
  $s$select doctors.request_partner_withdrawal(500, 'gcash', 'A', '0917')$s$, 'different sign-in');
select pg_temp.expect('other user, A''s email: doctors.convert_partner_points', 'select doctors.convert_partner_points(300)', 'different sign-in');
select pg_temp.bound('A is still bound to the first user', '0a', 'a1');

-- 3. A session that never went through the inbox is refused and binds nothing.
select pg_temp.act('b1', 'b@x.ph', 'password');
select pg_temp.expect('password sign-up with B''s email: doctors.partner_wallet', 'select doctors.partner_wallet()', 'code we email');
select pg_temp.expect('password sign-up with B''s email: sandbox.partner_wallet', 'select sandbox.partner_wallet()', 'code we email');
select pg_temp.act('b1', 'b@x.ph', 'password', '{"user_metadata":{"email_verified":true},"email_verified":true}');
select pg_temp.expect('self-claimed email_verified, no emailed code', 'select doctors.partner_wallet()', 'code we email');
select pg_temp.act('b1', 'b@x.ph', null);
select pg_temp.expect('token with no amr at all', 'select doctors.partner_wallet()', 'code we email');
select pg_temp.act('b1', 'b@x.ph', 'otp', '{"amr":"otp"}');
select pg_temp.expect('amr that is not a list', 'select doctors.partner_wallet()', 'code we email');
select pg_temp.bound('B is still unbound', '0b', null);

-- 4. Admin impersonation signs in by magic link.
select pg_temp.act('b1', 'b@x.ph', 'magiclink');
select pg_temp.expect('magic link (admin impersonation) opens B', 'select sandbox.partner_wallet()', 'ok');
select pg_temp.bound('B is bound', '0b', 'b1');

-- 5. Admin corrects A's email: the new address can bind, the old one is no longer a partner.
reset role;
update doctors.doctor_registrations set email = 'new@x.ph' where id = '00000000-0000-0000-0000-00000000000a';
select pg_temp.bound('email change clears the binding', '0a', null);
select pg_temp.act('a1', 'a@x.ph', 'otp');
select pg_temp.expect('old address after the change', 'select doctors.partner_wallet()', 'not registered as a GutGuard partner');
select pg_temp.act('c1', 'new@x.ph', 'otp');
select pg_temp.expect('new address after the change', 'select doctors.partner_wallet()', 'ok');
select pg_temp.bound('A is bound to the new address''s user', '0a', 'c1');
-- An update that leaves the email alone keeps the binding.
update doctors.doctor_registrations set full_name = 'Dr A2', email = 'new@x.ph' where id = '00000000-0000-0000-0000-00000000000a';
select pg_temp.bound('same-email update keeps the binding', '0a', 'c1');

-- 6. Existing errors still fire.
select pg_temp.act('d1', 'nobody@x.ph', 'otp');
select pg_temp.expect('unregistered email', 'select doctors.partner_wallet()', 'not registered as a GutGuard partner');
select pg_temp.expect('unregistered email, sandbox', 'select sandbox.partner_dashboard()', 'not registered as a GutGuard partner');
select set_config('request.jwt.claims', '{"role":"authenticated"}', false);
select pg_temp.expect('no user in the token', 'select doctors.partner_wallet()', 'Sign in to view your wallet');

-- 7. The helper is not callable from the browser.
select pg_temp.act('c1', 'new@x.ph', 'otp');
select pg_temp.expect('authenticated cannot call the helper directly', 'select doctors.partner_session_email()', 'permission denied');
