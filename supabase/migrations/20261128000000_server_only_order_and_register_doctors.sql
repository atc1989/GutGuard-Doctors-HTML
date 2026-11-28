-- Schema: doctors (PRODUCTION; only atc1989 runs this, after the sandbox file is tested).
-- Security review L1 + R4: orders and registrations are created by server routes only.
--
-- WHEN: run AFTER the app code that calls /api/shop/orders and the registration route is
-- deployed for this schema's site. Run earlier and checkout / sign-up stop working, because
-- the old browser code calls these functions with the public key.
--
-- Every overload is covered by name, so a signature that drifted on the live database is
-- still locked. Safe to run twice.
--
-- ROLLBACK (re-opens the hole):
--   grant execute on function doctors.create_shop_order(text,text,text,text,text,text,text,text,text,text,text,text,text,numeric,integer,numeric,jsonb,numeric,text,text) to anon, authenticated;
--   grant execute on function doctors.register_doctor(text,text,text,text,text,text,text,text) to anon, authenticated;  -- where it exists
do $$
declare
  f regprocedure;
  n integer := 0;
begin
  for f in
    select p.oid::regprocedure from pg_proc p
    where p.pronamespace = 'doctors'::regnamespace and p.proname in ('create_shop_order', 'register_doctor')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
    n := n + (f::text like '%create_shop_order%')::int;
  end loop;
  if n = 0 then
    raise exception 'doctors.create_shop_order not found - nothing was locked. Check the schema.';
  end if;
end $$;
