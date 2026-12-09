// Runnable check for the Gutguard Daily refill decisions.
//   node --experimental-strip-types lib/plan-renewals.test.mjs
import assert from "node:assert/strict";
import { addDays, daysBetween, planRenewals } from "./plan-renewals.ts";

const plan = (over = {}) => ({ id: "p1", status: "active", started_on: "2026-12-01", ...over });
const order = (over = {}) => ({
  id: "o1", plan_id: "p1", renewal_due: "2026-12-31", status: "pending", payment_status: "pending", reminded: false, ...over,
});
const run = (today, plans, orders = []) => planRenewals({ today, plans, orders });

assert.equal(addDays("2026-12-01", 30), "2026-12-31");
assert.equal(addDays("2027-02-27", 2), "2027-03-01");
assert.equal(daysBetween("2026-12-31", "2027-01-07"), 7);

// Link: nothing 4 days before, created from 3 days before, never twice.
assert.deepEqual(run("2026-12-27", [plan()]), []);
assert.deepEqual(run("2026-12-28", [plan()]), [{ type: "createOrder", planId: "p1", due: "2026-12-31" }]);
assert.deepEqual(run("2026-12-29", [plan()], [order()]), [], "an open refill is not duplicated");

// Reminder: on or after the due day, once.
assert.deepEqual(run("2026-12-31", [plan()], [order()]), [{ type: "remind", orderId: "o1" }]);
assert.deepEqual(run("2027-01-02", [plan()], [order()]), [{ type: "remind", orderId: "o1" }], "a missed day still reminds");
assert.deepEqual(run("2027-01-02", [plan()], [order({ reminded: true })]), []);

// Unpaid a week after due: the refill is cancelled and the plan moves to the next cycle.
assert.deepEqual(run("2027-01-07", [plan()], [order({ reminded: true })]), [
  { type: "expire", orderId: "o1", planId: "p1", startedOn: "2026-12-31" },
]);
// ...and the cycle after that gets its own link 3 days before 2027-01-30.
assert.deepEqual(
  run("2027-01-27", [plan({ started_on: "2026-12-31" })], [order({ status: "cancelled" })]),
  [{ type: "createOrder", planId: "p1", due: "2027-01-30" }],
);

// Paid early: no second link, and the cycle moves only when the due day comes.
const paid = order({ payment_status: "paid" });
assert.deepEqual(run("2026-12-30", [plan()], [paid]), []);
assert.deepEqual(run("2026-12-31", [plan()], [paid]), [{ type: "advance", planId: "p1", startedOn: "2026-12-31" }]);
assert.deepEqual(run("2027-01-01", [plan({ started_on: "2026-12-31" })], [paid]), [], "advance happens once");

// A cancelled plan: its unpaid refill is cancelled, a paid one is left alone, no new link.
assert.deepEqual(run("2026-12-31", [plan({ status: "cancelled" })], [order()]), [{ type: "cancelOrder", orderId: "o1" }]);
assert.deepEqual(run("2026-12-31", [plan({ status: "cancelled" })], [paid]), []);
assert.deepEqual(run("2026-12-31", [], [order()]), [{ type: "cancelOrder", orderId: "o1" }], "plan row gone");

// A refunded refill is not open and is not replaced... it no longer counts, so a new link is made.
assert.deepEqual(
  run("2026-12-31", [plan()], [order({ payment_status: "refunded" })]),
  [{ type: "createOrder", planId: "p1", due: "2026-12-31" }],
);

// The job did not run for months: old cycles are passed over, one link for the current one.
assert.deepEqual(run("2027-03-01", [plan()]), [
  { type: "advance", planId: "p1", startedOn: "2026-12-31" },
  { type: "advance", planId: "p1", startedOn: "2027-01-30" },
  { type: "createOrder", planId: "p1", due: "2027-03-01" },
]);

// A saved card: charged on the due day and the day after (last try), once a day, never reminded
// on those days. Without a try on day 1 (a missed run) day 2 falls back to the reminder.
const cards = new Set(["p1"]);
const withCard = (today, orders, charged) => planRenewals({ today, plans: [plan()], orders, cards, charged });
assert.deepEqual(withCard("2026-12-30", [order()]), [], "not before the due day");
assert.deepEqual(withCard("2026-12-31", [order()]), [{ type: "charge", orderId: "o1", last: false }]);
assert.deepEqual(withCard("2026-12-31", [order()], new Map([["o1", ["2026-12-31"]]])), [], "one try a day");
assert.deepEqual(withCard("2027-01-01", [order()], new Map([["o1", ["2026-12-31"]]])), [{ type: "charge", orderId: "o1", last: true }]);
assert.deepEqual(withCard("2027-01-02", [order()]), [{ type: "remind", orderId: "o1" }]);
assert.deepEqual(withCard("2027-01-02", [order({ reminded: true })]), [], "the card-failed email was the reminder");
assert.deepEqual(withCard("2026-12-31", [paid]), [{ type: "advance", planId: "p1", startedOn: "2026-12-31" }], "a paid refill is never charged");
assert.deepEqual(withCard("2027-01-07", [order({ reminded: true })]), [
  { type: "expire", orderId: "o1", planId: "p1", startedOn: "2026-12-31" },
]);

console.log("plan-renewals: ok");
