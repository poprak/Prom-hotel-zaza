/* Preventive maintenance UI. Talks to the same Supabase project as the room board.
   Schedule changes on the live database are done by the migration trigger.
   The in-browser fixture (localhost only) copies those rules from pm-logic.js. */
(function () {
  const FREQS = [
    ["daily", "ทุกวัน"],
    ["weekly", "ทุกสัปดาห์"],
    ["monthly", "ทุกเดือน"],
    ["quarterly", "ทุก 3 เดือน"],
    ["yearly", "ทุกปี"],
    ["days", "ทุกจำนวนวัน"]
  ];
  const FREQ_LABEL = Object.fromEntries(FREQS);
  const CATEGORIES = ["ปรับอากาศ", "ความปลอดภัย", "ไฟฟ้า", "สระว่ายน้ำ", "ประปา", "ลิฟต์", "ทั่วไป"];
  const EVENT_LABEL = {
    pm_due: "งานถึงกำหนด",
    completed: "ปิดงานแล้ว",
    repair_request: "มีคนแจ้งซ่อม",
    cancelled: "ยกเลิกงาน",
    test: "ทดสอบคิว"
  };
  const CHANNEL_LABEL = {
    none: "ยังไม่ส่ง",
    line_notify: "LINE Notify",
    line_messaging: "LINE Messaging API",
    email: "อีเมล"
  };
  const OPEN = new Set(["รอดำเนินการ", "กำลังดำเนินการ"]);
  // Cloudflare Turnstile site key (public key, ไม่เป็นความลับ). สร้างที่ Cloudflare
  // Dashboard > Turnstile แล้วเพิ่มโดเมนที่ใช้จริงใน widget setting
  const TURNSTILE_SITE_KEY = "0x4AAAAAAG5T4cU3E7o17Y2k";
  const TURNSTILE_VERIFY_FUNCTION = "turnstile-verify";
  const TURNSTILE_TTL_MS = 5 * 60 * 1000;

  const ui = {
    view: "dashboard",
    model: null,
    schemaMissing: false,
    error: "",
    calendar: null,
    selectedDay: "",
    reportMonth: "",
    assetQuery: "",
    category: "ทั้งหมด",
    orderFilter: "open",
    assetId: "",
    orderId: "",
    ready: false
  };

  function logic() { return window.PmLogic; }
  function app() { return window.HotelApp || {}; }
  function $(id) { return document.getElementById(id); }
  function esc(value) {
    if (app().esc) return app().esc(value);
    return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }
  function today() {
    return logic().bangkokDate(new Date().toISOString());
  }
  function formatDate(value) {
    if (!value) return "—";
    if (app().formatDate) return app().formatDate(value);
    return String(value).slice(0, 10);
  }
  function formatStamp(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return formatDate(value);
    return new Intl.DateTimeFormat("th-TH", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Bangkok" }).format(date);
  }
  function floorText(floor) {
    if (floor == null || floor === "") return "";
    if (app().floorLabel) return app().floorLabel(floor);
    return Number(floor) < 0 ? `ชั้นใต้ดิน ${Math.abs(Number(floor))}` : `ชั้น ${floor}`;
  }
  function place(asset) {
    if (!asset) return "—";
    return [asset.building, floorText(asset.floor), asset.location_detail].filter(Boolean).join(" · ");
  }
  function toast(message) { if (app().showToast) app().showToast(message); }
  function manager() { return !!app().isManager?.(); }
  function userId() { return app().user?.id || null; }
  function human(err) {
    const blob = `${err?.code || ""} ${err?.message || err || ""}`;
    if (/PGRST205|PGRST202|42P01|schema cache|Could not find the function|pm_assets/i.test(blob)) return "";
    if (/pm-photos|Bucket not found|NoSuchBucket/i.test(blob)) return "ยังไม่มีที่เก็บรูป pm-photos ให้รันไฟล์ migration ของบำรุงรักษา";
    if (app().thaiError) return app().thaiError(err);
    return err?.message || "เกิดข้อผิดพลาด";
  }
  function missingSchema(err) {
    const blob = `${err?.code || ""} ${err?.message || ""}`;
    return /PGRST205|PGRST202|42P01|schema cache|Could not find the function|does not exist|pm_assets/i.test(blob);
  }
  function fail(error) {
    const err = new Error(error?.message || "เกิดข้อผิดพลาด");
    err.code = error?.code || "";
    err.details = error?.details || "";
    throw err;
  }
  function mustImage(file) {
    const type = app().imageContentType ? app().imageContentType(file) : (file.type || "");
    if (!type) throw new Error("กรุณาเลือกไฟล์รูปภาพ (JPEG, PNG, WebP หรือ HEIC)");
    const max = app().MAX_PHOTO_BYTES || 10 * 1024 * 1024;
    if (file.size > max) throw new Error("รูปภาพต้องมีขนาดไม่เกิน 10 MB");
    return type;
  }
  function safeName(name) {
    return String(name || "photo").replace(/[^a-zA-Z0-9._-]/g, "_") || "photo";
  }
  function freqText(plan) {
    if (!plan) return "";
    if (plan.frequency === "days") return `ทุก ${plan.interval_days} วัน`;
    return FREQ_LABEL[plan.frequency] || plan.frequency;
  }
  function assetById(id) { return (ui.model?.assets || []).find(asset => asset.id === id) || null; }
  function planById(id) { return (ui.model?.plans || []).find(plan => plan.id === id) || null; }
  function orderById(id) { return (ui.model?.orders || []).find(order => order.id === id) || null; }
  function openOrder(planId) {
    return (ui.model?.orders || []).find(order => order.plan_id === planId && OPEN.has(order.status)) || null;
  }
  function sampleCount() { return (ui.model?.assets || []).filter(asset => asset.is_sample).length; }
  function kindOf(dateStr) { return logic().dueKind(dateStr, today()); }
  function badge(kind, text) { return `<span class="pm-badge ${esc(kind)}">${esc(text)}</span>`; }
  function sampleBadge(row) { return row?.is_sample ? ` ${badge("sample", "ตัวอย่าง")}` : ""; }

  function fixtureRequested() {
    const host = location.hostname;
    const local = host === "localhost" || host === "127.0.0.1";
    return local && new URLSearchParams(location.search).get("pmFixture") === "1";
  }

  function publicTokenFromHash() {
    const match = /^#asset\/([0-9a-fA-F-]{36})$/.exec(location.hash || "");
    return match ? match[1] : "";
  }

  function publicUrl(token) {
    const url = new URL(location.href);
    url.searchParams.delete("pmFixture");
    if (![...url.searchParams.keys()].length) url.search = "";
    url.hash = `asset/${token}`;
    return url.toString();
  }

  function clone(value) { return JSON.parse(JSON.stringify(value)); }

  function seedMemory() {
    const day = today();
    const monthStart = `${day.slice(0, 7)}-01`;
    const completedDay = monthStart > logic().addDays(day, -7) ? monthStart : logic().addDays(day, -7);
    const labels = {
      ac: ["ปิดเครื่องและปลดเบรกเกอร์", "ถอดแผ่นกรอง", "ล้างและผึ่งให้แห้ง", "ใส่กลับและเปิดทดสอบลม"],
      fire: ["เข็มความดันอยู่ในโซนเขียว", "ซีลและสลักไม่ชำรุด", "ป้ายและทางเข้าไม่ถูกบัง"],
      gen: ["ตรวจระดับน้ำมันและน้ำ", "สตาร์ททดสอบ 10 นาที", "บันทึกแรงดัน", "ปิดเครื่องและตรวจการรั่ว"],
      pool: ["ตรวจตะแกรงดักผม", "ฟังเสียงลูกปืน", "ตรวจแรงดันเกจ", "เช็ดคราบและตรวจรั่ว"]
    };
    const note = "ข้อมูลตัวอย่าง — ลบได้จากปุ่ม «ลบข้อมูลตัวอย่าง» ในหน้าบำรุงรักษา";
    const assets = [
      { id: "a1111111-1111-4111-8111-111111111111", name: "แผ่นกรองแอร์โถงชั้น 2", building: "อาคาร A", floor: 2, location_detail: "โถงต้อนรับ", category: "ปรับอากาศ", notes: note, photo_path: "", public_token: "a1111111-1111-4111-8111-1111111111aa", is_sample: true },
      { id: "a2222222-2222-4222-8222-222222222222", name: "ถังดับเพลิงทางหนีไฟชั้น 1", building: "อาคาร A", floor: 1, location_detail: "ทางหนีไฟฝั่งตะวันออก", category: "ความปลอดภัย", notes: note, photo_path: "", public_token: "a2222222-2222-4222-8222-2222222222bb", is_sample: true },
      { id: "a3333333-3333-4333-8333-333333333333", name: "เครื่องกำเนิดไฟฟ้า", building: "อาคารบริการ", floor: 1, location_detail: "ห้องเครื่อง", category: "ไฟฟ้า", notes: note, photo_path: "", public_token: "a3333333-3333-4333-8333-3333333333cc", is_sample: true },
      { id: "a4444444-4444-4444-8444-444444444444", name: "ปั๊มสระว่ายน้ำ", building: "สระว่ายน้ำ", floor: 1, location_detail: "ห้องปั๊ม", category: "สระว่ายน้ำ", notes: note, photo_path: "", public_token: "a4444444-4444-4444-8444-4444444444dd", is_sample: true }
    ];
    const plans = [
      { id: "b1111111-1111-4111-8111-111111111111", asset_id: assets[0].id, task_name: "ล้างแผ่นกรองแอร์", checklist: labels.ac, frequency: "weekly", interval_days: null, next_due_date: day, active: true, is_sample: true },
      { id: "b2222222-2222-4222-8222-222222222222", asset_id: assets[1].id, task_name: "ตรวจถังดับเพลิง", checklist: labels.fire, frequency: "monthly", interval_days: null, next_due_date: logic().addDays(day, -1), active: true, is_sample: true },
      { id: "b3333333-3333-4333-8333-333333333333", asset_id: assets[2].id, task_name: "ทดสอบเครื่องปั่นไฟ", checklist: labels.gen, frequency: "quarterly", interval_days: null, next_due_date: logic().addDays(day, 12), active: true, is_sample: true },
      { id: "b4444444-4444-4444-8444-444444444444", asset_id: assets[3].id, task_name: "บำรุงปั๊มสระ", checklist: labels.pool, frequency: "days", interval_days: 30, next_due_date: logic().addDays(day, 3), active: true, is_sample: true }
    ];
    const orders = [
      {
        id: "c2222222-2222-4222-8222-222222222222",
        asset_id: assets[1].id,
        plan_id: plans[1].id,
        kind: "pm",
        title: "ตรวจถังดับเพลิง",
        checklist: labels.fire.map(label => ({ label, done: false })),
        status: "รอดำเนินการ",
        due_date: logic().addDays(day, -1),
        notes: "",
        reporter_name: "",
        reporter_contact: "",
        completed_at: null,
        completed_by: null,
        is_sample: true,
        created_at: new Date().toISOString()
      },
      {
        id: "c1111111-1111-4111-8111-111111111111",
        asset_id: assets[0].id,
        plan_id: plans[0].id,
        kind: "pm",
        title: "ล้างแผ่นกรองแอร์",
        checklist: labels.ac.map(label => ({ label, done: true })),
        status: "เสร็จสิ้น",
        due_date: completedDay,
        notes: "ข้อมูลตัวอย่างของงานที่ปิดแล้ว",
        reporter_name: "",
        reporter_contact: "",
        completed_at: `${completedDay}T02:00:00.000Z`,
        completed_by: null,
        is_sample: true,
        created_at: `${completedDay}T02:00:00.000Z`
      }
    ];
    return {
      assets,
      plans,
      orders,
      photos: [],
      settings: { id: 1, enabled: false, channel: "none", destination: "", note: "ยังไม่ส่งข้อความจริง เปิดคิวแล้วเลือกช่องทางได้โดยไม่ต้องใส่โทเคน" },
      outbox: []
    };
  }

  function createMemoryStore() {
    const db = seedMemory();
    function enqueue(event, order, summary) {
      const cfg = db.settings;
      if (!cfg.enabled || cfg.channel === "none") return;
      db.outbox.unshift({
        id: crypto.randomUUID(),
        work_order_id: order?.id || null,
        event,
        channel: cfg.channel,
        destination: cfg.destination || "",
        summary: String(summary || "").slice(0, 500),
        status: "pending",
        created_at: new Date().toISOString()
      });
    }
    return {
      mode: "memory",
      async load() { return clone(db); },
      async saveAsset(input) {
        const row = {
          name: input.name.trim(),
          building: input.building.trim(),
          floor: input.floor,
          location_detail: input.location_detail.trim(),
          category: input.category.trim() || "ทั่วไป",
          notes: input.notes.trim()
        };
        if (!input.id) {
          const asset = { ...row, id: crypto.randomUUID(), photo_path: "", public_token: crypto.randomUUID(), is_sample: false };
          if (input.file) asset.photo_path = await readFile(input.file);
          db.assets.push(asset);
          return { id: asset.id, public_token: asset.public_token };
        }
        const asset = db.assets.find(item => item.id === input.id);
        if (!asset) throw new Error("ไม่พบทรัพย์สิน");
        Object.assign(asset, row);
        if (input.file) asset.photo_path = await readFile(input.file);
        return { id: asset.id, public_token: asset.public_token };
      },
      async deleteAsset(id) {
        const orderIds = new Set(db.orders.filter(order => order.asset_id === id).map(order => order.id));
        db.assets = db.assets.filter(asset => asset.id !== id);
        db.plans = db.plans.filter(plan => plan.asset_id !== id);
        db.orders = db.orders.filter(order => order.asset_id !== id);
        db.photos = db.photos.filter(photo => !orderIds.has(photo.work_order_id));
      },
      async savePlan(input) {
        const row = {
          asset_id: input.asset_id,
          task_name: input.task_name.trim(),
          checklist: input.checklist,
          frequency: input.frequency,
          interval_days: input.frequency === "days" ? input.interval_days : null,
          next_due_date: input.next_due_date,
          active: input.active !== false
        };
        if (!input.id) {
          const plan = { ...row, id: crypto.randomUUID(), is_sample: false };
          db.plans.push(plan);
          return plan;
        }
        const plan = db.plans.find(item => item.id === input.id);
        if (!plan) throw new Error("ไม่พบแผน");
        Object.assign(plan, row);
        return plan;
      },
      async deletePlan(id) {
        db.plans = db.plans.filter(plan => plan.id !== id);
        db.orders.forEach(order => { if (order.plan_id === id) order.plan_id = null; });
      },
      async insertOrder(input) {
        if (input.kind === "pm") {
          const plan = db.plans.find(item => item.id === input.plan_id);
          const due = String(input.due_date || "").slice(0, 10);
          if (!plan || !plan.active || plan.asset_id !== input.asset_id || String(plan.next_due_date).slice(0, 10) !== due || due > today()) {
            const rejected = new Error("สร้างใบงานได้เฉพาะแผนที่ถึงกำหนด");
            rejected.code = "42501";
            throw rejected;
          }
          if (db.orders.some(order => order.plan_id === input.plan_id && order.kind === "pm" && OPEN.has(order.status))) {
            const err = new Error("duplicate");
            err.code = "23505";
            throw err;
          }
        }
        const order = {
          id: crypto.randomUUID(),
          asset_id: input.asset_id,
          plan_id: input.plan_id || null,
          kind: input.kind,
          title: input.title,
          checklist: input.checklist || [],
          status: input.status || "รอดำเนินการ",
          due_date: input.due_date || null,
          notes: input.notes || "",
          reporter_name: input.reporter_name || "",
          reporter_contact: input.reporter_contact || "",
          completed_at: null,
          completed_by: null,
          is_sample: !!input.is_sample,
          created_at: new Date().toISOString()
        };
        db.orders.unshift(order);
        if (order.kind === "pm") enqueue("pm_due", order, order.title);
        if (order.kind === "repair") enqueue("repair_request", order, order.title);
        return order;
      },
      async updateOrder(id, patch) {
        const order = db.orders.find(item => item.id === id);
        if (!order) throw new Error("ไม่พบใบงาน");
        if (order.status === "เสร็จสิ้น" || order.status === "ยกเลิก") throw new Error("งานนี้ปิดแล้ว");
        const previous = order.status;
        order.checklist = patch.checklist || order.checklist;
        order.notes = patch.notes ?? order.notes;
        order.status = patch.status || order.status;
        if (order.status === "เสร็จสิ้น") {
          order.completed_at = new Date().toISOString();
          order.completed_by = userId();
        }
        if (previous !== "ยกเลิก" && previous !== "เสร็จสิ้น" && order.status === "เสร็จสิ้น" && order.kind === "pm" && order.plan_id) {
          const plan = db.plans.find(item => item.id === order.plan_id);
          if (plan) plan.next_due_date = logic().nextDue(today(), plan.frequency, plan.interval_days);
          enqueue("completed", order, order.title);
        }
        if (previous !== "ยกเลิก" && order.status === "ยกเลิก" && order.kind === "pm" && order.plan_id) {
          const plan = db.plans.find(item => item.id === order.plan_id);
          if (plan && plan.next_due_date <= today()) {
            plan.next_due_date = logic().advanceUntilFuture(plan.next_due_date, plan.frequency, plan.interval_days, today());
          }
          enqueue("cancelled", order, order.title);
        }
        return order;
      },
      async uploadOrderPhoto(orderId, file) {
        const url = await readFile(file);
        const photo = { id: crypto.randomUUID(), work_order_id: orderId, storage_path: url, file_name: file.name, content_type: file.type, url, created_at: new Date().toISOString() };
        db.photos.push(photo);
        return photo;
      },
      async signedUrl(path) {
        if (!path) return "";
        if (String(path).startsWith("data:") || String(path).startsWith("blob:")) return path;
        const photo = db.photos.find(item => item.storage_path === path);
        return photo?.url || "";
      },
      async saveSettings(input) {
        Object.assign(db.settings, {
          enabled: !!input.enabled,
          channel: input.channel,
          destination: input.destination.trim(),
          note: input.note.trim()
        });
      },
      async deleteSamples() {
        const ids = new Set(db.assets.filter(asset => asset.is_sample).map(asset => asset.id));
        const orderIds = new Set(db.orders.filter(order => ids.has(order.asset_id)).map(order => order.id));
        db.assets = db.assets.filter(asset => !asset.is_sample);
        db.plans = db.plans.filter(plan => !ids.has(plan.asset_id));
        db.orders = db.orders.filter(order => !ids.has(order.asset_id));
        db.photos = db.photos.filter(photo => !orderIds.has(photo.work_order_id));
      },
      async publicLookup(token) {
        const asset = db.assets.find(item => item.public_token === token);
        if (!asset) return { found: false };
        const history = db.orders.filter(order => order.asset_id === asset.id).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 15).map(order => ({
          title: order.title,
          kind: order.kind,
          status: order.status,
          due_date: order.due_date,
          completed_at: order.completed_at,
          created_at: order.created_at
        }));
        return { found: true, name: asset.name, building: asset.building, floor: asset.floor, location_detail: asset.location_detail, category: asset.category, is_sample: asset.is_sample, history };
      },
      async publicReport(token, input) {
        // fixture/ออฟไลน์: ไม่มีเซิร์ฟเวอร์ที่ต้องป้องกัน และไม่ไปถึง Supabase
        const asset = db.assets.find(item => item.public_token === token);
        if (!asset) throw new Error("ไม่พบอุปกรณ์จาก QR นี้");
        const name = input.reporter_name.trim().slice(0, 80);
        const contact = input.reporter_contact.trim().slice(0, 40);
        const detail = input.detail.trim().slice(0, 2000);
        if (!name) throw new Error("กรุณากรอกชื่อผู้แจ้ง");
        if (detail.length < 3) throw new Error("กรุณาระบุอาการอย่างน้อย 3 ตัวอักษร");
        const openRepairs = db.orders.filter(order => order.asset_id === asset.id && order.kind === "repair" && OPEN.has(order.status)).length;
        if (openRepairs >= 8) throw new Error("มีคำแจ้งซ่อมของอุปกรณ์นี้ค้างอยู่หลายรายการแล้ว กรุณาติดต่อแผนกช่าง");
        const order = {
          id: crypto.randomUUID(),
          asset_id: asset.id,
          plan_id: null,
          kind: "repair",
          title: detail.replace(/\s+/g, " ").slice(0, 80),
          checklist: [],
          status: "รอดำเนินการ",
          due_date: today(),
          notes: detail,
          reporter_name: name,
          reporter_contact: contact,
          completed_at: null,
          completed_by: null,
          is_sample: !!asset.is_sample,
          created_at: new Date().toISOString()
        };
        db.orders.unshift(order);
        enqueue("repair_request", order, order.title);
        return { ok: true, id: order.id };
      },
      async ping() {
        db.outbox.unshift({
          id: crypto.randomUUID(),
          work_order_id: null,
          event: "test",
          channel: db.settings.channel,
          destination: db.settings.destination,
          summary: "ทดสอบคิวแจ้งเตือนจากหน้าตั้งค่า",
          status: "pending",
          created_at: new Date().toISOString()
        });
      }
    };
  }

  function readFile(file) {
    mustImage(file);
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("อ่านรูปไม่สำเร็จ"));
      reader.readAsDataURL(file);
    });
  }

  function createSupabaseStore() {
    const client = () => {
      const value = app().client;
      if (!value) throw new Error("ระบบยังไม่พร้อม");
      return value;
    };
    return {
      mode: "supabase",
      async load() {
        const db = client();
        const pageSize = 1000;
        async function fetchAll(build) {
          const rows = [];
          for (let from = 0; ; from += pageSize) {
            const { data, error } = await build().range(from, from + pageSize - 1);
            if (error) fail(error);
            const batch = data || [];
            rows.push(...batch);
            if (batch.length < pageSize) return rows;
          }
        }
        const [assets, plans, orders, photos, settings, outbox] = await Promise.all([
          fetchAll(() => db.from("pm_assets").select("id,name,building,floor,location_detail,category,notes,photo_path,public_token,is_sample,created_at").order("name").order("id")),
          fetchAll(() => db.from("pm_plans").select("id,asset_id,task_name,checklist,frequency,interval_days,next_due_date,active,is_sample").order("next_due_date").order("id")),
          fetchAll(() => db.from("pm_work_orders").select("id,asset_id,plan_id,kind,title,checklist,status,due_date,notes,reporter_name,reporter_contact,completed_at,completed_by,is_sample,created_at").order("created_at", { ascending: false }).order("id", { ascending: false })),
          fetchAll(() => db.from("pm_photos").select("id,work_order_id,storage_path,file_name,content_type,created_at").order("created_at").order("id")),
          db.from("pm_notification_settings").select("id,enabled,channel,destination,note").eq("id", 1).maybeSingle(),
          db.from("pm_notification_outbox").select("id,work_order_id,event,channel,destination,summary,status,created_at").order("created_at", { ascending: false }).limit(30)
        ]);
        const error = [settings, outbox].map(result => result.error).find(Boolean);
        if (error) fail(error);
        return {
          assets,
          plans,
          orders,
          photos,
          settings: settings.data || { id: 1, enabled: false, channel: "none", destination: "", note: "" },
          outbox: outbox.data || []
        };
      },
      async saveAsset(input) {
        const row = {
          name: input.name.trim(),
          building: input.building.trim(),
          floor: input.floor,
          location_detail: input.location_detail.trim(),
          category: input.category.trim() || "ทั่วไป",
          notes: input.notes.trim()
        };
        const db = client();
        if (!input.id) {
          row.created_by = userId();
          row.is_sample = false;
          const { data, error } = await db.from("pm_assets").insert(row).select("id,public_token").single();
          if (error) fail(error);
          if (input.file) await uploadAssetPhoto(data.id, input.file, "");
          return data;
        }
        const { error } = await db.from("pm_assets").update(row).eq("id", input.id);
        if (error) fail(error);
        if (input.file) await uploadAssetPhoto(input.id, input.file, input.previousPhoto || "");
        return { id: input.id };
      },
      async deleteAsset(id) {
        await removeStoredPaths(pathsForAsset(id));
        const { error } = await client().from("pm_assets").delete().eq("id", id).select("id");
        if (error) fail(error);
      },
      async savePlan(input) {
        const row = {
          asset_id: input.asset_id,
          task_name: input.task_name.trim(),
          checklist: input.checklist,
          frequency: input.frequency,
          interval_days: input.frequency === "days" ? input.interval_days : null,
          next_due_date: input.next_due_date,
          active: input.active !== false
        };
        const db = client();
        if (!input.id) {
          row.is_sample = false;
          const { data, error } = await db.from("pm_plans").insert(row).select("id").single();
          if (error) fail(error);
          return data;
        }
        const { error } = await db.from("pm_plans").update(row).eq("id", input.id);
        if (error) fail(error);
        return { id: input.id };
      },
      async deletePlan(id) {
        const { error } = await client().from("pm_plans").delete().eq("id", id);
        if (error) fail(error);
      },
      async insertOrder(input) {
        const row = {
          asset_id: input.asset_id,
          plan_id: input.plan_id,
          kind: "pm",
          title: input.title,
          checklist: input.checklist || [],
          status: "รอดำเนินการ",
          due_date: input.due_date,
          notes: "",
          reporter_name: "",
          reporter_contact: "",
          is_sample: !!input.is_sample
        };
        const { data, error } = await client().from("pm_work_orders").insert(row).select("id").single();
        if (error) fail(error);
        return data;
      },
      async updateOrder(id, patch) {
        const row = {
          checklist: patch.checklist,
          status: patch.status,
          notes: patch.notes || "",
          completed_at: patch.status === "เสร็จสิ้น" ? new Date().toISOString() : null,
          completed_by: patch.status === "เสร็จสิ้น" ? userId() : null
        };
        const { data, error } = await client().from("pm_work_orders").update(row).eq("id", id).select("id");
        if (error) fail(error);
        if (!data?.length) throw new Error("บันทึกไม่สำเร็จ อาจไม่มีสิทธิ์หรือใบงานถูกปิดแล้ว");
        return data[0];
      },
      async uploadOrderPhoto(orderId, file) {
        const contentType = mustImage(file);
        const path = `orders/${orderId}/${crypto.randomUUID()}-${safeName(file.name)}`;
        const db = client();
        const uploaded = await db.storage.from("pm-photos").upload(path, file, { contentType, upsert: false });
        if (uploaded.error) fail(uploaded.error);
        const inserted = await db.from("pm_photos").insert({
          work_order_id: orderId,
          storage_path: path,
          file_name: file.name,
          content_type: contentType,
          file_size_bytes: file.size,
          uploaded_by: userId()
        });
        if (inserted.error) {
          await db.storage.from("pm-photos").remove([path]);
          fail(inserted.error);
        }
      },
      async signedUrl(path) {
        if (!path) return "";
        const { data, error } = await client().storage.from("pm-photos").createSignedUrl(path, 3600);
        if (error || !data?.signedUrl) return "";
        return data.signedUrl;
      },
      async saveSettings(input) {
        const { data, error } = await client().from("pm_notification_settings").update({
          enabled: !!input.enabled,
          channel: input.channel,
          destination: input.destination.trim(),
          note: input.note.trim()
        }).eq("id", 1).select("id");
        if (error) fail(error);
        if (!data?.length) throw new Error("ยังไม่มีแถวตั้งค่า ให้รันไฟล์ migration");
      },
      async deleteSamples() {
        const ids = (ui.model?.assets || []).filter(asset => asset.is_sample).map(asset => asset.id);
        const paths = ids.flatMap(id => pathsForAsset(id));
        await removeStoredPaths(paths);
        if (!ids.length) return;
        const { error } = await client().from("pm_assets").delete().in("id", ids);
        if (error) fail(error);
      },
      async publicLookup(token) {
        const { data, error } = await client().rpc("pm_public_lookup", { token });
        if (error) fail(error);
        return data || { found: false };
      },
      async publicReport(token, input) {
        const captchaToken = String(input.captcha_token || "");
        if (!captchaToken) throw new Error("กรุณายืนยันว่าเป็นคนจริง");
        const ipHash = await ipHashForReport();
        // ตรวจสอบกับ Cloudflare ฝั่งเซิร์ฟเวอร์ก่อนถึงจะอนุญาตให้ insert
        await verifyCaptcha(captchaToken);
        const { data, error } = await client().rpc("pm_public_report", {
          token,
          reporter_name: input.reporter_name,
          reporter_contact: input.reporter_contact,
          detail: input.detail,
          p_ip_hash: ipHash,
          captcha_token: captchaToken
        });
        if (error) fail(error);
        return data || { ok: true };
      },
      async ping() {
        const { error } = await client().rpc("pm_notification_ping");
        if (error) fail(error);
      }
    };

    function pathsForAsset(id) {
      const asset = (ui.model?.assets || []).find(item => item.id === id);
      const orderIds = new Set((ui.model?.orders || []).filter(order => order.asset_id === id).map(order => order.id));
      const paths = (ui.model?.photos || []).filter(photo => orderIds.has(photo.work_order_id)).map(photo => photo.storage_path);
      if (asset?.photo_path) paths.push(asset.photo_path);
      return paths.filter(Boolean);
    }
    async function removeStoredPaths(paths) {
      if (!paths.length) return;
      const { error } = await client().storage.from("pm-photos").remove(paths);
      if (error) fail(error);
    }
    async function uploadAssetPhoto(assetId, file, previousPath) {
      const contentType = mustImage(file);
      const path = `assets/${assetId}/${crypto.randomUUID()}-${safeName(file.name)}`;
      const db = client();
      const uploaded = await db.storage.from("pm-photos").upload(path, file, { contentType, upsert: false });
      if (uploaded.error) fail(uploaded.error);
      const updated = await db.from("pm_assets").update({ photo_path: path }).eq("id", assetId).select("id");
      if (updated.error || !updated.data?.length) {
        await db.storage.from("pm-photos").remove([path]);
        if (updated.error) fail(updated.error);
        throw new Error("บันทึกรูปทรัพย์สินไม่สำเร็จ");
      }
      if (previousPath) await db.storage.from("pm-photos").remove([previousPath]);
    }
  }

  let store = null;
  function currentStore() {
    if (!store) store = fixtureRequested() ? createMemoryStore() : createSupabaseStore();
    return store;
  }

  async function ensureDueOrders() {
    const model = ui.model;
    if (!model) return false;
    const openIds = logic().openPmPlanIds(model.orders);
    const day = today();
    let created = false;
    for (const plan of model.plans) {
      if (!plan.active) continue;
      if (String(plan.next_due_date).slice(0, 10) > day) continue;
      if (openIds.has(plan.id)) continue;
      try {
        await currentStore().insertOrder({
          asset_id: plan.asset_id,
          plan_id: plan.id,
          kind: "pm",
          title: plan.task_name,
          checklist: logic().checklistLabels(plan.checklist).map(label => ({ label, done: false })),
          due_date: String(plan.next_due_date).slice(0, 10),
          is_sample: !!plan.is_sample
        });
        created = true;
        openIds.add(plan.id);
      } catch (err) {
        const code = String(err?.code || "");
        const message = `${err?.message || ""} ${err?.details || ""}`;
        const policyRejected = /row-level security|สร้างใบงานได้เฉพาะแผนที่ถึงกำหนด/i.test(message);
        if (code !== "23505" && !policyRejected) throw err;
      }
    }
    return created;
  }

  function setupHtml() {
    return `<div class="banner err"><strong>ยังไม่ได้สร้างตารางบำรุงรักษาใน Supabase</strong><p>เปิด SQL Editor ของโปรเจกต์เดิม แล้วรันไฟล์ <code>supabase/migrations/20261217150000_preventive_maintenance.sql</code> หนึ่งครั้ง ไม่ต้องเพิ่ม env หรือฐานข้อมูลใหม่</p><p>หน้ารายการห้อง ปฏิทินงาน และรายงานเดิมยังใช้ได้ตามปกติ</p><button type="button" class="btn" data-pm="reload">ลองใหม่</button></div>`;
  }

  function groupedPlans() {
    const day = today();
    const limit = logic().addDays(day, 14);
    const groups = { overdue: [], today: [], upcoming: [] };
    (ui.model?.plans || []).filter(plan => plan.active).forEach(plan => {
      const kind = kindOf(plan.next_due_date);
      if (kind === "upcoming" && String(plan.next_due_date).slice(0, 10) > limit) return;
      groups[kind].push(plan);
    });
    Object.values(groups).forEach(list => list.sort((a, b) => String(a.next_due_date).localeCompare(String(b.next_due_date))));
    return groups;
  }

  function planCard(plan) {
    const asset = assetById(plan.asset_id);
    const kind = kindOf(plan.next_due_date);
    const order = openOrder(plan.id);
    return `<button type="button" class="pm-card ${kind}" data-pm="open-plan" data-id="${esc(plan.id)}"><div class="pm-row"><h3>${esc(plan.task_name)}</h3>${badge(kind, kind === "overdue" ? "เกินกำหนด" : kind === "today" ? "วันนี้" : "กำลังจะถึง")}</div><p>${esc(asset?.name || "ไม่พบทรัพย์สิน")}${sampleBadge(asset)}</p><p class="muted">${esc(place(asset))} · ${esc(freqText(plan))}</p><p class="muted">ครบกำหนด ${esc(formatDate(plan.next_due_date))}${order ? " · มีใบงานเปิดอยู่" : ""}</p></button>`;
  }

  function renderDashboard() {
    const groups = groupedPlans();
    const repairs = (ui.model.orders || []).filter(order => order.kind === "repair" && OPEN.has(order.status)).length;
    const block = (title, items, empty) => `<section class="section"><h2>${esc(title)}</h2>${items.length ? `<div class="pm-list">${items.map(planCard).join("")}</div>` : `<div class="empty">${esc(empty)}</div>`}</section>`;
    const samples = sampleCount();
    return `<section class="summary"><div class="metric"><div class="metric-label">เกินกำหนด</div><div class="metric-value" style="color:var(--red)">${groups.overdue.length}</div></div><div class="metric"><div class="metric-label">ถึงวันนี้</div><div class="metric-value" style="color:var(--orange)">${groups.today.length}</div></div><div class="metric"><div class="metric-label">ภายใน 14 วัน</div><div class="metric-value">${groups.upcoming.length}</div></div><div class="metric"><div class="metric-label">แจ้งซ่อมที่ยังไม่ปิด</div><div class="metric-value">${repairs}</div></div></section>${samples && manager() ? `<div class="banner info">มีข้อมูลตัวอย่าง ${samples} รายการ (แอร์ ถังดับเพลิง เครื่องปั่นไฟ ปั๊มสระ) <button type="button" class="btn secondary" data-pm="delete-samples">ลบข้อมูลตัวอย่าง</button></div>` : ""}${block("เกินกำหนด", groups.overdue, "ไม่มีงานเกินกำหนด")}${block("ถึงวันนี้", groups.today, "วันนี้ไม่มีแผนครบกำหนด")}${block("ภายใน 14 วัน", groups.upcoming, "ไม่มีแผนในช่วง 14 วันข้างหน้า")}`;
  }

  function monthTitle(date) {
    return new Intl.DateTimeFormat("th-TH", { month: "long", year: "numeric" }).format(date);
  }

  function renderCalendar() {
    if (!ui.calendar) ui.calendar = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const year = ui.calendar.getFullYear();
    const month = ui.calendar.getMonth();
    const days = new Date(year, month + 1, 0).getDate();
    const start = new Date(year, month, 1).getDay();
    const names = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัสบดี", "ศุกร์", "เสาร์"];
    const events = [];
    (ui.model.plans || []).filter(plan => plan.active).forEach(plan => {
      const due = String(plan.next_due_date).slice(0, 10);
      events.push({ date: due, kind: kindOf(due), text: `${assetById(plan.asset_id)?.name || ""} · ${plan.task_name}`, planId: plan.id });
    });
    (ui.model.orders || []).filter(order => order.status === "เสร็จสิ้น").forEach(order => {
      const done = logic().bangkokDate(order.completed_at);
      events.push({ date: done, kind: "done", text: `เสร็จ · ${order.title}`, planId: order.plan_id || "", orderId: order.id });
    });
    let html = names.map(name => `<div class="weekday">${name}</div>`).join("");
    for (let i = 0; i < start; i += 1) html += '<div class="day blank"></div>';
    for (let day = 1; day <= days; day += 1) {
      const key = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const mine = events.filter(event => event.date === key);
      html += `<div class="day"><button type="button" class="link-btn day-number" data-pm="pick-day" data-date="${key}">${day}</button>${mine.length ? mine.map(event => `<div class="event ${event.kind === "overdue" ? "repair" : event.kind === "today" ? "urgent" : event.kind === "done" ? "clean" : ""}">${esc(event.text)}</div>`).join("") : '<div class="no-events">—</div>'}</div>`;
    }
    const selected = ui.selectedDay || today();
    const picked = events.filter(event => event.date === selected);
    return `<div class="pm-cal"><div class="calendar-toolbar"><div class="month-label">${esc(monthTitle(ui.calendar))}</div><button class="btn secondary" type="button" data-pm="prev-month">‹ เดือนก่อน</button><button class="btn secondary" type="button" data-pm="next-month">เดือนถัดไป ›</button><button class="btn secondary wide" type="button" data-pm="this-month">เดือนนี้</button></div><div class="calendar-scroll"><div class="calendar">${html}</div></div><div class="pm-day-list"><h2>วันที่ ${esc(formatDate(selected))}</h2>${picked.length ? `<div class="pm-list">${picked.map(event => `<button type="button" class="pm-card ${event.kind}" data-pm="${event.orderId && event.kind === "done" ? "open-order" : "open-plan"}" data-id="${esc(event.orderId && event.kind === "done" ? event.orderId : event.planId)}"><strong>${esc(event.text)}</strong><div class="muted">${esc(KIND_WORD[event.kind] || "")}</div></button>`).join("")}</div>` : '<div class="empty">ไม่มีรายการในวันนี้</div>'}</div></div>`;
  }

  const KIND_WORD = { overdue: "เกินกำหนด", today: "ถึงวันนี้", upcoming: "กำลังจะถึง", done: "ปิดงานแล้ว" };

  function assetCards() {
    const query = ui.assetQuery.trim().toLowerCase();
    const list = (ui.model.assets || []).filter(asset => {
      const planNames = (ui.model.plans || []).filter(plan => plan.asset_id === asset.id).map(plan => plan.task_name).join(" ");
      const blob = `${asset.name} ${asset.building} ${asset.location_detail} ${asset.category} ${planNames}`.toLowerCase();
      return (!query || blob.includes(query)) && (ui.category === "ทั้งหมด" || asset.category === ui.category);
    });
    if (!list.length) return '<div class="empty">ไม่พบทรัพย์สิน</div>';
    return list.map(asset => {
      const next = (ui.model.plans || []).filter(plan => plan.asset_id === asset.id && plan.active).sort((a, b) => String(a.next_due_date).localeCompare(String(b.next_due_date)))[0];
      const kind = next ? kindOf(next.next_due_date) : "upcoming";
      return `<button type="button" class="pm-card ${next ? kind : ""}" data-pm="open-asset" data-id="${esc(asset.id)}">${asset.photo_path ? `<div data-photo-path="${esc(asset.photo_path)}"></div>` : ""}<div class="pm-row"><h3>${esc(asset.name)}</h3>${sampleBadge(asset)}</div><p class="muted">${esc(asset.category)} · ${esc(place(asset))}</p><p>${next ? `${badge(kind, formatDate(next.next_due_date))} ${esc(next.task_name)}` : '<span class="muted">ยังไม่มีแผน</span>'}</p></button>`;
    }).join("");
  }

  function renderAssets() {
    const categories = ["ทั้งหมด", ...new Set([...(ui.model.assets || []).map(asset => asset.category), ...CATEGORIES])];
    return `<div class="pm-filters"><input class="search" id="pmSearch" placeholder="ค้นหาชื่อ สถานที่ หรือแผน" value="${esc(ui.assetQuery)}">${manager() ? '<button type="button" class="btn" data-pm="new-asset">＋ เพิ่มทรัพย์สิน</button>' : ""}</div><div class="pm-filters" id="pmCategories">${categories.map(category => `<button type="button" class="pm-tab ${category === ui.category ? "active" : ""}" data-pm="category" data-id="${esc(category)}">${esc(category)}</button>`).join("")}</div><div class="pm-grid" id="pmAssetGrid">${assetCards()}</div>`;
  }

  function renderAsset() {
    const asset = assetById(ui.assetId);
    if (!asset) return '<div class="empty">ไม่พบทรัพย์สิน</div>';
    const plans = (ui.model.plans || []).filter(plan => plan.asset_id === asset.id);
    const orders = (ui.model.orders || []).filter(order => order.asset_id === asset.id);
    return `<button type="button" class="link-btn" data-pm="back-assets">← ทรัพย์สินทั้งหมด</button><article class="pm-card"><div class="pm-row"><h2>${esc(asset.name)}${sampleBadge(asset)}</h2></div>${asset.photo_path ? `<div data-photo-path="${esc(asset.photo_path)}"></div>` : ""}<p>${esc(asset.category)}</p><p class="muted">${esc(place(asset))}</p>${asset.notes ? `<p>${esc(asset.notes)}</p>` : ""}<div class="actions"><button type="button" class="btn" data-pm="show-qr" data-id="${esc(asset.id)}">QR แจ้งซ่อม</button>${manager() ? `<button type="button" class="btn secondary" data-pm="edit-asset" data-id="${esc(asset.id)}">แก้ไข</button><button type="button" class="btn secondary" data-pm="new-plan" data-id="${esc(asset.id)}">＋ เพิ่มแผน</button><button type="button" class="btn secondary" data-pm="delete-asset" data-id="${esc(asset.id)}" style="color:var(--red)">ลบ</button>` : ""}</div></article><section class="section"><h2>แผนบำรุงรักษา</h2>${plans.length ? `<div class="pm-list">${plans.map(plan => `<div class="pm-card ${plan.active ? kindOf(plan.next_due_date) : ""}"><div class="pm-row"><h3>${esc(plan.task_name)}</h3>${plan.active ? badge(kindOf(plan.next_due_date), formatDate(plan.next_due_date)) : badge("sample", "ปิดใช้")}</div><p class="muted">${esc(freqText(plan))}</p><ul>${logic().checklistLabels(plan.checklist).map(item => `<li>${esc(item)}</li>`).join("")}</ul>${manager() ? `<div class="actions"><button type="button" class="btn secondary" data-pm="edit-plan" data-id="${esc(plan.id)}">แก้ไขแผน</button><button type="button" class="btn secondary" data-pm="delete-plan" data-id="${esc(plan.id)}">ลบแผน</button></div>` : ""}</div>`).join("")}</div>` : '<div class="empty">ยังไม่มีแผน</div>'}</section><section class="section"><h2>ประวัติ</h2>${historyList(orders)}</section>`;
  }

  function historyList(orders) {
    if (!orders.length) return '<div class="empty">ยังไม่มีประวัติ</div>';
    return `<div class="pm-list">${orders.map(order => `<button type="button" class="pm-card ${order.status === "เสร็จสิ้น" ? "done" : kindOf(order.due_date)}" data-pm="open-order" data-id="${esc(order.id)}"><div class="pm-row"><strong>${esc(order.title)}</strong>${order.kind === "repair" ? badge("repair", "แจ้งซ่อม") : badge("upcoming", "แผน PM")}</div><p class="muted">${esc(order.status)} · กำหนด ${esc(formatDate(order.due_date))}${order.completed_at ? ` · ปิด ${esc(formatStamp(order.completed_at))}` : ""}</p></button>`).join("")}</div>`;
  }

  function orderMatches(order) {
    if (ui.orderFilter === "open") return OPEN.has(order.status);
    if (ui.orderFilter === "overdue") return OPEN.has(order.status) && kindOf(order.due_date) === "overdue";
    if (ui.orderFilter === "today") return OPEN.has(order.status) && kindOf(order.due_date) === "today";
    if (ui.orderFilter === "repair") return order.kind === "repair";
    if (ui.orderFilter === "done") return order.status === "เสร็จสิ้น";
    return true;
  }

  function renderOrders() {
    const filters = [["open", "เปิดอยู่"], ["overdue", "เกินกำหนด"], ["today", "วันนี้"], ["repair", "แจ้งซ่อม"], ["done", "เสร็จแล้ว"], ["all", "ทั้งหมด"]];
    const orders = (ui.model.orders || []).filter(orderMatches);
    return `<div class="pm-filters">${filters.map(([id, label]) => `<button type="button" class="pm-tab ${ui.orderFilter === id ? "active" : ""}" data-pm="order-filter" data-id="${id}">${label}</button>`).join("")}</div>${orders.length ? `<div class="pm-list">${orders.map(order => {
      const asset = assetById(order.asset_id);
      const kind = order.status === "เสร็จสิ้น" ? "done" : kindOf(order.due_date);
      return `<button type="button" class="pm-card ${kind}" data-pm="open-order" data-id="${esc(order.id)}"><div class="pm-row"><h3>${esc(order.title)}</h3>${badge(kind === "done" ? "done" : kind, order.status)}</div><p>${esc(asset?.name || "")}${sampleBadge(order)}</p><p class="muted">${esc(place(asset))} · กำหนด ${esc(formatDate(order.due_date))}</p></button>`;
    }).join("")}</div>` : '<div class="empty">ไม่มีใบงานในตัวกรองนี้</div>'}`;
  }

  function renderOrder() {
    const order = orderById(ui.orderId);
    if (!order) return '<div class="empty">ไม่พบใบงาน</div>';
    const asset = assetById(order.asset_id);
    const plan = planById(order.plan_id);
    const checks = logic().checklistState(order.checklist);
    const closed = order.status === "เสร็จสิ้น" || order.status === "ยกเลิก";
    const photos = (ui.model.photos || []).filter(photo => photo.work_order_id === order.id);
    const nextHint = plan && order.kind === "pm" ? `ถ้าปิดวันนี้ ครั้งถัดไปคือ ${formatDate(logic().nextDue(today(), plan.frequency, plan.interval_days))}` : "";
    return `<button type="button" class="link-btn" data-pm="back-orders">← ใบงานทั้งหมด</button><article class="pm-card"><div class="pm-row"><h2>${esc(order.title)}</h2>${badge(order.status === "เสร็จสิ้น" ? "done" : kindOf(order.due_date), order.status)}</div><p>${esc(asset?.name || "")} · ${esc(place(asset))}</p><p class="muted">${order.kind === "repair" ? "แจ้งซ่อมจาก QR" : `แผน: ${esc(freqText(plan))}`} · กำหนด ${esc(formatDate(order.due_date))}</p>${order.reporter_name ? `<p>ผู้แจ้ง: ${esc(order.reporter_name)}${order.reporter_contact ? ` · ${esc(order.reporter_contact)}` : ""}</p>` : ""}${closed && order.notes ? `<p>${esc(order.notes)}</p>` : ""}</article><section class="section"><h2>รายการตรวจ</h2>${checks.length ? checks.map(item => `<label class="pm-check"><input type="checkbox" class="pm-check-input" data-label="${esc(item.label)}" ${item.done ? "checked" : ""} ${closed ? "disabled" : ""}><span>${esc(item.label)}</span></label>`).join("") : '<p class="muted">ใบนี้ไม่มีรายการตรวจ</p>'}${closed ? "" : `<div class="field"><label for="pmNotes">${order.kind === "repair" ? "อาการและบันทึกช่าง" : "บันทึกของช่าง"}</label><textarea id="pmNotes" maxlength="4000">${esc(order.notes || "")}</textarea></div><div class="field"><label for="pmPhoto">รูปหลังทำเสร็จ</label><input id="pmPhoto" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif"></div><p class="muted">${esc(nextHint)}</p><div class="actions"><button type="button" class="btn secondary" data-pm="save-progress" data-id="${esc(order.id)}">บันทึกความคืบหน้า</button><button type="button" class="btn green" data-pm="complete" data-id="${esc(order.id)}">ปิดงาน</button>${manager() && order.kind === "pm" ? `<button type="button" class="btn secondary" data-pm="cancel-order" data-id="${esc(order.id)}">ยกเลิกรอบนี้</button>` : ""}</div>`}</section><section class="section"><h2>รูปที่แนบ</h2><div class="photo-list" data-photo-list="${esc(order.id)}">${photos.length ? photos.map(photo => `<div data-photo-path="${esc(photo.storage_path)}"></div>`).join("") : '<span class="muted">ยังไม่มีรูป</span>'}</div></section>`;
  }

  function renderReport() {
    if (!ui.reportMonth) ui.reportMonth = today().slice(0, 7);
    const report = logic().reportForMonth(ui.model.orders || [], ui.reportMonth, today());
    const max = Math.max(report.completed.length, report.overdue.length, 1);
    const rows = (ui.model.assets || []).map(asset => {
      const mine = (ui.model.orders || []).filter(order => order.asset_id === asset.id);
      const part = logic().reportForMonth(mine, ui.reportMonth, today());
      const last = mine.filter(order => order.status === "เสร็จสิ้น" && order.completed_at).sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)))[0];
      return { asset, done: part.completed.length, late: part.overdue.length, last };
    });
    const [year, month] = ui.reportMonth.split("-").map(Number);
    const monthName = new Intl.DateTimeFormat("th-TH", { month: "long", year: "numeric" }).format(new Date(year, month - 1, 1));
    return `<div class="pm-cal"><div class="calendar-toolbar"><div class="month-label">${esc(monthName)}</div><button type="button" class="btn secondary" data-pm="report-prev">‹ เดือนก่อน</button><button type="button" class="btn secondary" data-pm="report-next">เดือนถัดไป ›</button><button type="button" class="btn secondary wide" data-pm="download-report">ดาวน์โหลด Excel</button></div></div><section class="summary"><div class="metric"><div class="metric-label">เสร็จในเดือนนี้</div><div class="metric-value" style="color:var(--green)">${report.completed.length}</div></div><div class="metric"><div class="metric-label">เกินกำหนดในเดือนนี้</div><div class="metric-value" style="color:var(--red)">${report.overdue.length}</div></div><div class="metric"><div class="metric-label">ยังค้างเกินกำหนด</div><div class="metric-value">${report.stillOverdue.length}</div></div></section><div class="pm-bars"><div class="pm-bar-line"><span>เสร็จ</span><div class="pm-bar"><span class="done" style="width:${Math.round(report.completed.length / max * 100)}%"></span></div><strong>${report.completed.length}</strong></div><div class="pm-bar-line"><span>เกินกำหนด</span><div class="pm-bar"><span class="overdue" style="width:${Math.round(report.overdue.length / max * 100)}%"></span></div><strong>${report.overdue.length}</strong></div><p class="muted">เกินกำหนดนับงานที่ครบในเดือนนี้และยังไม่ปิด หรือปิดหลังวันครบกำหนด งานที่เสร็จช้าจะถูกนับทั้งสองช่อง</p></div><div class="table-wrap"><table class="report"><thead><tr><th>ทรัพย์สิน</th><th>เสร็จ</th><th>เกินกำหนด</th><th>ปิดล่าสุด</th></tr></thead><tbody>${rows.map(row => `<tr><td><button type="button" class="link-btn" data-pm="open-asset" data-id="${esc(row.asset.id)}">${esc(row.asset.name)}</button></td><td>${row.done}</td><td>${row.late}</td><td>${esc(row.last ? formatStamp(row.last.completed_at) : "—")}</td></tr>`).join("")}</tbody></table></div><section class="section"><h2>ประวัติล่าสุด</h2>${historyList((ui.model.orders || []).slice(0, 12))}</section>`;
  }

  function renderSettings() {
    const cfg = ui.model.settings || { enabled: false, channel: "none", destination: "", note: "" };
    const locked = manager() ? "" : "disabled";
    return `<article class="pm-card"><h2>การแจ้งเตือน</h2><p class="muted">ส่วนนี้เป็นคิวไว้ต่อกับ LINE หรืออีเมลภายหลัง ระบบยังไม่ส่งข้อความออกไป และไม่ต้องใส่โทเคนหรือรหัสลับถึงจะใช้งานส่วนอื่นได้ LINE Notify ยุติบริการแล้ว ชื่อช่องจึงเป็นเพียงป้ายที่เก็บไว้</p><form id="pmSettingsForm"><label class="pm-check"><input id="pmNotifyOn" type="checkbox" ${cfg.enabled ? "checked" : ""} ${locked}><span>เปิดการจดคิว</span></label><div class="field"><label for="pmChannel">ช่องทาง</label><select id="pmChannel" ${locked}>${Object.entries(CHANNEL_LABEL).map(([id, label]) => `<option value="${id}" ${cfg.channel === id ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></div><div class="field"><label for="pmDest">ปลายทาง (อีเมลหรือชื่อกลุ่ม ไม่ใช่โทเคน)</label><input id="pmDest" maxlength="200" value="${esc(cfg.destination || "")}" ${locked}></div><div class="field"><label for="pmNote">หมายเหตุ</label><textarea id="pmNote" maxlength="1000" ${locked}>${esc(cfg.note || "")}</textarea></div>${manager() ? '<div class="actions"><button class="btn" type="submit">บันทึกการตั้งค่า</button><button class="btn secondary" type="button" data-pm="ping">ทดสอบจดคิว</button></div>' : '<p class="muted">เฉพาะผู้จัดการที่แก้การตั้งค่าได้</p>'}</form></article><section class="section"><h2>คิวที่รอส่ง</h2>${(ui.model.outbox || []).length ? `<div class="pm-list">${ui.model.outbox.map(item => `<div class="pm-card"><div class="pm-row"><strong>${esc(EVENT_LABEL[item.event] || item.event)}</strong>${badge("upcoming", item.status === "pending" ? "รอส่ง" : item.status)}</div><p>${esc(item.summary || "—")}</p><p class="muted">${esc(CHANNEL_LABEL[item.channel] || item.channel)}${item.destination ? ` · ${esc(item.destination)}` : ""} · ${esc(formatStamp(item.created_at))}</p></div>`).join("")}</div>` : '<div class="empty">ยังไม่มีรายการในคิว งานถึงกำหนด ปิดงาน และคำแจ้งซ่อมจะถูกจดเมื่อเปิดคิวและเลือกช่องทาง</div>'}</section>`;
  }

  function renderBody() {
    const body = $("pmBody");
    if (!body) return;
    if (ui.schemaMissing) {
      body.innerHTML = setupHtml();
      return;
    }
    if (!ui.model) {
      body.innerHTML = `<div class="empty">${esc(ui.error || "กำลังโหลดแผนบำรุงรักษา...")}</div>${ui.error ? '<button type="button" class="btn" data-pm="reload">ลองใหม่</button>' : ""}`;
      return;
    }
    const views = { dashboard: renderDashboard, calendar: renderCalendar, assets: renderAssets, asset: renderAsset, orders: renderOrders, order: renderOrder, report: renderReport, settings: renderSettings };
    body.innerHTML = (views[ui.view] || renderDashboard)();
    hydratePhotos();
  }

  async function hydratePhotos() {
    const nodes = [...document.querySelectorAll("#pmView [data-photo-path]")];
    await Promise.all(nodes.map(async node => {
      if (node.dataset.loaded) return;
      node.dataset.loaded = "1";
      try {
        const url = await currentStore().signedUrl(node.getAttribute("data-photo-path"));
        if (!url || !node.isConnected) return;
        const img = document.createElement("img");
        img.className = "pm-photo";
        img.alt = "";
        img.src = url;
        node.replaceChildren(img);
      } catch (err) {
        node.textContent = "เปิดรูปไม่ได้";
      }
    }));
  }

  function ensureShell() {
    const root = $("pmView");
    if (!root || root.dataset.ready === "1") return;
    root.innerHTML = `<div class="pm-wrap"><div class="pm-subtabs" id="pmTabs">${[["dashboard", "ภาพรวม"], ["calendar", "ปฏิทิน"], ["assets", "ทรัพย์สิน"], ["orders", "ใบงาน"], ["report", "รายงาน"], ["settings", "แจ้งเตือน"]].map(([id, label]) => `<button type="button" class="pm-tab" data-pm="nav" data-id="${id}">${label}</button>`).join("")}</div><div id="pmBody"></div></div><div class="modal-wrap" id="pmModalWrap"><div class="modal" id="pmModalCard" role="dialog" aria-modal="true"></div></div>`;
    root.dataset.ready = "1";
    ui.ready = true;
  }

  function markTab() {
    const current = ui.view === "asset" ? "assets" : ui.view === "order" ? "orders" : ui.view;
    document.querySelectorAll("#pmTabs .pm-tab").forEach(button => button.classList.toggle("active", button.dataset.id === current));
  }

  async function reload() {
    ui.error = "";
    ui.schemaMissing = false;
    if (!$("pmBody")) return;
    $("pmBody").innerHTML = '<div class="empty">กำลังโหลดแผนบำรุงรักษา...</div>';
    try {
      ui.model = await currentStore().load();
      if (await ensureDueOrders()) ui.model = await currentStore().load();
    } catch (err) {
      ui.model = null;
      if (missingSchema(err)) ui.schemaMissing = true;
      else ui.error = human(err) || "โหลดงานบำรุงรักษาไม่สำเร็จ";
    }
    markTab();
    renderBody();
  }

  function openModal(html) {
    $("pmModalCard").innerHTML = html;
    $("pmModalWrap").classList.add("show");
    const field = $("pmModalCard").querySelector("input,select,textarea");
    if (field) field.focus();
  }
  function closeModal() { $("pmModalWrap")?.classList.remove("show"); }

  function checkEditor(labels) {
    const rows = (labels.length ? labels : [""]).map((label, index) => `<div class="pm-check-row"><input type="text" class="pm-check-text" value="${esc(label)}" maxlength="160" aria-label="รายการตรวจ ${index + 1}"><button type="button" class="btn secondary" data-pm="remove-check">ลบ</button></div>`).join("");
    return `<div id="pmCheckEditor">${rows}</div><button type="button" class="btn secondary" data-pm="add-check">＋ เพิ่มรายการ</button>`;
  }

  function readChecks() {
    return [...document.querySelectorAll(".pm-check-text")].map(input => input.value.trim()).filter(Boolean);
  }

  function assetForm(asset) {
    const buildings = [...new Set((ui.model.assets || []).map(item => item.building).concat(["อาคาร A", "อาคารบริการ", "สระว่ายน้ำ"]))];
    return `<form id="pmAssetForm"><div class="modal-head"><h2>${asset ? "แก้ไขทรัพย์สิน" : "เพิ่มทรัพย์สิน"}</h2><button type="button" class="icon-btn" data-pm="close-modal" aria-label="ปิด">×</button></div><input type="hidden" id="pmAssetId" value="${esc(asset?.id || "")}"><div class="field"><label for="pmName">ชื่ออุปกรณ์</label><input id="pmName" required maxlength="120" value="${esc(asset?.name || "")}"></div><div class="form-row"><div class="field"><label for="pmBuilding">อาคาร</label><input id="pmBuilding" required maxlength="80" list="pmBuildings" value="${esc(asset?.building || "")}"><datalist id="pmBuildings">${buildings.map(name => `<option value="${esc(name)}">`).join("")}</datalist></div><div class="field"><label for="pmFloor">ชั้น</label><input id="pmFloor" inputmode="numeric" value="${asset?.floor ?? ""}" placeholder="เว้นว่างได้"></div></div><div class="field"><label for="pmSpot">ห้องหรือจุดติดตั้ง</label><input id="pmSpot" maxlength="120" value="${esc(asset?.location_detail || "")}" placeholder="เช่น ห้องเครื่อง"></div><div class="field"><label for="pmCategory">หมวด</label><input id="pmCategory" required maxlength="40" list="pmCats" value="${esc(asset?.category || "ทั่วไป")}"><datalist id="pmCats">${CATEGORIES.map(name => `<option value="${esc(name)}">`).join("")}</datalist></div><div class="field"><label for="pmAssetNotes">หมายเหตุ</label><textarea id="pmAssetNotes" maxlength="2000">${esc(asset?.notes || "")}</textarea></div><div class="field"><label for="pmAssetPhoto">รูป (ไม่บังคับ)</label><input id="pmAssetPhoto" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif"></div><div class="actions"><button type="button" class="btn secondary" data-pm="close-modal">ยกเลิก</button><button class="btn" type="submit">บันทึก</button></div></form>`;
  }

  function planForm(plan, assetId) {
    const assets = ui.model.assets || [];
    const chosen = plan?.asset_id || assetId || assets[0]?.id || "";
    return `<form id="pmPlanForm"><div class="modal-head"><h2>${plan ? "แก้ไขแผน" : "เพิ่มแผนบำรุงรักษา"}</h2><button type="button" class="icon-btn" data-pm="close-modal" aria-label="ปิด">×</button></div><input type="hidden" id="pmPlanId" value="${esc(plan?.id || "")}"><div class="field"><label for="pmPlanAsset">ทรัพย์สิน</label><select id="pmPlanAsset">${assets.map(asset => `<option value="${esc(asset.id)}" ${asset.id === chosen ? "selected" : ""}>${esc(asset.name)}</option>`).join("")}</select></div><div class="field"><label for="pmTask">ชื่องาน</label><input id="pmTask" required maxlength="160" value="${esc(plan?.task_name || "")}"></div><div class="field"><label>รายการตรวจ</label>${checkEditor(logic().checklistLabels(plan?.checklist || []))}</div><div class="form-row"><div class="field"><label for="pmFrequency">ความถี่</label><select id="pmFrequency">${FREQS.map(([id, label]) => `<option value="${id}" ${plan?.frequency === id ? "selected" : ""}>${label}</option>`).join("")}</select></div><div class="field" id="pmIntervalWrap" ${plan?.frequency === "days" ? "" : "hidden"}><label for="pmInterval">ทุกกี่วัน</label><input id="pmInterval" type="number" min="1" max="3650" value="${esc(plan?.interval_days || 30)}"></div></div><div class="field"><label for="pmDue">วันครบกำหนดครั้งถัดไป</label><input id="pmDue" type="date" required value="${esc(String(plan?.next_due_date || today()).slice(0, 10))}"></div><label class="pm-check"><input id="pmActive" type="checkbox" ${plan && plan.active === false ? "" : "checked"}><span>ใช้งานแผนนี้</span></label><p class="muted" id="pmDueHint"></p><div class="actions"><button type="button" class="btn secondary" data-pm="close-modal">ยกเลิก</button><button class="btn" type="submit">บันทึกแผน</button></div></form>`;
  }

  function refreshDueHint() {
    const hint = $("pmDueHint");
    if (!hint) return;
    const frequency = $("pmFrequency")?.value;
    const interval = Number($("pmInterval")?.value);
    const next = logic().nextDue(today(), frequency, interval);
    hint.textContent = next ? `ถ้าปิดงานวันนี้ ระบบจะเลื่อนไปวันที่ ${formatDate(next)}` : "เลือกความถี่เพื่อคำนวณวันถัดไป";
    if ($("pmIntervalWrap")) $("pmIntervalWrap").hidden = frequency !== "days";
  }

  function qrMarkup(url) {
    if (typeof window.qrcode !== "function") return "<p>สร้างรูป QR ไม่ได้ในตอนนี้ ใช้ลิงก์ด้านล่างแทน</p>";
    const qr = window.qrcode(0, "M");
    qr.addData(url);
    qr.make();
    return `<div class="pm-qr">${qr.createSvgTag(4, 2)}</div>`;
  }

  function showQr(asset) {
    const url = publicUrl(asset.public_token);
    openModal(`<div id="pmQrPrint"><div class="modal-head"><h2>QR ${esc(asset.name)}</h2><button type="button" class="icon-btn" data-pm="close-modal" aria-label="ปิด">×</button></div><p class="muted">${esc(place(asset))}</p>${qrMarkup(url)}<p>สแกนเพื่อเปิดหน้าแจ้งซ่อมโดยไม่ต้องเข้าสู่ระบบ</p><input class="pm-url" id="pmQrUrl" readonly value="${esc(url)}"><div class="actions"><button type="button" class="btn secondary" data-pm="copy-link">คัดลอกลิงก์</button><button type="button" class="btn" data-pm="print-qr">พิมพ์</button></div></div>`);
  }

  function readOrderForm(order) {
    const checks = [...document.querySelectorAll(".pm-check-input")].map(input => ({ label: input.dataset.label, done: input.checked }));
    const notesField = $("pmNotes");
    const notes = notesField ? notesField.value.trim() : order.notes;
    return { checks, notes, file: $("pmPhoto")?.files?.[0] || null };
  }

  async function saveOrder(id, status) {
    const order = orderById(id);
    if (!order) return;
    if (order.status === "เสร็จสิ้น" || order.status === "ยกเลิก") return toast("งานนี้ปิดแล้ว");
    const form = readOrderForm(order);
    if (status === "เสร็จสิ้น" && form.checks.some(item => !item.done)) {
      toast("กรุณาทำเครื่องหมายให้ครบทุกรายการก่อนปิดงาน");
      return;
    }
    if (status === "ยกเลิก" && !confirm("ยกเลิกรอบนี้ ระบบจะเลื่อนกำหนดครั้งถัดไปออกไป")) return;
    const nextStatus = status || (form.checks.some(item => item.done) ? "กำลังดำเนินการ" : "รอดำเนินการ");
    await currentStore().updateOrder(id, { checklist: form.checks.length ? form.checks : logic().checklistState(order.checklist), notes: form.notes, status: nextStatus });
    let photoError = "";
    if (form.file && nextStatus !== "ยกเลิก") {
      try { await currentStore().uploadOrderPhoto(id, form.file); }
      catch (err) { photoError = human(err) || "อัปโหลดรูปไม่สำเร็จ"; }
    }
    await reload();
    ui.view = "order";
    ui.orderId = id;
    markTab();
    renderBody();
    const photoNote = photoError ? ` · รูปไม่สำเร็จ: ${photoError}` : "";
    if (nextStatus === "เสร็จสิ้น") {
      const plan = planById(order.plan_id);
      const moved = plan ? logic().nextDue(today(), plan.frequency, plan.interval_days) : "";
      toast((moved ? `ปิดงานแล้ว ครั้งถัดไป ${formatDate(moved)}` : "ปิดงานแล้ว") + photoNote);
    } else if (nextStatus === "ยกเลิก") toast("ยกเลิกรอบนี้แล้ว");
    else toast((photoError ? "บันทึกแล้ว" : "บันทึกความคืบหน้าแล้ว") + photoNote);
  }

  async function onAssetSubmit(event) {
    event.preventDefault();
    const floorTextValue = $("pmFloor").value.trim();
    const floor = floorTextValue === "" ? null : Number(floorTextValue);
    if (floor !== null && !Number.isInteger(floor)) return toast("กรุณาระบุชั้นเป็นจำนวนเต็ม");
    const button = event.submitter;
    if (button) button.disabled = true;
    try {
      const existing = assetById($("pmAssetId").value);
      await currentStore().saveAsset({
        id: existing?.id || "",
        name: $("pmName").value,
        building: $("pmBuilding").value,
        floor,
        location_detail: $("pmSpot").value,
        category: $("pmCategory").value,
        notes: $("pmAssetNotes").value,
        file: $("pmAssetPhoto").files[0] || null,
        previousPhoto: existing?.photo_path || ""
      });
      closeModal();
      await reload();
      toast("บันทึกทรัพย์สินแล้ว");
    } catch (err) {
      toast(human(err) || "บันทึกไม่สำเร็จ");
      if (button) button.disabled = false;
    }
  }

  async function onPlanSubmit(event) {
    event.preventDefault();
    const frequency = $("pmFrequency").value;
    const interval = Number($("pmInterval").value);
    const checklist = readChecks();
    if (!checklist.length) return toast("กรุณาใส่รายการตรวจอย่างน้อย 1 ข้อ");
    if (frequency === "days" && (!Number.isInteger(interval) || interval < 1 || interval > 3650)) return toast("จำนวนวันต้องอยู่ระหว่าง 1 ถึง 3650");
    if (!$("pmDue").value) return toast("กรุณาระบุวันครบกำหนด");
    const button = event.submitter;
    if (button) button.disabled = true;
    try {
      await currentStore().savePlan({
        id: $("pmPlanId").value,
        asset_id: $("pmPlanAsset").value,
        task_name: $("pmTask").value,
        checklist,
        frequency,
        interval_days: interval,
        next_due_date: $("pmDue").value,
        active: $("pmActive").checked
      });
      closeModal();
      const assetId = $("pmPlanAsset").value;
      await reload();
      ui.view = "asset";
      ui.assetId = assetId;
      markTab();
      renderBody();
      toast("บันทึกแผนแล้ว");
    } catch (err) {
      toast(human(err) || "บันทึกแผนไม่สำเร็จ");
      if (button) button.disabled = false;
    }
  }

  async function onSettingsSubmit(event) {
    event.preventDefault();
    const button = event.submitter;
    if (button) button.disabled = true;
    try {
      await currentStore().saveSettings({
        enabled: $("pmNotifyOn").checked,
        channel: $("pmChannel").value,
        destination: $("pmDest").value,
        note: $("pmNote").value
      });
      await reload();
      ui.view = "settings";
      markTab();
      renderBody();
      toast("บันทึกการตั้งค่าแล้ว ยังไม่มีการส่งข้อความออก");
    } catch (err) {
      toast(human(err) || "บันทึกไม่สำเร็จ");
      if (button) button.disabled = false;
    }
  }

  async function downloadReport() {
    const month = ui.reportMonth || today().slice(0, 7);
    const rows = [];
    (ui.model.assets || []).forEach(asset => {
      (ui.model.orders || []).filter(order => order.asset_id === asset.id && (String(order.due_date || "").slice(0, 7) === month || (order.completed_at && logic().bangkokMonth(order.completed_at) === month))).forEach(order => {
        rows.push({
          "ทรัพย์สิน": asset.name,
          "สถานที่": place(asset),
          "หมวด": asset.category,
          "ประเภท": order.kind === "repair" ? "แจ้งซ่อม" : "บำรุงรักษา",
          "ชื่องาน": order.title,
          "สถานะ": order.status,
          "วันครบกำหนด": String(order.due_date || "").slice(0, 10),
          "วันปิดงาน": order.completed_at ? logic().bangkokDate(order.completed_at) : "",
          "ผู้แจ้ง": order.reporter_name || "",
          "ตัวอย่าง": order.is_sample ? "ใช่" : ""
        });
      });
    });
    if (!rows.length) return toast("ไม่มีรายการในเดือนนี้");
    await app().ensureXlsx();
    const cols = Object.keys(rows[0]);
    const sheet = XLSX.utils.json_to_sheet(rows, { header: cols });
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, "บำรุงรักษา");
    XLSX.writeFile(book, `บำรุงรักษา-${ui.reportMonth || today()}.xlsx`);
    toast(`ดาวน์โหลดแล้ว ${rows.length} แถว`);
  }

  async function handleClick(event) {
    if (event.target.id === "pmModalWrap") { closeModal(); return; }
    const button = event.target.closest("[data-pm]");
    if (!button) return;
    const action = button.dataset.pm;
    const id = button.dataset.id || "";
    try {
      if (action === "nav") {
        ui.view = id;
        markTab();
        renderBody();
        return;
      }
      if (action === "reload") return reload();
      if (action === "close-modal") return closeModal();
      if (action === "open-plan") {
        const order = openOrder(id);
        if (order) { ui.view = "order"; ui.orderId = order.id; }
        else { ui.view = "asset"; ui.assetId = planById(id)?.asset_id || ""; }
        markTab();
        renderBody();
        return;
      }
      if (action === "open-asset") { ui.view = "asset"; ui.assetId = id; markTab(); renderBody(); return; }
      if (action === "open-order") { ui.view = "order"; ui.orderId = id; markTab(); renderBody(); return; }
      if (action === "back-assets") { ui.view = "assets"; markTab(); renderBody(); return; }
      if (action === "back-orders") { ui.view = "orders"; markTab(); renderBody(); return; }
      if (action === "category") { ui.category = id; renderBody(); const search = $("pmSearch"); if (search) search.focus(); return; }
      if (action === "order-filter") { ui.orderFilter = id; renderBody(); return; }
      if (action === "new-asset") return openModal(assetForm(null));
      if (action === "edit-asset") return openModal(assetForm(assetById(id)));
      if (action === "new-plan") { openModal(planForm(null, id)); refreshDueHint(); return; }
      if (action === "edit-plan") { openModal(planForm(planById(id))); refreshDueHint(); return; }
      if (action === "show-qr") return showQr(assetById(id));
      if (action === "add-check") {
        $("pmCheckEditor")?.insertAdjacentHTML("beforeend", '<div class="pm-check-row"><input type="text" class="pm-check-text" maxlength="160" aria-label="รายการตรวจ"><button type="button" class="btn secondary" data-pm="remove-check">ลบ</button></div>');
        return;
      }
      if (action === "remove-check") {
        const row = button.closest(".pm-check-row");
        const editor = $("pmCheckEditor");
        if (!row || !editor) return;
        if (editor.querySelectorAll(".pm-check-row").length === 1) row.querySelector("input").value = "";
        else row.remove();
        return;
      }
      if (action === "pick-day") { ui.selectedDay = button.dataset.date; renderBody(); return; }
      if (action === "prev-month") { ui.calendar = new Date(ui.calendar.getFullYear(), ui.calendar.getMonth() - 1, 1); renderBody(); return; }
      if (action === "next-month") { ui.calendar = new Date(ui.calendar.getFullYear(), ui.calendar.getMonth() + 1, 1); renderBody(); return; }
      if (action === "this-month") { const now = new Date(); ui.calendar = new Date(now.getFullYear(), now.getMonth(), 1); ui.selectedDay = today(); renderBody(); return; }
      if (action === "delete-asset") {
        const asset = assetById(id);
        if (!asset || !confirm(`ลบ "${asset.name}" พร้อมแผน ใบงาน และประวัติของรายการนี้?`)) return;
        await currentStore().deleteAsset(id);
        ui.view = "assets";
        await reload();
        toast("ลบทรัพย์สินแล้ว");
        return;
      }
      if (action === "delete-plan") {
        if (!confirm("ลบแผนนี้? ใบงานที่เปิดอยู่จะยังอยู่ แต่จะไม่เลื่อนรอบถัดไป")) return;
        await currentStore().deletePlan(id);
        await reload();
        toast("ลบแผนแล้ว");
        return;
      }
      if (action === "delete-samples") {
        if (!confirm("ลบทรัพย์สินตัวอย่างทั้งหมด รวมแผนและใบงานของรายการเหล่านั้น? ข้อมูลที่เพิ่มเองจะไม่ถูกลบ")) return;
        await currentStore().deleteSamples();
        ui.view = "dashboard";
        await reload();
        toast("ลบข้อมูลตัวอย่างแล้ว");
        return;
      }
      if (action === "save-progress") return saveOrder(id, "");
      if (action === "complete") return saveOrder(id, "เสร็จสิ้น");
      if (action === "cancel-order") return saveOrder(id, "ยกเลิก");
      if (action === "copy-link") {
        const url = $("pmQrUrl")?.value || "";
        try { await navigator.clipboard.writeText(url); toast("คัดลอกลิงก์แล้ว"); }
        catch (err) { toast("คัดลอกไม่สำเร็จ เลือกลิงก์แล้วคัดลอกเอง"); }
        return;
      }
      if (action === "print-qr") {
        const area = $("pmQrPrint");
        if (!area) return;
        window.print();
        return;
      }
      if (action === "ping") {
        await currentStore().ping();
        await reload();
        ui.view = "settings";
        markTab();
        renderBody();
        toast("จดคิวทดสอบแล้ว ยังไม่ได้ส่งออก");
        return;
      }
      if (action === "report-prev" || action === "report-next") {
        const [year, month] = (ui.reportMonth || today().slice(0, 7)).split("-").map(Number);
        const shifted = new Date(year, month - 1 + (action === "report-next" ? 1 : -1), 1);
        ui.reportMonth = `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, "0")}`;
        renderBody();
        return;
      }
      if (action === "download-report") return downloadReport();
      if (action === "public-login") return app().leavePublic?.();
    } catch (err) {
      toast(human(err) || "ทำรายการไม่สำเร็จ");
    }
  }

  function handleSubmit(event) {
    if (event.target.id === "pmAssetForm") return onAssetSubmit(event);
    if (event.target.id === "pmPlanForm") return onPlanSubmit(event);
    if (event.target.id === "pmSettingsForm") return onSettingsSubmit(event);
    if (event.target.id === "publicReportForm") return onPublicSubmit(event);
  }

  function handleChange(event) {
    if (event.target.id === "pmFrequency" || event.target.id === "pmInterval") refreshDueHint();
  }

  function handleInput(event) {
    if (event.target.id !== "pmSearch") return;
    ui.assetQuery = event.target.value;
    const grid = $("pmAssetGrid");
    if (grid) grid.innerHTML = assetCards();
    hydratePhotos();
  }

  function snapshot() {
    if (!ui.model) return null;
    return { assets: ui.model.assets || [], plans: ui.model.plans || [], orders: ui.model.orders || [] };
  }

  async function focusItem(kind, id) {
    ensureShell();
    if (!ui.model) await reload();
    if (kind === "order") {
      ui.view = "order";
      ui.orderId = id;
    } else {
      const order = openOrder(id);
      if (order) { ui.view = "order"; ui.orderId = order.id; }
      else { ui.view = "asset"; ui.assetId = planById(id)?.asset_id || ""; }
    }
    markTab();
    renderBody();
  }

  function reset() {
    ui.model = null;
    ui.schemaMissing = false;
    ui.error = "";
    ui.view = "dashboard";
    ui.assetId = "";
    ui.orderId = "";
    store = null;
    const root = $("pmView");
    if (root) {
      root.dataset.ready = "";
      root.innerHTML = "";
    }
  }

  async function openApp() {
    ensureShell();
    await reload();
  }

  let turnstileWidgetId = null;
  let turnstileToken = "";
  let turnstileTokenDeadline = 0;
  let turnstileLoader = null;

  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve();
    if (!turnstileLoader) {
      turnstileLoader = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error("โหลด Cloudflare Turnstile ไม่สำเร็จ"));
        document.head.appendChild(script);
      });
    }
    return turnstileLoader;
  }

  function resetTurnstile() {
    if (turnstileWidgetId && window.turnstile) {
      try { window.turnstile.reset(turnstileWidgetId); } catch (err) { /* widget ถูกลบแล้ว */ }
    }
    turnstileWidgetId = null;
    turnstileToken = "";
    turnstileTokenDeadline = 0;
  }

  async function renderTurnstile(container) {
    if (!container) return;
    if (!TURNSTILE_SITE_KEY) throw new Error("ยังไม่ได้ตั้งค่า Turnstile site key ใน pm.js");
    await loadTurnstile();
    resetTurnstile();
    turnstileWidgetId = window.turnstile.render(container, {
      sitekey: TURNSTILE_SITE_KEY,
      theme: "auto",
      callback: (token) => { turnstileToken = token; turnstileTokenDeadline = Date.now() + TURNSTILE_TTL_MS; },
      "expired-callback": () => { turnstileToken = ""; turnstileTokenDeadline = 0; },
      "error-callback": () => { turnstileToken = ""; turnstileTokenDeadline = 0; }
    });
  }

  async function verifyCaptcha(token) {
    const { data, error } = await app().client.functions.invoke(TURNSTILE_VERIFY_FUNCTION, { captcha_token: token });
    if (error) throw new Error("ตรวจสอบความปลอดภัยไม่สำเร็จ กรุณาลองใหม่");
    if (!data?.ok) throw new Error("การยืนยันความปลอดภัยไม่สำเร็จ กรุณาลองใหม่");
  }

  async function ipHashForReport() {
    try {
      const res = await fetch("https://api.ipify.org?format=json");
      const data = await res.json();
      const bytes = new TextEncoder().encode(data.ip || "");
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest)).slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
    } catch (err) { return ""; }
  }

  function showPublicMessage(html) {
    const body = $("publicAssetBody");
    if (body) body.innerHTML = `<div class="public-card">${html}<p style="margin-top:16px"><button type="button" class="link-btn" data-pm="public-login">เข้าสู่ระบบพนักงาน</button></p></div>`;
  }

  async function openPublic(token) {
    const value = token || publicTokenFromHash();
    const toastEl = $("toast");
    if (toastEl) toastEl.classList.remove("show");
    showPublicMessage('<p class="muted">กำลังโหลดอุปกรณ์...</p>');
    try {
      const data = await currentStore().publicLookup(value);
      if (!data?.found) {
        showPublicMessage("<h1>ไม่พบอุปกรณ์</h1><p>QR นี้ไม่ตรงกับรายการในระบบ หรือยังไม่ได้รันไฟล์ migration</p>");
        return;
      }
      const history = Array.isArray(data.history) ? data.history : [];
      showPublicMessage(`<p class="muted">${esc(data.category || "")}${data.is_sample ? " · ข้อมูลตัวอย่าง" : ""}</p><h1>${esc(data.name)}</h1><p>${esc(place(data))}</p><form id="publicReportForm"><h2>แจ้งซ่อม</h2><div class="field"><label for="publicName">ชื่อผู้แจ้ง</label><input id="publicName" required maxlength="80" autocomplete="name"></div><div class="field"><label for="publicContact">เบอร์โทร (ไม่บังคับ)</label><input id="publicContact" maxlength="40" inputmode="tel" autocomplete="tel"></div><div class="field"><label for="publicDetail">อาการ</label><textarea id="publicDetail" required minlength="3" maxlength="2000" placeholder="เช่น มีน้ำหยด และเปิดไม่เย็น"></textarea></div><div class="field"><label for="publicCaptcha">ยืนยันว่าเป็นคนจริง</label><div id="publicCaptcha"></div><p class="muted" id="publicCaptchaHint" style="margin:6px 0 0;font-size:12px"></p></div><button class="btn" id="publicSubmit" type="submit" style="width:100%">ส่งเรื่องให้ช่าง</button></form><section class="section"><h2>ประวัติล่าสุด</h2>${history.length ? history.map(item => `<div class="history-item"><strong>${esc(item.title)}</strong><div class="muted">${item.kind === "repair" ? "แจ้งซ่อม" : "บำรุงรักษา"} · ${esc(item.status)} · ${esc(item.completed_at ? formatStamp(item.completed_at) : (item.due_date ? formatDate(item.due_date) : formatStamp(item.created_at)))}</div></div>`).join("") : '<p class="muted">ยังไม่มีประวัติ</p>'}</section>`);
      renderTurnstile($("publicCaptcha")).catch(err => {
        const hint = $("publicCaptchaHint");
        if (hint) hint.textContent = err.message || "ไม่สามารถโหลดช่องยืนยันความปลอดภัยได้";
      });
    } catch (err) {
      if (missingSchema(err)) showPublicMessage(`<h1>ยังเปิดแจ้งซ่อมไม่ได้</h1><p>ผู้ดูแลต้องรันไฟล์ migration <code>20261217150000_preventive_maintenance.sql</code> ใน Supabase ก่อน</p>`);
      else showPublicMessage(`<h1>โหลดไม่สำเร็จ</h1><p>${esc(human(err) || "ลองใหม่อีกครั้ง")}</p>`);
    }
  }

  async function onPublicSubmit(event) {
    event.preventDefault();
    const token = publicTokenFromHash();
    const button = $("publicSubmit");
    if (button) button.disabled = true;
    try {
      if (!turnstileToken || Date.now() >= turnstileTokenDeadline) {
        resetTurnstile();
        throw new Error("การยืนยันหมดอายุ กรุณายืนยันอีกครั้ง");
      }
      await currentStore().publicReport(token, {
        reporter_name: $("publicName").value,
        reporter_contact: $("publicContact").value,
        detail: $("publicDetail").value,
        captcha_token: turnstileToken
      });
      resetTurnstile();
      showPublicMessage(`<h1>รับเรื่องแล้ว</h1><p>ช่างจะเห็นคำแจ้งซ่อมในใบงาน ไม่ต้องเข้าสู่ระบบเพื่อส่งเรื่องนี้</p>`);
    } catch (err) {
      if (button) button.disabled = false;
      resetTurnstile();
      toast(human(err) || err.message || "ส่งเรื่องไม่สำเร็จ");
      const message = human(err) || err.message || "ส่งเรื่องไม่สำเร็จ";
      let note = $("publicError");
      if (!note && event.target) {
        note = document.createElement("p");
        note.id = "publicError";
        note.className = "auth-msg err";
        event.target.append(note);
      }
      if (note) note.textContent = message;
    }
  }

  document.addEventListener("click", handleClick);
  document.addEventListener("submit", handleSubmit);
  document.addEventListener("change", handleChange);
  document.addEventListener("input", handleInput);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && $("pmModalWrap")?.classList.contains("show")) closeModal();
  });

  window.HotelPM = {
    fixtureRequested,
    isPublicRoute: () => !!publicTokenFromHash(),
    open: openApp,
    snapshot,
    focusItem,
    reset,
    openPublic,
    showPublicError(message) { showPublicMessage(`<h1>โหลดไม่สำเร็จ</h1><p>${esc(message || "")}</p>`); }
  };
})();
