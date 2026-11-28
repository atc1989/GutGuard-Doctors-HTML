-- Checks for 20261128000000_server_only_order_and_register_* and
-- 20261128010000_old_order_codes_and_grants_*. Run with: bash supabase/security-grants.test.sh
-- Do NOT run against Supabase: it inserts fake orders and creates throwaway functions.

-- ─── Seed (before the migrations) ─────────────────────────────────────────────
-- One order per schema with a new 8-character code and one with an old 4-character code.
insert into doctors.doctor_registrations (full_name, email, mobile, specialty, practice_location, routing_slug, store_type)
values ('GutGuard Main', 'main@x.ph', '09170000000', '', '', 'gutguard-main', 'main');

do $$
declare
  s text;
begin
  foreach s in array array['doctors', 'sandbox'] loop
    execute format($f$
      select * from %1$I.create_shop_order('Ana','Cruz','ana@x.ph','09170000001','1 St','City','Prov','Brgy','1000',
        '0000000000','0000000000','0000000000','Luzon',100,500,2290,'[{"id":"trial","qty":1,"price":2190,"caps":60}]'::jsonb,2190,'cash',null);
      select * from %1$I.create_shop_order('Ben','Cruz','ben@x.ph','09170000002','1 St','City','Prov','Brgy','1000',
        '0000000000','0000000000','0000000000','Luzon',100,500,2290,'[{"id":"trial","qty":1,"price":2190,"caps":60}]'::jsonb,2190,'cash',null);
      update %1$I.shop_orders set order_code = 'GG-20260101-AB12' where email = 'ana@x.ph';
      update %1$I.shop_orders set order_code = 'GG-20261128-ABCD1234' where email = 'ben@x.ph';
    $f$, s);
  end loop;
end $$;

-- ─── CHECKS ───────────────────────────────────────────────────────────────────
-- Functions created after the migrations: closed to anon by default, open to service_role.
create function doctors.zz_created_later() returns int language sql as 'select 1';
create function sandbox.zz_created_later() returns int language sql as 'select 1';

do $$
declare
  s text;
  r text;
  n bigint;
  v_order constant text := $a$('Cy','Cruz','cy@x.ph','09170000003','1 St','City','Prov','Brgy','1000',
    '0000000000','0000000000','0000000000','Luzon',100,500,2290,'[{"id":"trial","qty":1,"price":2190,"caps":60}]'::jsonb,2190,'cash',null)$a$;
  v_register constant text := $a$select doctors.register_doctor('Dr New','new@x.ph','09170000009','GP','Davao')$a$;
begin
  -- Runs `stmt` as `role`; reports whether it was refused for lack of privilege.
  create function pg_temp.try_as(p_role text, p_stmt text, out refused boolean, out rows bigint) language plpgsql as $f$
  begin
    perform set_config('role', p_role, true);
    begin
      execute p_stmt;
      get diagnostics rows = row_count;
      refused := false;
    exception when insufficient_privilege then
      refused := true;
    end;
    perform set_config('role', 'postgres', true);
  end $f$;
  create function pg_temp.report(p_ok boolean, p_label text) returns void language plpgsql as $f$
  begin
    raise notice '% | %', case when p_ok then 'PASS' else 'FAIL' end, p_label;
  end $f$;

  foreach s in array array['doctors', 'sandbox'] loop
    foreach r in array array['anon', 'authenticated'] loop
      perform pg_temp.report((select refused from pg_temp.try_as(r, format('select * from %I.create_shop_order%s', s, v_order))),
        format('%s cannot call %s.create_shop_order', r, s));
      perform pg_temp.report((select refused from pg_temp.try_as(r, format('select * from %I.shop_orders', s))),
        format('%s cannot read %s.shop_orders', r, s));
      perform pg_temp.report((select not refused from pg_temp.try_as(r, format('select * from %I.products', s))),
        format('%s can read %s.products', r, s));
      perform pg_temp.report((select not refused from pg_temp.try_as(r, format('select * from %I.promos', s))),
        format('%s can read %s.promos', r, s));
      perform pg_temp.report((select refused from pg_temp.try_as(r, format('select %I.zz_created_later()', s))),
        format('%s cannot call a %s function created later', r, s));
    end loop;

    select rows into n from pg_temp.try_as('service_role', format('select * from %I.create_shop_order%s', s, v_order));
    perform pg_temp.report(n = 1, format('service_role still creates an order in %s', s));
    perform pg_temp.report((select not refused from pg_temp.try_as('service_role', format('select %I.zz_created_later()', s))),
      format('service_role can call a %s function created later', s));

    select rows into n from pg_temp.try_as('anon', format($q$select * from %I.get_shop_order_public('gg-20260101-ab12')$q$, s));
    perform pg_temp.report(n = 0, format('old 4-character code returns no row in %s', s));
    select rows into n from pg_temp.try_as('anon', format($q$select * from %I.get_shop_order_public(' gg-20261128-abcd1234 ')$q$, s));
    perform pg_temp.report(n = 1, format('8-character code still returns its order in %s', s));
  end loop;

  foreach r in array array['anon', 'authenticated'] loop
    perform pg_temp.report((select refused from pg_temp.try_as(r, v_register)), format('%s cannot call doctors.register_doctor', r));
    perform pg_temp.report((select refused from pg_temp.try_as(r, 'select * from doctors.doctor_registrations')),
      format('%s cannot read doctors.doctor_registrations', r));
    perform pg_temp.report((select refused from pg_temp.try_as(r, 'update doctors.shop_orders set status = status')),
      format('%s cannot update doctors.shop_orders', r));
  end loop;
  select rows into n from pg_temp.try_as('service_role', v_register);
  perform pg_temp.report(n = 1, 'service_role still registers a partner');
end $$;
