# Release: sandbox → main (store hierarchy, partner portal, e-points)

Production database = Supabase project **GutGuard Life Style** (`rvwseybgimmewuoccecu`).
The repo is still linked to **GutGuard Staging** (`fxdsnacuonfvutdquogb`), which stopped at
2026-08-13 and has none of this release — do not use it to judge production.

Neither project records these migrations in `supabase_migrations`; everything since 2026-08-27
was pasted into the SQL editor. **Never run `supabase db push` against production until step 3
is done** — it would re-run every file, including the store-hierarchy backfill.

## 1. Before anything (Vercel → Production env)

| Variable | Must be |
|---|---|
| `ADMIN_PASSWORD` | set, and equal to `doctors.wheel_admin_settings.admin_password`. Unset = nobody can log in to `/admin` (no fallback any more). Since staff accounts, the login asks for a username: the super admin types `admin` with this password. |
| `ADMIN_SESSION_SECRET` | optional, long random string (signs admin cookies instead of the password) |
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` | set — without them OTP / admin-login rate limits and admin logout revocation are off |
| `MAYA_API_BASE` | `https://pg.paymaya.com` with the **live** keys (sandbox base = test cards mark real orders paid) |
| `NEXT_PUBLIC_SHOP_DB_SCHEMA` | `doctors` |
| `NEXT_PUBLIC_SITE_URL` | `https://partners.gutguard.ph` (QR codes are printed from it) |
| `SMS_PROVIDER` | must match the Edge Function secret of the same name: set in **both** places or in **neither**. It is read twice - the Edge Function uses it to pick the SMS adapter, and `/api/maya/checkout` uses it to decide whether to require a verified mobile. Set here but not on the function: checkout asks for a code nothing can send. Set on the function but not here: texts go out and the code step is skipped, which is harmless. |
| `SUPABASE_SERVICE_ROLE_KEY` | any valid service key for the project (legacy service_role JWT or `sb_secret_` key). The edge functions verify it with Supabase Auth (`_shared/service-auth.ts`), so it no longer has to match the key injected into the functions byte-for-byte; before that fix a mismatch made paid receipts and admin actions fail |

Maya's webhook URL must use the custom domain: `proxy.ts` answers every `*.vercel.app`
request with a 308 redirect.

Take a database backup (Supabase → Database → Backups).

## 2. Database (SQL editor on GutGuard Life Style), in this order, in one session

1. `supabase/migrations/20261007000000_add_doctor_where_did_you_find_us.sql`
2. `supabase/migrations/20261008000000_release_reconciliation.sql`

Both are idempotent and backward compatible with the code that is live now, so they go
**before** the deploy. What they change on production:

- `assert_wheel_admin` is no longer callable with the public anon key (it is today).
- Registration stores "Where did you find us" (dropped since 2026-10-07) and stays
  hierarchy-aware; the original 20261007 body would have failed every sign-up on the live
  `chk_non_main_must_have_parent` check and re-opened the admin doctor list to anon.
- Main Store dashboard/reports stop reading `public.shop_orders` (does not exist → 42P01).
- Points are taken back on refund/failure; a points error can no longer roll back a payment;
  sandbox payments no longer promote production partners.
- "Upgrade to Main" works for partners who have a referrer.

Verify locally first: `bash supabase/release-reconciliation.test.sh` (needs Docker, or
`PSQL="psql ..."` pointing at any Postgres 16). It loads `supabase/baseline/` — the live
`doctors`/`sandbox` structure captured 2026-10-08 — applies both files twice and runs the checks.

### Later migrations

#### Payment recovery rollout (not deployed)

1. Apply only the `sandbox.shop_orders` statement in `20261027052931_payment_recovery.sql` to QA first. It adds nullable `maya_checkout_url`; no data rewrite. Only atc1989 applies the `doctors.shop_orders` statement for production, before deploying the app.
2. Redeploy `send-shop-order-email` before the app: it verifies paid status, checks delivery-log errors, and supplies Resend's per-order/schema/kind idempotency key. Existing sent logs continue to prevent repeats. Resend's additional concurrency protection lasts 24 hours; if an email was accepted but logging fails for over 24 hours, check provider delivery before retrying manually.
3. Deploy the app from sandbox and test two simultaneous Pay requests, pending-session resume, success with delayed webhook, failed-save recovery by reference, and receipt failure followed by webhook/reconcile retry. No tests should use production keys or write production orders.
4. An uncertain Create Checkout response stays reserved: reconciliation looks it up by its saved request reference. A missing/ambiguous Maya result does **not** permit another charge; support must inspect Maya before resolving the order. Legacy active sessions without a saved URL cannot be resumed automatically; wait for a confirmed terminal failure/expiry. Do not reset attempts or references to bypass this protection.

#### Gutguard Daily plans, release 1 (not deployed)

1. Run `20261209000000_gutguard_daily_plans_sandbox.sql`, then redeploy the `send-shop-order-email` Edge Function (plan emails: `renewal_link`, `renewal_due`, `plan_cancelled`, and the plan note on the paid receipt). Edge Functions do not deploy with a merge.
2. Set `CRON_SECRET` on the deployment being tested (atc1989: Vercel env). Without it `/api/cron/plan-renewals` answers 503.
3. Sandbox proof: buy a plan (consent tick, free delivery, one plan per email refused the second time), pay it in the Maya sandbox, check the `shop_plans` row and the receipt's plan note. Move the plan's `started_on` back 27 days with a committed data-fix `.sql` run on `sandbox` only, call `GET /api/cron/plan-renewals` with `Authorization: Bearer <CRON_SECRET>` and check: one refill order, one email, a second call creates nothing; pay the refill and confirm partner points and commission; cancel from the email link and confirm the unpaid refill closes.
4. **The daily schedule is not in the repo yet.** Vercel Cron runs only on Production. At release add the schedule (`/api/cron/plan-renewals`, once a day, about 09:00 Manila) as its own change; until then nothing runs on its own.
5. Blocks production: Subscription Terms and Privacy Notice text approved by atc1989 (the shop's consent line and plan emails promise "cancel anytime" and "nothing is charged automatically").

#### Paying for someone else (not deployed)

1. Run `20261210000000_order_recipient_sandbox.sql` (after the Gutguard Daily sandbox file; it alters `shop_plans`). **It contains a `DROP FUNCTION`**: `get_shop_order_public` gains an output column, which Postgres only allows by dropping and re-creating it. Both happen in one transaction with the grants re-added, so the order page is never without it. atc1989 approves by running it.
2. Redeploy the `send-shop-order-email` Edge Function (the delivery block names the recipient). Safe before the migration: the fields are optional.
3. Deploy the app **after** the migration: the checkout route and the daily plan job read the new columns by name, so without them no order can be paid and the job fails.
4. Sandbox proof: order for Someone else (their name, a mobile that is not yours, their address), pay in the Maya sandbox, then check: `recipient_name` / `recipient_mobile` on the order, the order page says "Delivering to" their first name, Admin → Orders shows "Deliver to", and the receipt email names them above the address. Your own number as theirs is refused. For a gifted plan, check the `shop_plans` row has the recipient and a refill order copies it.

#### Gutguard Daily on a saved card, Maya Vault (sandbox tables applied 2026-12-10; off until `MAYA_VAULT_ENABLED=on`)

Everything here is off, and the shop behaves exactly as before, until `MAYA_VAULT_ENABLED=on` is set on a deployment.

1. **Done on sandbox 2026-12-10.** Run `20261211000000_shop_vault_cards_sandbox.sql` (two new tables, service role only, checked: RLS on, no grants to anon or authenticated).
2. Redeploy the `send-shop-order-email` Edge Function (two new emails, card-aware plan note). Safe on a schema without the card tables: a failed card lookup means "no card".
3. On the deployment being tested set `MAYA_VAULT_ENABLED=on`, with **Vault-enabled** Maya keys in `MAYA_PUBLIC_KEY` / `MAYA_SECRET_KEY` (ordinary Checkout keys are refused by Maya when a card is saved: the buyer then sees "card could not be saved" and can still pay with Maya). Rebuild: the shop page reads the flag at build time.
4. Sandbox proof (atc1989 enters the Maya sandbox test card):
   - Subscribe tab → checkout shows "Save my card…"; tick it, the consent wording changes to the saved-card one, the button says "Pay … by card".
   - Pay: Maya's page does 3DS and a ₱10 card check, then the order page shows paid. Check `shop_vault_cards` (one `active` row for the email: Maya ids, brand, last 4, **no card number**), `shop_vault_charges` (one `paid` row), `plan_consent_version` = `2026-12-11-card`, receipt email says the card is charged for refills.
   - Move the plan's `started_on` back 27 days, run the job: one refill order and the "refill is coming up" email (not a payment link). Move it back to 30 days (due today), run the job: the card is charged, the refill is paid, `done.charge` = 1. Run it again: nothing.
   - Decline path (Maya's declining test card, or remove funds): due day and the day after each try once; after the second the "could not charge your card" email carries the payment link and the link can be paid with Maya.
   - Admin → Plans shows the card under "Refills paid by"; "Remove saved card" turns the plan back to payment links. Cancelling the plan removes the card.
5. Not proven anywhere yet: every call to Maya Vault. The code is a port of the gutguard repo's, written without Vault keys.

Before production: Maya must enable Vault on the live merchant, the Subscription Terms / privacy notice must say a card is kept by Maya and charged every 30 days, the wording in `PLAN_CARD_CONSENT_TEXT` needs sign-off, and the daily job must be scheduled (a saved card is only charged when the job runs).

#### Security review fixes (2026-11-28, applied)

**All seven files were applied on 2026-11-28, both `sandbox` and `doctors`, each as a single file with `supabase db query --linked -f` — do not re-run.** Checked on the live database after each file (grants, patched functions), and the partner binding was exercised with emailed-code-shaped tokens inside a rolled-back transaction. Production had 0 orders with a short code. Still open: (a) Confirm email in the dashboard (step 1 below); (b) one real partner sign-in by emailed code, opening Wallet, to confirm a live token passes the check — if it is refused with "Sign in with the code we email you", roll back with the steps in the binding file headers; (c) one account that has a partner registration signs in by password only and is now refused in the partner portal until it signs in by emailed code.

Seven files, one schema each. The order they were run in:

1. **Supabase dashboard → Authentication → Confirm email: on.** A setting, not a migration; atc1989 only.
2. Count the buyers who lose their order page: `select count(*) from doctors.shop_orders where length(split_part(order_code, '-', 3)) < 8;`
3. `20261128010000_old_order_codes_and_grants_sandbox.sql`, test the sandbox shop (catalog loads, an 8-character order page opens, a 4-character one says not found), then `..._doctors.sql`. Before or after the app deploy.
4. `20261128015900_partner_auth_binding_shared.sql` (additive, `doctors`: column, helper, trigger; nothing calls the helper yet), then `20261128020000_partner_auth_binding_sandbox.sql`. **Test on sandbox before the doctors file:** sign in as a partner by emailed code, open Wallet and Dashboard, stay signed in for over an hour (or reload after the token refreshes) and open Wallet again, and use Admin → "Log in as partner". If any of those is refused with "Sign in with the code we email you", stop: the token does not carry the sign-in method as the Supabase docs say, and the doctors file would lock partners out. Then `20261128020000_partner_auth_binding_doctors.sql`.
5. Deploy the app (new `/api/shop/orders` and `/api/register` routes).
6. **Only after step 5 is live:** `20261128000000_server_only_order_and_register_sandbox.sql` (once the sandbox branch is deployed), then `..._doctors.sql` (once production is deployed). Run earlier and checkout and partner registration break, because the old app still calls these functions from the browser. Until it runs, the price hole stays open to anyone calling the function directly.

Local proof: `bash supabase/security-grants.test.sh` and `bash supabase/partner-binding.test.sh` (throwaway Docker Postgres, built from the baseline).

| Migration | Production status |
|---|---|
| `20261211000000_shop_vault_cards_doctors.sql` (production) / `..._sandbox.sql` (QA) | **Sandbox applied 2026-12-10. Production not applied yet.** Saved cards for Gutguard Daily (Maya Vault). Two files, one per schema. Creates `shop_vault_cards` (Maya's ids, brand, last 4; never a card number) and `shop_vault_charges` (one row per charge attempt, unique per order per day), RLS on, service role only. Additive, safe to run twice, nothing reads them until `MAYA_VAULT_ENABLED=on`. Needed in production only before that flag is turned on there. |
| `20261210000000_order_recipient_doctors.sql` (production) / `..._sandbox.sql` (QA) | **Not applied yet.** Paying for someone else. Two files, one per schema: run the sandbox file first, and each only after that schema's Gutguard Daily file. Adds nullable `recipient_name`, `recipient_mobile` to `shop_orders` and `shop_plans`, re-creates `start_order_plan` to copy them into a gifted plan, and **drops and re-creates `get_shop_order_public`** with one more output column (`recipient_first_name`), body copied from the live definition of 2026-12-10 with its 8-character code rule, same grants. One transaction. Apply **before** deploying the app: the checkout route and the plan job select the new columns. The app that is live now keeps working after it runs. Rollback in the file header. |
| `20261209000000_gutguard_daily_plans_doctors.sql` (production) / `..._sandbox.sql` (QA) | **Not applied yet.** Gutguard Daily, release 1 (refills by payment link). Two files, one per schema: run the sandbox file first. Adds `plan` to the allowed `products.kind` values and seeds three plan products (Keep healthy ₱7,200, Feel better ₱14,400, Full recovery ₱21,600; admin edits prices later), creates `shop_plans` (RLS on, service_role only; holds the sign-up price, delivery details and the cancel-link token), adds `plan_id`, `renewal_due`, `renewal_reminded_at`, `plan_consent_at`, `plan_consent_version` to `shop_orders`, and adds `trigger_start_order_plan` (a paid first plan order starts the plan; an error there never fails the payment). Additive and re-runnable, no DROP of data. Apply **before** deploying the app: without it the shop shows no plans and the checkout route's order read fails on the missing columns, so **no order can be paid**. Rollback in the file header. |
| `20261128000000_server_only_order_and_register_doctors.sql` (production) / `..._sandbox.sql` (QA) | **Already applied** on 2026-11-28 (after the app deploy) — do not re-run. `create_shop_order` and `register_doctor` become service_role only (every overload, found by name), so orders and registrations only go through the server routes, which price the basket from the catalog and throttle per IP. `register_doctor` is live only in `doctors`, and the sandbox site registers into `doctors` too, so that revoke waits for the production deploy. Rollback: grant execute back to `anon, authenticated` (in the file header). |
| `20261128010000_old_order_codes_and_grants_doctors.sql` (production) / `..._sandbox.sql` (QA) | **Already applied** on 2026-11-28 — do not re-run. One transaction per file. (a) `get_shop_order_public` returns nothing for codes whose last part is under 8 characters; it patches the deployed function in place and stops with an error, changing nothing, if the live body is not what it expects. (b) Table grants removed from `anon`/`authenticated` except select on `products`, `promos` (and `doctors.prizes`). (c) Functions created from now on are not callable by anyone until granted; service_role gets them by default. |
| `20261128015900_partner_auth_binding_shared.sql`, then `20261128020000_partner_auth_binding_sandbox.sql` (QA), then `..._doctors.sql` (production) | **Already applied** on 2026-11-28, all three files — do not re-run. A partner account is bound to the auth user that first opens it with an emailed code or magic link (`doctor_registrations.auth_user_id`); password sign-ups carrying a partner's email are refused, and an admin email change clears the binding. The partner functions (`partner_dashboard`, `partner_wallet`, `request_partner_withdrawal`, `convert_partner_points`, `get_main_store_dashboard`, `get_main_store_reports`) are patched in place to call `doctors.partner_session_email()` and become VOLATILE. **Any later migration that re-creates one of them must keep that call; copying an older body brings the hole back.** Not built: MFA on withdrawals (no enrolment screen exists). Rollback in each file header. |
| `20261110000000_order_sms_doctors.sql` (production) / `20261110000000_order_sms_sandbox.sql` (QA) | **Already applied** on 2026-11-12 (both `doctors.shop_order_sms_sends` and `doctors.shop_mobile_otps` exist) — do not re-run. Two separate files, one per schema: run the sandbox file first. Creates `shop_order_sms_sends` (the send-once log for order texts, with a unique index on `(order_id, kind, mobile)` where `status = 'sent'`) and `shop_mobile_otps` (one hashed checkout code per order). Both RLS on with no policies, grants revoked from `anon`/`authenticated`, service_role only. Additive and re-runnable, no DROP. Apply **before** deploying: without it the paid/shipped texts fail with a missing-table error (the receipt email still goes out), and checkout blocks at the code step whenever `SMS_PROVIDER` is set. Edge Function secrets go with it: `SMS_PROVIDER` (`log` first, then `semaphore`), `SANDBOX_SMS_PROVIDER`, `SEMAPHORE_API_KEY`, `SEMAPHORE_SENDER_NAME` = `Gutguard`. `doctors` reads `SMS_PROVIDER` and `sandbox` reads `SANDBOX_SMS_PROVIDER`, because both schemas are in one Supabase project and share one set of secrets: without the split, turning production on makes every sandbox checkout test send a real text to whatever number the test order holds. `SANDBOX_SMS_PROVIDER` unset means sandbox sends nothing. **Leave `SMS_PROVIDER` unset until the sandbox test plan in `SMS-HANDOFF.md` is done — unset means no SMS at all and no checkout gate.** |
| `20261102000000_partner_code_label.sql` | **Looks applied on production** (2026-11-01: `get_partner_invitation` already returns `code_label`). Not confirmed: whether the 4-arg `admin_create_pending_partner` is live; check with `pg_get_functiondef` and run only the missing part. Do not re-run the whole file: it drops only the 3-arg version, so `create function` fails if the 4-arg one exists. `doctors` only (partners have no sandbox copy). Adds `code_label` (public label, max 40 chars) to `doctor_registrations`; `admin_create_pending_partner` takes it as an optional 4th param `p_label` (the 3-arg version is dropped; callers without a label still match), and `get_partner_invitation` returns it (DROP + recreate, anon grant re-added). Diff both functions against `pg_get_functiondef` first. `admin_list_doctor_registrations` / `admin_update_doctor_registration` are not changed (to avoid clashing with `20261029100000`): the app reads and writes `code_label` (and edits `code_note` / `code_source` from Doctor partners) straight on the table with the service-role client. Safe in either order with the app: before it runs, the join page shows just the number, labels read as empty, and creating or editing with a label saves everything except the label and tells the admin. |
| `20261101000000_admin_staff_doctors.sql` (production) / `20261101000000_admin_staff_sandbox.sql` (QA) | **Not applied yet.** Two separate files, one per schema: run the sandbox file first. Creates `admin_staff` (username, scrypt password hash, ticked sections, on/off), RLS on, service_role only. Additive and re-runnable, no DROP. Apply **before** deploying staff accounts: without it the super admin login still works but Admin → Staff Accounts errors and no staff can log in. The deploy signs every admin out once (new cookie format). |
| `20261031000000_order_fulfillment_fields_doctors.sql` (production) / `20261031000000_order_fulfillment_fields_sandbox.sql` (QA) | **Looks applied on production** (checked 2026-11-12: `doctors.shop_orders` has `order_time`, `pof_time`, `tracking_number`, `pickup_time`, `tracking_status` with its check constraint, `bot_message`, `salesperson` and `sales_channel`). This row said "not applied" while the columns were already there, so check the live schema before trusting a status here. Re-running is harmless (additive, `if not exists`). Two separate files, one per schema: run the sandbox file first. Adds to `shop_orders`: `order_time`, `pof_time`, `tracking_number`, `pickup_time`, `tracking_status` (checked list), `bot_message`, `salesperson`, and `sales_channel` (`online` default / `store`, check). Marks existing consignment/cash orders `store`. Additive and re-runnable, no DROP. Apply **before** deploying: without it, Admin → Add order and editing the fulfilment fields in an order fail with a missing-column error (plain status saves keep working). |
| `20261030000000_partner_wallet.sql` | **Already applied** on 2026-10-27, both `doctors` and `sandbox` — do not re-run. New `partner_withdrawals` table (RLS on, no direct access) and RPCs: `partner_wallet`, `request_partner_withdrawal` (authenticated) and `admin_list_partner_withdrawals`, `admin_process_partner_withdrawal` (service_role). Balances come from `milestone_unlocks`, which nothing writes yet, so every production balance is ₱0 until rebate crediting is built. |
| `20261029200000_drop_tiktok_columns.sql` | **Not applied yet. Destructive, run last.** Deletes `tiktok_username`, `redirect_url`, `task_tiktok_followed`, `task_reel_created` from `doctors.doctor_registrations` and the `doctors.tiktok_credentials` table (anon had full grants on it). Drops the TikTok params from `register_doctor` / `admin_update_doctor_registration` and the unused `sandbox.register_doctor`. Run only after `20261029100000` is applied, main is released with the TikTok removal, and the edge functions below are redeployed with `tiktok-shop-admin` deleted. Otherwise registrations and admin edits fail. Rolls back on its own and names the function if anything still reads those columns. |
| `20261029100000_stop_using_tiktok.sql` | **Not applied yet.** Run before deploying the TikTok removal (sandbox first; it changes the shared `doctors.*` functions, so production too). Recreates `register_doctor`, `admin_list_doctor_registrations` and `admin_update_doctor_registration` so they no longer read or write TikTok columns. The TikTok params are kept but ignored, so the current production app keeps working. Drops `get_doctor_redirect` (/dr links) and `update_doctor_task`. `register_doctor` has drifted (baseline: 8 params, repo: 9), so compare `select pg_get_functiondef('doctors.register_doctor'::regproc);` with the file first. Rolls back on its own if any `doctors`/`sandbox` function still uses TikTok data. Not run locally (no Postgres here). |
| `20261028000000_partner_code_note_source.sql` | **Already applied** on 2026-10-27 by atc1989 — do not re-run. `doctors` only (partners have no `sandbox` copy). Adds `code_note` and `code_source` to `doctor_registrations`; `admin_create_pending_partner` takes them as optional params (the one-arg version is dropped, old callers still match), and `admin_list_doctor_registrations` / `get_partner_invitation` return them (DROP + recreate for the new return columns). Safe in either order with the app: until it runs, Partner Codes works but only without a description or source. |
| `20261027000000_offline_payment_methods.sql` | **Optional, no longer needed by the app.** Consignment/Cash moved from shop checkout to Admin → Orders → Add order, which creates the order and marks it paid in one step, so it works with or without this file. If applied, `create_shop_order` rejects payment methods other than `maya` / `consignment` / `cash`. Replaces `create_shop_order` in `doctors` and `sandbox` in one file (same signature, no DROP): run the `doctors` and `sandbox` halves separately. |
| `20261026000000_admin_transfer_store.sql` | **Already applied** on 2026-10-24 by atc1989 — do not re-run. Adds the admin RPCs for transferring an Affiliate store to a new upline (`doctors.admin_transfer_store`, which moves past pass-up points in both schemas) and for listing and assigning unclaimed pass-up points (`admin_list_unclaimed_passup` / `admin_assign_unclaimed_passup` in `doctors` and `sandbox`). Additive, service_role only. |
| `20261025000000_partner_invitation_can_refer.sql` | **Already applied** on 2026-10-24 by atc1989 — do not re-run. Adds `can_refer` to `doctors.get_partner_invitation` (the shop uses it to show "Become a partner" instead of Log in). Additive; both deployments read it. |
| `20261024010000_sandbox_partner_dashboard_code.sql` | `sandbox` schema only (the QA mirror): adds `partner_code` to `sandbox.partner_dashboard` so the sandbox share page shows `/s/` and `/j/` links. Nothing in `doctors`; harmless to run any time. |
| `20261024000000_partner_codes.sql` | **Already applied** on 2026-10-24 by atc1989 — do not re-run. Adds `partner_code` (sequential, 10001+) and the `/s/<code>`, `/j/<code>` and `/admin/codes` functions. Additive; the live code ignores it. |

## 3. Make the CLI match production

```bash
supabase link --project-ref rvwseybgimmewuoccecu
supabase migration repair --status applied $(ls supabase/migrations | cut -d_ -f1 | tr '\n' ' ')
supabase migration list   # local and remote columns should now match
```

## 4. Deploy

Merge the release PR into `main` (Vercel deploys). Then redeploy the edge functions — the new
code restricts CORS to the site origins and requires the service-role bearer on admin
functions; the new app already sends it, and the old functions keep working until redeployed.
Keep each function's current JWT setting:

```bash
for f in send-newsletter send-partner-referral-notification send-shop-order-email send-order-sms send-sms-blast admin-impersonate; do supabase functions deploy $f; done
for f in send-proposal manage-sequence track-sequence-click send-sequence-step registration-email-settings auth-send-email; do supabase functions deploy $f --no-verify-jwt; done
# TikTok Shop sync is gone: remove the function and its secrets.
supabase functions delete tiktok-shop-admin
supabase secrets unset TIKTOK_SHOP_BASE_URL TIKTOK_SHOP_AUTH_BASE_URL TIKTOK_SHOP_API_VERSION TIKTOK_SHOP_APP_KEY TIKTOK_SHOP_APP_SECRET TIKTOK_SHOP_SHOP_CIPHER
```

## 5. Remove sandbox test data from production

`supabase/cleanup/20261008_remove_sandbox_test_data.sql` — run as is (ends in ROLLBACK), read
the output, then change the last line to `COMMIT` and run again. As of 2026-10-08 it deletes
46 `SBX-*` orders and the 401 points they awarded (7 real points remain), one ₱18,000 rebate
row with no real points behind it, and returns 5 partners whose only "first sale" was a test
order to affiliate. Check that list of names before committing.

## 6. Smoke test on production

- Register a doctor via `gutguard.ph/<partner-slug>`: lands under that partner, "Where did you
  find us" shows in /admin.
- Partner login → E-Points, Partners, Share pages load; a Main Store account sees Main Store
  Overview/Reports without errors.
- /admin: doctor list shows store types; "Upgrade to Main" on a referred lifestyle partner.
- One real Maya payment through a partner link: order paid, points appear for partner and upline.

## Open business decisions (not code bugs)

- **Points rule.** Live: 1 pt per ₱1,000 of order total (incl. shipping), full copy to the
  upline. `public/02_LCA_Compensation_Program.pdf` defines rebates on ₱ sales within a 90-day
  pilot (₱300k/₱700k/₱1.5M → ₱18k/₱52k/₱230k); the portal shows 300/750/1,500 pts →
  ₱18k/₱70k/₱150k. Production also has an unused `doctors.calculate_order_points` (caps/10)
  that is not in the repo. Pick one.
- **Rebates are never recorded.** Nothing writes `milestone_unlocks`; the portal now says
  "Milestone reached" instead of "Unlocked". Decide whether reaching a milestone should create
  a rebate row automatically or stay an admin action.
- **Affiliate referral QR lock** is display-only: 242 partners were set to affiliate (QR hidden)
  by the backfill, but links they already shared still register referrals.
- **"new atc"** is a Main Store with 4 partners under it — confirm it is meant to be.
- **Sandbox is not isolated**: it shares production partners and the production admin. Give
  it its own Supabase project before relying on it for QA again.
- Unknown edge function `zz-prod-demo-provision` is deployed on production and not in the repo.
