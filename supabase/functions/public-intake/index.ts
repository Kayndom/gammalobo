import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Configure PUBLIC_APP_ORIGIN as a comma-separated list of exact trusted
// frontend origins (for example, the production URL and a staging URL).
// There is deliberately no wildcard fallback.
const configuredOrigins = (Deno.env.get("PUBLIC_APP_ORIGIN") ?? "")
  .split(",").map((value) => value.trim()).filter(Boolean);
const allowedOrigins = configuredOrigins.length
  ? configuredOrigins
  : ["https://regnum.vercel.app", "https://regnum-management-system-regnum.vercel.app"];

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

const actionLimits: Record<string, number> = {
  "application.load": 20,
  "application.detect": 8,
  "application.submit": 3,
  "guarantor.load": 20,
  "guarantor.submit": 3,
  "guarantor.consent": 3,
};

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

    const actionLimit = actionLimits[action];
    if (actionLimit) {
      const { data: allowed, error: limitError } = await db.rpc("consume_public_intake_rate_limit", {
        p_token: token,
        p_action: action,
        p_limit: actionLimit,
        p_window_seconds: 600,
      });
      if (limitError) throw limitError;
      if (allowed !== true) return json(
        { error: "Too many attempts. Please wait a few minutes and try again." },
        429,
        headers,
      );
    }

    if (action === "application.load") {
      const [{ data: app, error }, settings] = await Promise.all([
        db.from("applications").select(
          "id,status,custom_interest_rate,custom_duration_days,loan_amount_requested,loan_structure,multi_term_months,penalty_method,penalty_rate,penalty_fixed_fee,penalty_grace_days,penalty_cap_per_instalment",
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
        .select("guarantors(id)")
        .eq("applicant_id", applicant.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (lastError) throw lastError;
      const previousRelation = lastApp?.guarantors;
      const previous = Array.isArray(previousRelation) ? previousRelation[0] : previousRelation;
      // The borrower only needs to identify the previous guarantor and choose
      // whether to request consent again. Never return the guarantor's identity
      // numbers, address, occupation or other sensitive profile fields here.
      const previousGuarantor = previous ? { id: previous.id } : null;
      // Do not disclose an applicant's stored contact, address, bank or
      // identity details to an unauthenticated caller. The form already has
      // the identifiers the applicant supplied and will ask them to review
      // and re-enter the remaining details.
      return json({ applicant: { id: applicant.id }, previousGuarantor }, 200, headers);
    }

    if (action === "application.submit") {
      const form = body.form ?? {};
      if (typeof form !== "object" || Array.isArray(form)) return fail("Application details are required.", 400, headers);
      const keep = body.keepGuarantor === true;
      const previousId = keep ? body.previousGuarantorId : null;
      if (keep && !validToken(previousId)) return fail("Please verify the previous guarantor again.", 400, headers);

      // Loan structure and duration are controlled by the administrator when the link is created.
      // Ignore any client-supplied term values and reload the immutable invitation terms.
      const { data: preset, error: presetError } = await db.from("applications")
        .select("loan_structure,multi_term_months")
        .eq("loanee_token", token)
        .eq("status", "pending_loanee")
        .maybeSingle();
      if (presetError) throw presetError;
      if (!preset) return fail("Invalid or expired application link.", 404, headers);
      form.loan_structure = preset.loan_structure ?? "single";
      form.multi_term_months = preset.loan_structure === "multi_term" ? preset.multi_term_months : null;

      // One Postgres transaction creates/updates the applicant and guarantor,
      // then advances the invitation. A failure rolls back every write.
      const { data, error } = await db.rpc("submit_public_application", {
        p_token: token,
        p_form: form,
        p_keep_guarantor: keep,
        p_previous_guarantor_id: previousId,
        p_guarantor: body.guarantor ?? {},
      });
      if (error) throw error;
      return json(data ?? { submitted: true }, 200, headers);
    }

    if (action === "guarantor.load") {
      const [{ data: consent, error: consentError }, { data: regular, error: regularError }, settings] = await Promise.all([
        db.from("applications").select(
          "id,status,loan_amount_requested,custom_interest_rate,custom_duration_days,loan_structure,multi_term_months,penalty_method,penalty_rate,penalty_fixed_fee,penalty_grace_days,penalty_cap_per_instalment,applicants(full_name,phone),guarantors(id)",
        ).eq("guarantor_consent_token", token).maybeSingle(),
        db.from("applications").select(
          "id,status,loan_amount_requested,custom_interest_rate,custom_duration_days,loan_structure,multi_term_months,penalty_method,penalty_rate,penalty_fixed_fee,penalty_grace_days,penalty_cap_per_instalment,applicants(full_name,phone),guarantors(id)",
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
      const form = body.form ?? {};
      if (!isConsent && (typeof form !== "object" || Array.isArray(form))) {
        return fail("Guarantor details are required.", 400, headers);
      }
      if (!isConsent && !clean(form.bvn, 40) && !clean(form.nin, 40)) {
        return fail("Please provide at least your BVN or NIN.", 400, headers);
      }

      // Guarantor details and application status change in one transaction.
      const { data, error } = await db.rpc("submit_public_guarantor", {
        p_token: token,
        p_form: isConsent ? {} : form,
        p_consent_only: isConsent,
      });
      if (error) throw error;
      return json(data ?? { submitted: true }, 200, headers);
    }

    return json({ error: "Unknown action." }, 400, headers);
  } catch (error) {
    // Do not return database details or personal information to public callers.
    const message = error instanceof Error && /match multiple|do not agree|verify|provide|required/i.test(error.message)
      ? error.message : "We could not process this request. Please check the link and try again.";
    return json({ error: message }, 400, headers);
  }
});
