-- Schema: sandbox (QA mirror; run this one first. The doctors file has the same body.)
-- Run AFTER 20261209000000_gutguard_daily_plans_sandbox.sql (it alters shop_plans).
-- Paying for someone else: an order can name the person it is delivered to.
--   1. shop_orders.recipient_name / recipient_mobile: null when the buyer orders for themselves.
--      first_name, last_name, email and mobile stay the payer's (the checkout code goes to them);
--      the address columns are where the parcel goes, as before.
--   2. shop_plans gets the same two columns, so a gifted Gutguard Daily plan keeps shipping its
--      refills to that person. start_order_plan copies them from the first paid order.
--   3. get_shop_order_public returns recipient_first_name, for "Delivering to" on the order page.
--      The return type changes, so the function is DROPPED and re-created in this one
--      transaction (atc1989's approval needed, AGENTS.md). Body copied from the live definition
--      read on 2026-12-10, including the 8-character order code rule of 20261128010000.
--
-- One transaction: all of it lands or none of it. Additive apart from the function swap.
-- The old app keeps working after this runs (it ignores the extra column).
--
-- ROLLBACK:
--   begin;
--   drop function sandbox.get_shop_order_public(text);
--   -- re-create it without the last output column and the last select line, same grants
--   alter table sandbox.shop_plans drop column if exists recipient_name, drop column if exists recipient_mobile;
--   alter table sandbox.shop_orders drop column if exists recipient_name, drop column if exists recipient_mobile;
--   commit;
--   -- and re-run section 4 of 20261209000000_gutguard_daily_plans_sandbox.sql for start_order_plan

begin;

-- 1. Orders and plans
alter table sandbox.shop_orders
  add column if not exists recipient_name text,
  add column if not exists recipient_mobile text;
alter table sandbox.shop_plans
  add column if not exists recipient_name text,
  add column if not exists recipient_mobile text;

-- 2. A gifted plan remembers who it is for (same function as 20261209000000, two more columns)
create or replace function sandbox.start_order_plan()
returns trigger
language plpgsql
security definer
set search_path = sandbox, doctors, public
as $$
declare
  v_product text;
  v_plan uuid;
begin
  begin
    -- A plan order holds exactly one line, the plan. A refill (renewal_due set) never starts one.
    if NEW.renewal_due is null and NEW.plan_id is null
       and jsonb_typeof(NEW.items) = 'array' and jsonb_array_length(NEW.items) = 1 then
      select p.id into v_product from sandbox.products p
      where p.id = NEW.items -> 0 ->> 'id' and p.kind = 'plan';
      if v_product is not null then
        insert into sandbox.shop_plans (
          email, product_id, price, started_on, first_order_id, referral_slug,
          first_name, last_name, mobile, address, barangay, city, province, zip,
          recipient_name, recipient_mobile
        )
        values (
          lower(trim(NEW.email)), v_product, (NEW.items -> 0 ->> 'price')::numeric::integer,
          (coalesce(NEW.paid_at, now()) at time zone 'Asia/Manila')::date, NEW.id, NEW.referral_slug,
          coalesce(NEW.first_name, ''), coalesce(NEW.last_name, ''), coalesce(NEW.mobile, ''),
          coalesce(NEW.address, ''), coalesce(NEW.barangay, ''), coalesce(NEW.city, ''),
          coalesce(NEW.province, ''), coalesce(NEW.zip, ''),
          NEW.recipient_name, NEW.recipient_mobile
        )
        -- This email already has an active plan: the order stays a one-time order.
        on conflict (email) where status = 'active' do nothing
        returning id into v_plan;
        if v_plan is not null then
          update sandbox.shop_orders set plan_id = v_plan where id = NEW.id;
        end if;
      end if;
    end if;
  exception when others then
    -- Same rule as the points trigger: a plan error never fails the payment.
    raise warning 'sandbox.start_order_plan skipped order %: % (%)', NEW.id, SQLERRM, SQLSTATE;
  end;
  return NEW;
end;
$$;
revoke all on function sandbox.start_order_plan() from public, anon, authenticated;

-- 3. Order page: who the parcel is for (first name only, like the payer's)
drop function sandbox.get_shop_order_public(text);
create function sandbox.get_shop_order_public(p_order_code text)
returns table(order_code text, status text, payment_status text, payment_attempts integer, maya_reference text, maya_fund_source text, first_name text, email_masked text, address text, barangay text, city text, province text, zip text, shipping_region text, shipping_fee numeric, subtotal numeric, total_amount numeric, items jsonb, created_at timestamp with time zone, paid_at timestamp with time zone, order_id uuid, recipient_first_name text)
language sql
stable security definer
set search_path to 'sandbox', 'doctors', 'public'
as $function$
  select
    o.order_code,
    o.status,
    o.payment_status,
    coalesce(o.payment_attempts, 0),
    o.maya_reference,
    o.maya_fund_source,
    split_part(o.customer_name, ' ', 1),
    regexp_replace(o.email, '^(.).*@', '\1***@'),
    o.address,
    o.barangay,
    o.city,
    o.province,
    o.zip,
    o.shipping_region,
    coalesce(o.shipping_fee, 0),
    o.subtotal,
    coalesce(nullif(o.total_amount, 0), o.subtotal + coalesce(o.shipping_fee, 0)),
    o.items,
    o.created_at,
    o.paid_at,
    o.id,
    nullif(split_part(trim(o.recipient_name), ' ', 1), '')
  from sandbox.shop_orders o
  where upper(trim(o.order_code)) = upper(trim(p_order_code))
    and length(split_part(upper(trim(p_order_code)), '-', 3)) >= 8
  limit 1;
$function$;
-- The order page calls this from the browser with the order code as the only proof, as before.
revoke all on function sandbox.get_shop_order_public(text) from public;
grant execute on function sandbox.get_shop_order_public(text) to anon, authenticated, service_role;

commit;

notify pgrst, 'reload schema';
