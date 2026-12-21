// Cloudflare Turnstile verification for the public #asset report page (pm.js).
// Deploy:  supabase functions deploy turnstile-verify --no-verify-jwt
// Secrets: TURNSTILE_SECRET (Cloudflare Dashboard > Turnstile > Your widget > Secret Key)
//          TURNSTILE_ACCOUNT_ID (Cloudflare Dashboard > account selector, 32 hex chars)
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected by Supabase automatically.
//
// ทำไมต้องเป็น edge function: pm.js เป็น browser ส่ง widget token มาได้แต่ตรวจสอบกับ
// Cloudflare ได้เฉพาะ server-side (secret ต้องไม่ไปอยู่ใน browser) และ pg_net ใน Postgres
// เป็น async จึงไม่รอ reply ให้ INSERT ใน transaction เดียวกันไม่ได้ ดูคอมเมนต์ใน SQL
//
// อินพุต: { captcha_token: string }
// เอาต์พุต: 200 { ok: true } เมื่อ verify ผ่าน และ insert sha256(token) ลง pm_turnstile_proofs
//          200 { ok: false, error: "captcha_failed" } เมื่อ Cloudflare ไม่ยืนยัน
//
// ไม่มี JWT verification (verify_jwt: false) เพราะผู้ใช้ anonymous เรียกจาก browser
// ด้วย anon key และไม่มี access token การป้องกันอยู่ที่ Cloudflare + rate limit ใน RPC

import { createClient } from "npm:@supabase/supabase-js@2";

const JSON_HEADERS = { "content-type": "application/json" };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

async function sha256Hex(value: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  let body: { captcha_token?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "bad_request" }, 400);
  }

  const token = typeof body?.captcha_token === "string" ? body.captcha_token.trim() : "";
  if (!token || token.length > 4096) return json({ ok: false, error: "missing_token" }, 400);

  const secret = Deno.env.get("TURNSTILE_SECRET");
  const accountId = Deno.env.get("TURNSTILE_ACCOUNT_ID");
  if (!secret || !accountId) return json({ ok: false, error: "server_misconfigured" }, 500);

  // ส่ง IP ที่ Cloudflare ให้มา (ถ้ามี) ไปด้วย เพื่อให้ scoring สดชื่นกว่า
  const forwarded = req.headers.get("x-forwarded-for") || "";
  const remoteip = forwarded.split(",")[0].trim() || undefined;

  let verified = false;
  try {
    const cfRes = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/turnstile/verify`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret, response: token, remoteip })
      }
    );
    const cf = cfRes.ok ? await cfRes.json() : null;
    verified = cf?.success === true;
  } catch {
    verified = false;
  }

  if (!verified) {
    // ไม่ log token และไม่เปิดเผยรายละเอียดจาก Cloudflare ต่อ client
    return json({ ok: false, error: "captcha_failed" });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) return json({ ok: false, error: "server_misconfigured" }, 500);

  const db = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const { error } = await db
    .from("pm_turnstile_proofs")
    .upsert({ captcha_hash: await sha256Hex(token) }, { onConflict: "captcha_hash" });

  if (error) return json({ ok: false, error: "server_error" }, 500);

  return json({ ok: true });
});