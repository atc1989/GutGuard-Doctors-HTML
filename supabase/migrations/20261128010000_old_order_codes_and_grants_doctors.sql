-- Schema: doctors (PRODUCTION; only atc1989 runs this, after the sandbox file is tested).
-- Security review L2, R2, R3. Does not depend on the app deploy: run before or after it.
-- One transaction, safe to run twice.
--
-- L2  get_shop_order_public answers only for codes whose last part has 8+ characters. Old
--     4-character codes (65,536 guesses per day of orders) stop resolving; those buyers use
--     support. Count them first:
--       select count(*) from doctors.shop_orders where length(split_part(order_code, '-', 3)) < 8;
--     The live function is patched in place rather than replaced, because the deployed body
--     can differ from the repo. If the expected line is missing the migration stops with an error.
-- R2  anon / authenticated lose every table grant except SELECT on the catalog tables that
--     have an RLS policy. Everything else already goes through security definer functions.
-- R3  functions and tables created later are not open by default: every new function needs
--     its own "grant execute ... to anon / authenticated". service_role keeps a default grant
--     so server routes keep working. Default privileges belong to the role that runs this
--     (postgres in the SQL editor); objects created by another role are not covered.
--
-- ROLLBACK:
--   L2: select pg_get_functiondef('doctors.get_shop_order_public(text)'::regprocedure), delete the
--       "and length(split_part(...)) >= 8" line, run the result.
--   R2: grant all on all tables in schema doctors to anon, authenticated;
--   R3: alter default privileges grant execute on functions to public;
--       alter default privileges in schema doctors grant all on tables to anon, authenticated;
begin;

-- L2
do $$
declare
  v_def text := pg_get_functiondef('doctors.get_shop_order_public(text)'::regprocedure);
  v_match constant text := '(upper\(trim\(o\.order_code\)\)\s*=\s*upper\(trim\(p_order_code\)\))';
begin
  if v_def ~* 'split_part\(upper\(trim\(p_order_code\)\), ''-'', 3\)' then
    raise notice 'doctors.get_shop_order_public already patched';
  elsif v_def !~* v_match then
    raise exception 'doctors.get_shop_order_public: expected order_code comparison not found - not patched. Read the live body and patch by hand.';
  else
    execute regexp_replace(v_def, v_match,
      E'\\1\n    and length(split_part(upper(trim(p_order_code)), ''-'', 3)) >= 8', 'i');
  end if;
end $$;

-- R2
revoke all on all tables in schema doctors from anon, authenticated;
do $$
declare
  t text;
begin
  foreach t in array array['products', 'promos', 'prizes'] loop
    if to_regclass(format('doctors.%I', t)) is not null then
      execute format('grant select on doctors.%I to anon, authenticated', t);
    end if;
  end loop;
end $$;
alter default privileges in schema doctors revoke all on tables from anon, authenticated;

-- R3
alter default privileges revoke execute on functions from public;
alter default privileges in schema doctors revoke execute on functions from anon, authenticated;
alter default privileges in schema doctors grant execute on functions to service_role;

commit;
