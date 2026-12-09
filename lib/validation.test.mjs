import assert from "node:assert/strict";
import { recipientProblem, validateField, validateForm } from "./validation.ts";

assert.equal(recipientProblem({ name: "Lorna Aquino", mobile: "0917 123 4567" }, "09181234567"), "");
assert.match(recipientProblem({ name: "L", mobile: "09171234567" }, "09181234567"), /full name/);
assert.match(recipientProblem({ name: "Lorna Aquino", mobile: "12345" }, "09181234567"), /11-digit/);
assert.match(recipientProblem({ name: "Lorna Aquino", mobile: "0918 123 4567" }, "09181234567"), /own number/);
assert.match(recipientProblem(null, "09181234567"), /full name/);

assert.equal(validateField("email", ""), false, "email is required for dashboard sign-in");
assert.equal(validateField("email", "dr@clinic.ph"), true);

assert.equal(validateField("whereDidYouFindUs", ""), true, "empty whereDidYouFindUs is allowed");
assert.equal(validateField("whereDidYouFindUs", "   "), true, "whitespace-only whereDidYouFindUs is allowed");
assert.equal(validateField("whereDidYouFindUs", "Colleague referral"), true, "text in whereDidYouFindUs is allowed");

const form = validateForm({
  fullName: "Dr. Maria Santos",
  email: "dr@clinic.ph",
  mobile: "09171234567",
  specialty: "Family Medicine",
  otherSpecialty: "n/a",
  location: "Makati",
  whereDidYouFindUs: "",
});
assert.equal(form.whereDidYouFindUs, undefined, "optional whereDidYouFindUs must not fail the form");
assert.deepEqual(form, {});

console.log("validation checks passed");
