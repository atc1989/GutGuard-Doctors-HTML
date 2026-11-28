-- Partner sign-in binding, part 2 of 3: point the sandbox partner functions at the helper.
-- Security review R1 (2026-11-28).
--
-- SCHEMA: sandbox (the QA mirror). Run this BEFORE the doctors file and test on sandbox.gutguard.ph.
-- NEEDS: 20261128015900_partner_auth_binding_shared.sql (run it first).
-- Safe to re-run: a function that is already patched is left alone.
--
-- Every partner function worked out who is calling with
--     nullif(lower(trim(coalesce(auth.jwt() ->> 'email', ''))), '')
-- This swaps that expression for doctors.partner_session_email() in the DEPLOYED definition of
-- each function, instead of pasting bodies from the repo: production has drifted from the repo
-- before, and a pasted body would silently undo whatever was changed there.
-- The helper writes (it binds the account on first sign-in), so patched functions that were
-- STABLE become VOLATILE; PostgREST runs STABLE functions in a read-only transaction.
--
-- It stops with an error, changing nothing, if a partner function is missing the expression or
-- still reads the token email afterwards. Send that error to the developer; do not work around it.
--
-- LATER MIGRATIONS that re-create one of these functions must call doctors.partner_session_email()
-- too. Copying an older body from this folder brings the hole back.
--
-- ROLLBACK: run this block with the two replace() arguments swapped (the expression above is the
-- new text, doctors.partner_session_email() the old), then set partner_dashboard, partner_wallet,
-- get_main_store_dashboard and get_main_store_reports back to STABLE.

do $patch$
declare
  c_schema constant text := 'sandbox';
  c_old constant text := $o$nullif(lower(trim(coalesce(auth.jwt() ->> 'email', ''))), '')$o$;
  c_new constant text := 'doctors.partner_session_email()';
  c_expected constant text[] := array['partner_dashboard', 'partner_wallet', 'request_partner_withdrawal',
                                      'convert_partner_points', 'get_main_store_dashboard', 'get_main_store_reports'];
  v_fn record;
  v_name text;
  v_left text;
begin
  if to_regprocedure('doctors.partner_session_email()') is null then
    raise exception 'Run 20261128015900_partner_auth_binding_shared.sql first.';
  end if;

  for v_fn in
    select p.oid, p.oid::regprocedure::text as sig, p.prosecdef, p.provolatile
    from pg_proc p
    where p.pronamespace = c_schema::regnamespace and p.prokind = 'f' and position(c_old in p.prosrc) > 0
      and p.proname <> 'partner_session_email'  -- the helper itself reads the token; never point it at itself
  loop
    if not v_fn.prosecdef then
      raise exception '% is not SECURITY DEFINER, so it could not call the helper. Nothing was changed.', v_fn.sig;
    end if;
    execute replace(pg_get_functiondef(v_fn.oid), c_old, c_new);
    if v_fn.provolatile <> 'v' then
      execute format('alter function %s volatile', v_fn.sig);
    end if;
    raise notice 'patched %', v_fn.sig;
  end loop;

  foreach v_name in array c_expected loop
    if not exists (select 1 from pg_proc p
                   where p.pronamespace = c_schema::regnamespace and p.proname = v_name
                     and position(c_new in p.prosrc) > 0 and p.provolatile = 'v') then
      raise exception '%.% was not patched (missing, or it reads the caller another way). Nothing was changed.',
        c_schema, v_name;
    end if;
  end loop;

  -- Catches a drifted body that reads the token email with different spacing.
  select string_agg(p.oid::regprocedure::text, ', ') into v_left
  from pg_proc p
  where p.pronamespace = c_schema::regnamespace and p.proname <> 'partner_session_email'
    and p.prosrc ~* 'auth\.jwt\(\)\s*->>?\s*''email''|auth\.email\(\)';
  if v_left is not null then
    raise exception 'Still reading the token email directly: %. Nothing was changed.', v_left;
  end if;
end
$patch$;

-- PostgREST caches each function's volatility; without this it keeps the read-only transaction.
notify pgrst, 'reload schema';
