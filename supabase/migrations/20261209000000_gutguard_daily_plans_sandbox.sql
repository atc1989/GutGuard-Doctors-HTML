-- Schema: sandbox (QA mirror; run this one first. The doctors file has the same body.)
-- Gutguard Daily, release 1: a monthly plan refilled by payment link.
--   1. products.kind allows 'plan'; three plan products are seeded (admin edits prices later).
--   2. shop_plans: one row per subscriber, keyed by lowercase email. Holds the price agreed at
--      sign-up (refills charge it, whatever the product costs later), the delivery details
--      refills ship to, and the secret token of the cancel link. Service role only.
--   3. shop_orders: plan_id + renewal_due mark a refill order; the unique index allows one
--      live refill per plan and due date, so two runs of the daily job cannot duplicate it.
--      plan_consent_* record the buyer's tick at checkout.
--   4. A plan starts when its first order becomes paid (same pending -> paid change as points).
--
-- Additive and safe to run twice. Safe before the app code: nothing reads these until then.
--
-- ROLLBACK (only while no plan exists):
--   drop trigger if exists trigger_start_order_plan on sandbox.shop_orders;
--   drop function if exists sandbox.start_order_plan();
--   alter table sandbox.shop_orders drop column if exists plan_id, drop column if exists renewal_due,
--     drop column if exists renewal_reminded_at, drop column if exists plan_consent_at, drop column if exists plan_consent_version;
--   drop table if exists sandbox.shop_plans;
--   update sandbox.products set status = 'archived' where kind = 'plan';

-- 1. Products
do $kind$
declare
  c record;
begin
  -- By definition, not by name: the constraint name may differ on a database edited by hand.
  for c in
    select conname from pg_constraint
    where conrelid = 'sandbox.products'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%kind%' and pg_get_constraintdef(oid) ilike '%protocol%'
  loop
    execute format('alter table sandbox.products drop constraint %I', c.conname);
  end loop;
end
$kind$;
alter table sandbox.products
  add constraint products_kind_check check (kind in ('protocol', 'trial', 'plan'));

insert into sandbox.products (id, kind, name, phase, days, caps, price, per_cap_price, tag, image, sort_order, dosage)
values
  ('plan-keep-healthy', 'plan', 'Keep healthy', '', 30, 60, 7200, 120, '', '', 1, '2 capsules a day'),
  ('plan-feel-better', 'plan', 'Feel better', '', 30, 120, 14400, 120, '', '', 2, '4 capsules a day'),
  ('plan-full-recovery', 'plan', 'Full recovery', '', 30, 180, 21600, 120, '', '', 3, '6 capsules a day')
on conflict (id) do nothing;

-- 2. Plans
create table if not exists sandbox.shop_plans (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email <> '' and email = lower(trim(email))),
  product_id text not null references sandbox.products(id),
  price integer not null check (price > 0),
  status text not null default 'active' check (status in ('active', 'cancelled')),
  -- Start of the current cycle (Manila day). The refill now due is started_on + 30 days.
  started_on date not null,
  cancel_token text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  first_order_id uuid references sandbox.shop_orders(id),
  referral_slug text,
  first_name text not null default '',
  last_name text not null default '',
  mobile text not null default '',
  address text not null default '',
  barangay text not null default '',
  city text not null default '',
  province text not null default '',
  zip text not null default '',
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists shop_plans_one_active_per_email
  on sandbox.shop_plans (email) where status = 'active';
alter table sandbox.shop_plans enable row level security;
revoke all on table sandbox.shop_plans from public, anon, authenticated;
grant all on table sandbox.shop_plans to service_role;

-- 3. Refill orders and consent
alter table sandbox.shop_orders
  add column if not exists plan_id uuid references sandbox.shop_plans(id),
  add column if not exists renewal_due date,
  add column if not exists renewal_reminded_at timestamptz,
  add column if not exists plan_consent_at timestamptz,
  add column if not exists plan_consent_version text;
create unique index if not exists shop_orders_one_refill_per_due
  on sandbox.shop_orders (plan_id, renewal_due)
  where renewal_due is not null and status <> 'cancelled';

-- 4. First paid plan order starts the plan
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
          first_name, last_name, mobile, address, barangay, city, province, zip
        )
        values (
          lower(trim(NEW.email)), v_product, (NEW.items -> 0 ->> 'price')::numeric::integer,
          (coalesce(NEW.paid_at, now()) at time zone 'Asia/Manila')::date, NEW.id, NEW.referral_slug,
          coalesce(NEW.first_name, ''), coalesce(NEW.last_name, ''), coalesce(NEW.mobile, ''),
          coalesce(NEW.address, ''), coalesce(NEW.barangay, ''), coalesce(NEW.city, ''),
          coalesce(NEW.province, ''), coalesce(NEW.zip, '')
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

drop trigger if exists trigger_start_order_plan on sandbox.shop_orders;
create trigger trigger_start_order_plan
  after update of payment_status on sandbox.shop_orders
  for each row when (NEW.payment_status = 'paid' and OLD.payment_status <> 'paid')
  execute function sandbox.start_order_plan();

notify pgrst, 'reload schema';
