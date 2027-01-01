import test from "node:test";
import assert from "node:assert/strict";
import { classifyRenewals, matchReminderFilter, renewalDaysLeft, renewalReminderSent, renewalTiming } from "../src/lib/renewal-groups";
const now = Date.parse("2027-01-01T20:00:00Z"); // 23:00 Yemen
const hours = 3600000;
const row = (id: number, offset: number, extra = {}) => ({ id, status: "ACTIVE", endDate: new Date(now + offset), isLifetime: false, ...extra });

test("today is the Yemen calendar date, with unchanged rolling 72-hour inclusion", () => {
  assert.equal(renewalTiming(row(1, 0), now), "today");
  assert.equal(renewalTiming(row(2, hours - 1), now), "today");
  assert.equal(renewalTiming(row(3, hours), now), "soon");
  assert.equal(renewalTiming(row(4, 72 * hours), now), "soon");
  assert.equal(renewalTiming(row(5, 72 * hours + 1), now), null);
});
test("expired rows and cached active rows whose due time has passed are distinguishable", () => {
  assert.equal(renewalTiming(row(1, -1), now), "expired");
  assert.equal(renewalTiming(row(2, -10 * hours, { status: "ENDED" }), now), "expired");
  assert.equal(renewalTiming(row(3, 5 * hours, { status: "ENDED" }), now), "expired");
  assert.equal(renewalTiming(row(4, 1, { isLifetime: true }), now), null);
  assert.equal(renewalTiming(row(5, 1, { deletedAt: new Date(now) }), now), null);
  assert.equal(renewalTiming(row(6, 1, { status: "CLOSED" }), now), null);
  assert.equal(renewalTiming(row(7, 1, { endDate: "invalid" }), now), null);
});
test("groups are disjoint, chronological and do not mutate original data", () => {
  const rows = [row(4, 20 * hours), row(2, -1), row(3, hours), row(1, 0)];
  const groups = classifyRenewals(rows, now);
  assert.deepEqual(groups.today.map(r => r.id), [1]);
  assert.deepEqual(groups.expired.map(r => r.id), [2]);
  assert.deepEqual(groups.soon.map(r => r.id), [3, 4]);
  assert.deepEqual(rows.map(r => r.id), [4, 2, 3, 1]);
});
test("legacy unconfirmed marker isn't classified as sent; actual confirmation is", () => {
  const legacy = row(1, 1, { whatsappAlertSent: true, reminderConfirmed: false, reminderRecorded: true });
  const confirmed = row(2, 1, { whatsappAlertSent: true, reminderConfirmed: true, reminderRecorded: true });
  assert.equal(renewalReminderSent(legacy), false);
  assert.equal(renewalReminderSent(row(3, 1, { whatsappAlertSent: true })), false);
  assert.equal(matchReminderFilter(legacy, "unsent"), true);
  assert.equal(matchReminderFilter(confirmed, "sent"), true);
  assert.equal(matchReminderFilter(confirmed, "unsent"), false);
  assert.equal(matchReminderFilter(legacy, "all"), true);
});
test("remaining days follow the current 24-hour rounding", () => {
  assert.equal(renewalDaysLeft(row(1, 72 * hours).endDate, now), 3);
  assert.equal(renewalDaysLeft(row(2, 48 * hours + 1).endDate, now), 3);
  assert.equal(renewalDaysLeft(row(3, 48 * hours).endDate, now), 2);
  assert.equal(renewalDaysLeft(row(4, -1).endDate, now), 0);
});
