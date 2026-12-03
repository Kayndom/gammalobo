import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const origins = (Deno.env.get("PUBLIC_APP_ORIGIN") ?? "https://regnum.vercel.app")
  .split(",").map((v) => v.trim()).filter(Boolean);
function isAllowedOrigin(origin: string) {
  if (origins.includes(origin)) return true;
  try {
    const url = new URL(origin);
    return url.protocol === "https:" &&
      (url.hostname === "regnum-management-system.vercel.app" ||
       (url.hostname.startsWith("regnum-management-system-") && url.hostname.endsWith("-regnum.vercel.app")));
  } catch {
    return false;
  }
}
const headersFor = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "600",
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
  "Vary": "Origin",
});
const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);
const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const validToken = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);

async function tokenHash(token: string) {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  if (!origin || !isAllowedOrigin(origin)) return new Response("Origin not allowed", { status: 403 });
  const headers = headersFor(origin);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, headers);
  const length = Number(req.headers.get("content-length") ?? "0");
  if (length > 4096) return json({ error: "Request too large" }, 413, headers);

  try {
    const body = await req.json();
    if (!validToken(body?.token)) return json({ error: "This consent link is invalid or has expired." }, 404, headers);
    const hash = await tokenHash(body.token);
    const { data: request, error } = await db.from("multi_term_rollover_requests")
      .select("id,request_number,status,unpaid_principal,unpaid_earned_interest,accrued_penalties,proposed_principal,proposed_structure,proposed_term_months,proposed_interest_rate,consent_sent_at,consent_expires_at")
      .eq("consent_token_hash", hash).maybeSingle();
    if (error) throw error;
    if (!request) return json({ error: "This consent link is invalid or has expired." }, 404, headers);
    const expiresAt = request.consent_expires_at ? new Date(request.consent_expires_at).getTime() : 0;
    // Fail closed for legacy requests that do not have a snapshotted expiry.
    const consentExpired = !expiresAt || !Number.isFinite(expiresAt) || Date.now() >= expiresAt;
    if (consentExpired) {
      return json({ error: "This consent link has expired. Please contact REGNUM for an updated proposal." }, 410, headers);
    }

    if (body.action === "load") {
      if (request.status !== "awaiting_borrower_consent") {
        return json({ error: "This proposal is no longer awaiting a response.", status: request.status }, 409, headers);
      }
      return json({ proposal: request }, 200, headers);
    }

    if (body.action !== "accept" && body.action !== "decline") {
      return json({ error: "Choose accept or decline." }, 400, headers);
    }
    if (request.status !== "awaiting_borrower_consent") {
      return json({ error: "A response has already been recorded for this proposal.", status: request.status }, 409, headers);
    }
    const accepted = body.action === "accept";
    const { data: updated, error: updateError } = await db.from("multi_term_rollover_requests")
      .update({
        status: accepted ? "borrower_accepted" : "borrower_declined",
        consented_at: accepted ? new Date().toISOString() : null,
        consent_note: accepted ? "Borrower accepted via secure consent link" : "Borrower declined via secure consent link",
        updated_at: new Date().toISOString(),
      })
      .eq("id", request.id)
      .eq("status", "awaiting_borrower_consent")
      .select("id,status").maybeSingle();
    if (updateError) throw updateError;
    if (!updated) return json({ error: "A response has already been recorded. Please contact REGNUM.", status: "closed" }, 409, headers);
    return json({
      success: true,
      status: updated.status,
      message: accepted
        ? "Your acceptance has been recorded. REGNUM will review and confirm the rollover."
        : "Your decision not to proceed has been recorded. Your existing loan remains outstanding. Please contact REGNUM to discuss repayment.",
    }, 200, headers);
  } catch (error) {
    console.error("Rollover consent error:", error);
    return json({ error: "We could not process your response. Please try again or contact REGNUM." }, 500, headers);
  }
});
