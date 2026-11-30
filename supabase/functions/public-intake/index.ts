import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Configure PUBLIC_APP_ORIGIN as a comma-separated list of exact trusted
// frontend origins (for example, the production URL and a staging URL).
// There is deliberately no wildcard fallback.
const allowedOrigins = (Deno.env.get("PUBLIC_APP_ORIGIN") ?? "")
  .split(",").map((value) => value.trim()).filter(Boolean);

function corsHeaders(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
    "Vary": "Origin",
  };
}

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
if (!supabaseUrl || !serviceKey) throw new Error("Missing Supabase function secrets");

const db = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const fail = (message: string, status = 400, headers: HeadersInit = {}) => json({ error: message }, status, headers);
const validToken = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const clean = (value: unknown, max = 500) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

async function getSettings() {
  const { data, error } = await db.from("settings").select(
    "business_name,standard_interest_rate,loan_duration_days,penalty_interest_rate,repayment_account_name,repayment_bank,repayment_account_no",
  ).limit(1).maybeSingle();
  if (error) throw error;
  return data ?? {};
}

async function findApplicant(input: Record<string, unknown>) {
  const identifiers = [
    ["phone", clean(input.phone, 40)],
    ["bvn", clean(input.bvn, 40)],
    ["nin", clean(input.nin, 40)],
    ["email", clean(input.email, 254).toLowerCase()],
  ] as const;
  const matches = new Map<string, Record<string, unknown>>();
  for (const [field, value] of identifiers) {
    if (!value) continue;
    const { data, error } = await db.from("applicants").select(
      "id,full_name,phone,email,address,occupation,bvn,nin,bank_name,account_number,account_name",
    ).eq(field, value).neq("full_name", "Pending").limit(3);
    if (error) throw error;
    for (const row of data ?? []) matches.set(row.id, row);
  }
  if (matches.size > 1) throw new Error("These details match multiple records. Please contact REGNUM.");
  const applicant = [...matches.values()][0] ?? null;
  if (applicant) {
    for (const [field, value] of identifiers) {
      const stored = clean(applicant[field], 254).toLowerCase();
      if (value && stored && stored !== value.toLowerCase()) {
        throw new Error("The details entered do not agree with the existing record.");
      }
    }
  }
  return applicant;
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  if (!allowedOrigins.length) return new Response("Public intake origin is not configured.", { status: 503 });
  if (!origin || !allowedOrigins.includes(origin)) return new Response("Origin not allowed.", { status: 403 });
  const headers = corsHeaders(origin);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, headers);
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (contentLength > 32_768) return json({ error: "Request too large." }, 413, headers);
  try {
    const rawBody = await req.text();
    if (rawBody.length > 32_768) return json({ error: "Request too large." }, 413, headers);
    const body = JSON.parse(rawBody);
    const action = clean(body?.action, 40);
    const token = body?.token;
    if (!validToken(token)) return json({ error: "Invalid or expired invitation link." }, 404, headers);

    if (action === "application.load") {
      const [{ data: app, error }, settings] = await Promise.all([
        db.from("applications").select(
          "id,status,custom_interest_rate,custom_duration_days,loan_amount_requested",
        ).eq("loanee_token", token).maybeSingle(),
        getSettings(),
      ]);
      if (error) throw error;
      if (!app || app.status !== "pending_loanee") return fail("Invalid, expired or already-used application link.", 404, headers);
      return json({ application: app, settings }, 200, headers);
    }

    if (action === "application.detect") {
      const { data: app, error } = await db.from("applications")
        .select("id,status").eq("loanee_token", token).maybeSingle();
      if (error) throw error;
      if (!app || app.status !== "pending_loanee") return fail("Invalid or expired application link.", 404, headers);
      const applicant = await findApplicant(body.identifiers ?? {});
      if (!applicant) return json({ applicant: null, previousGuarantor: null }, 200, headers);
      const { data: lastApp, error: lastError } = await db.from("applications")
        .select("guarantors(id,full_name,phone,email,relationship)")
        .eq("applicant_id", applicant.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (lastError) throw lastError;
      const previous = lastApp?.guarantors;
      // The borrower only needs to identify the previous guarantor and choose
      // whether to request consent again. Never return the guarantor's identity
      // numbers, address, occupation or other sensitive profile fields here.
      const previousGuarantor = previous ? {
        id: previous.id,
        full_name: previous.full_name,
        phone: previous.phone,
        email: previous.email,
        relationship: previous.relationship,
      } : null;
      // Do not disclose an applicant's stored contact, address, bank or
      // identity details to an unauthenticated caller. The form already has
      // the identifiers the applicant supplied and will ask them to review
      // and re-enter the remaining details.
      return json({ applicant: { id: applicant.id }, previousGuarantor }, 200, headers);
    }

    if (action === "application.submit") {
      const { data: app, error: appError } = await db.from("applications")
        .select("id,status,applicant_id").eq("loanee_token", token).maybeSingle();
      if (appError) throw appError;
      if (!app || app.status !== "pending_loanee") return fail("Invalid or already-submitted application link.", 404, headers);
      const form = body.form ?? {};
      if (!clean(form.bvn, 40) && !clean(form.nin, 40)) return fail("Please provide at least your BVN or NIN.", 400, headers);
      const applicantFields = {
        full_name: clean(form.full_name, 160), phone: clean(form.phone, 40),
        email: clean(form.email, 254).toLowerCase(), address: clean(form.address, 500),
        occupation: clean(form.occupation, 160), bvn: clean(form.bvn, 40), nin: clean(form.nin, 40),
        bank_name: clean(form.bank_name, 120), account_number: clean(form.account_number, 40),
        account_name: clean(form.account_name, 160),
      };
      if (!applicantFields.full_name || !applicantFields.phone) return fail("Name and phone number are required.", 400, headers);
      const existing = await findApplicant(applicantFields);
      let applicantId: string;
      if (existing) {
        applicantId = String(existing.id);
        const { error } = await db.from("applicants").update(applicantFields).eq("id", applicantId);
        if (error) throw error;
      } else {
        const { data, error } = await db.from("applicants").insert(applicantFields).select("id").single();
        if (error) throw error;
        applicantId = data.id;
      }

      let guarantorId: string | null = null;
      let guarantorToken: string | null = null;
      let consentToken: string | null = null;
      const keep = body.keepGuarantor === true;
      if (keep) {
        const previousId = body.previousGuarantorId;
        if (!validToken(previousId)) return fail("Please verify the previous guarantor again.", 400, headers);
        const { data: previous, error } = await db.from("guarantors")
          .select("id").eq("id", previousId).eq("applicant_id", applicantId).maybeSingle();
        if (error) throw error;
        if (!previous) return fail("The previous guarantor could not be verified.", 400, headers);
        guarantorId = previous.id;
        consentToken = crypto.randomUUID();
      } else {
        const g = body.guarantor ?? {};
        if (!clean(g.full_name, 160) || !clean(g.phone, 40)) return fail("Guarantor name and phone are required.", 400, headers);
        const { data, error } = await db.from("guarantors").insert({
          applicant_id: applicantId, full_name: clean(g.full_name, 160),
          phone: clean(g.phone, 40), email: clean(g.email, 254).toLowerCase(), relationship: "",
        }).select("id").single();
        if (error) throw error;
        guarantorId = data.id;
        guarantorToken = crypto.randomUUID();
      }
      const update = await db.from("applications").update({
        applicant_id: applicantId, guarantor_id: guarantorId, status: "pending_guarantor",
        guarantor_token: guarantorToken, guarantor_consent_token: consentToken,
        keep_guarantor: keep, is_returning_loanee: Boolean(existing),
      }).eq("id", app.id).eq("status", "pending_loanee");
      if (update.error) throw update.error;
      return json({ submitted: true }, 200, headers);
    }

    if (action === "guarantor.load") {
      const [{ data: consent, error: consentError }, { data: regular, error: regularError }, settings] = await Promise.all([
        db.from("applications").select(
          "id,status,loan_amount_requested,custom_interest_rate,custom_duration_days,applicants(full_name,phone),guarantors(id,full_name,phone,email,address,occupation,bvn,nin,relationship)",
        ).eq("guarantor_consent_token", token).maybeSingle(),
        db.from("applications").select(
          "id,status,loan_amount_requested,custom_interest_rate,custom_duration_days,applicants(full_name,phone),guarantors(id,full_name,phone,email,address,occupation,bvn,nin,relationship)",
        ).eq("guarantor_token", token).maybeSingle(),
        getSettings(),
      ]);
      if (consentError) throw consentError;
      if (regularError) throw regularError;
      const app = consent ?? regular;
      const consentOnly = Boolean(consent);
      if (!app || app.status !== "pending_guarantor") return fail("Invalid, expired or already-used guarantor link.", 404, headers);
      return json({ application: app, settings, consentOnly }, 200, headers);
    }

    if (action === "guarantor.submit" || action === "guarantor.consent") {
      const isConsent = action === "guarantor.consent";
      const tokenColumn = isConsent ? "guarantor_consent_token" : "guarantor_token";
      const { data: app, error } = await db.from("applications")
        .select("id,status,guarantor_id").eq(tokenColumn, token).maybeSingle();
      if (error) throw error;
      if (!app || app.status !== "pending_guarantor") return fail("Invalid or already-used guarantor link.", 404, headers);
      if (isConsent) {
        const { error: updateError } = await db.from("applications").update({ status: "pending_review" })
          .eq("id", app.id).eq("status", "pending_guarantor");
        if (updateError) throw updateError;
      } else {
        const form = body.form ?? {};
        if (!clean(form.bvn, 40) && !clean(form.nin, 40)) return fail("Please provide at least your BVN or NIN.", 400, headers);
        const { error: gError } = await db.from("guarantors").update({
          address: clean(form.address, 500), occupation: clean(form.occupation, 160),
          bvn: clean(form.bvn, 40), nin: clean(form.nin, 40),
          relationship: clean(form.relationship, 120), submitted_at: new Date().toISOString(),
        }).eq("id", app.guarantor_id);
        if (gError) throw gError;
        const { error: updateError } = await db.from("applications").update({ status: "pending_review" })
          .eq("id", app.id).eq("status", "pending_guarantor");
        if (updateError) throw updateError;
      }
      return json({ submitted: true }, 200, headers);
    }

    return json({ error: "Unknown action." }, 400, headers);
  } catch (error) {
    // Do not return database details or personal information to public callers.
    const message = error instanceof Error && /match multiple|do not agree|verify|provide|required/i.test(error.message)
      ? error.message : "We could not process this request. Please check the link and try again.";
    return json({ error: message }, 400, headers);
  }
});
