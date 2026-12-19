// Schedule and report rules for preventive maintenance.
// nextDue matches public.pm_next_due in the Supabase migration:
// calendar months clamp to the last day of the target month, same as
// PostgreSQL `date + interval '1 month'`.
(function (root) {
  function parseISODate(iso) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
    if (!match) return null;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (date.getFullYear() !== Number(match[1]) || date.getMonth() !== Number(match[2]) - 1 || date.getDate() !== Number(match[3])) return null;
    return date;
  }

  function formatISODate(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function addDays(iso, days) {
    const date = parseISODate(iso);
    if (!date) return "";
    date.setDate(date.getDate() + days);
    return formatISODate(date);
  }

  function addMonths(iso, months) {
    const date = parseISODate(iso);
    if (!date) return "";
    const day = date.getDate();
    const target = new Date(date.getFullYear(), date.getMonth() + months, 1);
    const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    target.setDate(Math.min(day, last));
    return formatISODate(target);
  }

  function nextDue(fromISO, frequency, intervalDays) {
    const from = String(fromISO || "").slice(0, 10);
    if (!parseISODate(from)) return "";
    if (frequency === "daily") return addDays(from, 1);
    if (frequency === "weekly") return addDays(from, 7);
    if (frequency === "monthly") return addMonths(from, 1);
    if (frequency === "quarterly") return addMonths(from, 3);
    if (frequency === "yearly") return addMonths(from, 12);
    if (frequency === "days") {
      const n = Number(intervalDays);
      if (!Number.isInteger(n) || n < 1 || n > 3650) return "";
      return addDays(from, n);
    }
    return "";
  }

  function advanceUntilFuture(fromISO, frequency, intervalDays, today) {
    let cursor = String(fromISO || "").slice(0, 10);
    let guard = 0;
    while (cursor && cursor <= today) {
      const next = nextDue(cursor, frequency, intervalDays);
      if (!next || next === cursor) return "";
      cursor = next;
      guard += 1;
      if (guard > 4000) return "";
    }
    return cursor;
  }

  function dueKind(dateStr, today) {
    const due = String(dateStr || "").slice(0, 10);
    if (!due) return "upcoming";
    if (due < today) return "overdue";
    if (due === today) return "today";
    return "upcoming";
  }

  function checklistLabels(value) {
    if (!Array.isArray(value)) return [];
    return value.map(item => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item.label === "string") return item.label.trim();
      return "";
    }).filter(Boolean);
  }

  function checklistState(value) {
    if (!Array.isArray(value)) return [];
    return value.map(item => {
      if (typeof item === "string") return { label: item.trim(), done: false };
      return { label: String(item?.label || "").trim(), done: !!item?.done };
    }).filter(item => item.label);
  }

  function bangkokDate(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Bangkok",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(date);
    return parts.slice(0, 10);
  }

  function bangkokMonth(value) {
    return bangkokDate(value).slice(0, 7);
  }

  // completed: closed during the selected month (Asia/Bangkok).
  // overdue: due during the selected month, and either still open past the due
  // date or closed after the due date.
  function reportForMonth(orders, month, today) {
    const completed = [];
    const overdue = [];
    (orders || []).forEach(order => {
      if (!order || order.status === "ยกเลิก") return;
      const due = String(order.due_date || "").slice(0, 10);
      if (order.status === "เสร็จสิ้น" && bangkokMonth(order.completed_at) === month) completed.push(order);
      if (!due.startsWith(month)) return;
      if (order.status !== "เสร็จสิ้น") {
        if (due < today) overdue.push(order);
        return;
      }
      const done = bangkokDate(order.completed_at);
      if (done && done > due) overdue.push(order);
    });
    const stillOverdue = (orders || []).filter(order => {
      if (!order || order.status === "ยกเลิก" || order.status === "เสร็จสิ้น") return false;
      const due = String(order.due_date || "").slice(0, 10);
      return due && due < today;
    });
    return { completed, overdue, stillOverdue };
  }

  function openPmPlanIds(orders) {
    return new Set((orders || []).filter(order => order.kind === "pm" && order.plan_id && (order.status === "รอดำเนินการ" || order.status === "กำลังดำเนินการ")).map(order => order.plan_id));
  }

  root.PmLogic = {
    parseISODate,
    formatISODate,
    addDays,
    addMonths,
    nextDue,
    advanceUntilFuture,
    dueKind,
    checklistLabels,
    checklistState,
    bangkokDate,
    bangkokMonth,
    reportForMonth,
    openPmPlanIds
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
