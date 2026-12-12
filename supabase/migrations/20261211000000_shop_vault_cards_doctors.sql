-- Schema: doctors (PRODUCTION. Only atc1989 runs this, after the sandbox file is proven.)
-- Gutguard Daily refills charged to a saved card (Maya Vault).
--
--   shop_vault_cards    Maya's ids for a buyer's saved card. Never a card number or CVC: the
--                       browser sends the card straight to Maya and we keep only Maya's tokens,
--                       the card brand and its last 4 digits. Keyed by email (lower case), the
--                       same key a plan has. One active card per email.
--   shop_vault_charges  One row per charge attempt, written BEFORE Maya is called. Maya does not
--                       refuse a repeated requestReferenceNumber, so the unique
--                       (order_id, charged_on) is what stops a second run, a refresh or a race
--                       from charging twice.
--
-- Additive and safe to run twice. Service role only: RLS on, no policies, and the grants this
-- schema's default privileges hand to anon and authenticated are taken back.
-- The app only reads these tables while MAYA_VAULT_ENABLED=on, so the app that is live keeps
-- working before and after this runs.
--
-- ROLLBACK (only while no card has been saved):
--   drop table doctors.shop_vault_charges; drop table doctors.shop_vault_cards;

begin;

create table if not exists doctors.shop_vault_cards (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email = lower(email) and length(email) > 3),
  maya_customer_id text not null,
  maya_card_id text not null,
  card_token text not null,
  brand text,
  last4 text,
  status text not null default 'pending',
  order_id uuid references doctors.shop_orders(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint shop_vault_cards_status_check check (status in ('pending', 'active', 'removed', 'failed'))
);

create unique index if not exists shop_vault_cards_one_active
  on doctors.shop_vault_cards (email) where status = 'active';

create table if not exists doctors.shop_vault_charges (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references doctors.shop_orders(id),
  card_id uuid not null references doctors.shop_vault_cards(id),
  charged_on date not null,
  reference text not null,
  maya_payment_id text,
  status text not null default 'started',
  error_message text,
  created_at timestamptz not null default now(),
  constraint shop_vault_charges_status_check check (status in ('started', 'paid', 'failed', 'pending'))
);

create unique index if not exists shop_vault_charges_once_a_day
  on doctors.shop_vault_charges (order_id, charged_on);

alter table doctors.shop_vault_cards enable row level security;
alter table doctors.shop_vault_charges enable row level security;

revoke all on doctors.shop_vault_cards from public, anon, authenticated;
revoke all on doctors.shop_vault_charges from public, anon, authenticated;
grant select, insert, update on doctors.shop_vault_cards to service_role;
grant select, insert, update on doctors.shop_vault_charges to service_role;

commit;

notify pgrst, 'reload schema';
