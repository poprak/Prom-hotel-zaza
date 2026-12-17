import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const dir = dirname(fileURLToPath(import.meta.url));
const code = readFileSync(join(dir, "pm-logic.js"), "utf8");
const sandbox = { console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const { nextDue, advanceUntilFuture, dueKind, reportForMonth, addMonths } = sandbox.PmLogic;

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

assert(nextDue("2026-12-17", "daily", null) === "2026-12-18", "daily");
assert(nextDue("2026-12-17", "weekly", null) === "2026-12-24", "weekly");
assert(nextDue("2026-01-31", "monthly", null) === "2026-02-28", "month end");
assert(nextDue("2026-03-31", "quarterly", null) === "2026-06-30", "quarter end");
assert(nextDue("2024-02-29", "yearly", null) === "2025-02-28", "leap year");
assert(addMonths("2024-02-29", 12) === "2025-02-28", "addMonths leap");
assert(nextDue("2026-12-17", "days", 30) === "2027-01-16", "every 30 days");
assert(nextDue("2026-12-17", "days", 0) === "", "reject zero interval");
assert(advanceUntilFuture("2026-12-10", "daily", null, "2026-12-17") === "2026-12-18", "skip ahead");
assert(dueKind("2026-12-16", "2026-12-17") === "overdue", "overdue");
assert(dueKind("2026-12-17", "2026-12-17") === "today", "today");
assert(dueKind("2026-12-18", "2026-12-17") === "upcoming", "upcoming");

const orders = [
  { status: "เสร็จสิ้น", due_date: "2026-12-10", completed_at: "2026-12-10T02:00:00Z", kind: "pm" },
  { status: "เสร็จสิ้น", due_date: "2026-12-01", completed_at: "2026-12-05T02:00:00Z", kind: "pm" },
  { status: "รอดำเนินการ", due_date: "2026-12-16", kind: "pm" },
  { status: "รอดำเนินการ", due_date: "2026-11-30", kind: "pm" },
  { status: "ยกเลิก", due_date: "2026-12-02", kind: "pm" }
];
const report = reportForMonth(orders, "2026-12", "2026-12-17");
assert(report.completed.length === 2, "completed in December");
assert(report.overdue.length === 2, "December overdue includes the late close and the open item");
assert(report.stillOverdue.length === 2, "still overdue ignores month and cancelled");

console.log("pm-logic tests passed");
