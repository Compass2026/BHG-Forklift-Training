import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import type { Store } from "./inquiry-delivery";

const SITE = "BHG Forklift Training";
const PDF = "bhg-forklift-training-inquiry.pdf";
const SITE_ORIGIN = "https://www.bhgforklifttraining.com";
const SITE_KEY = "forklift";
const MAX_AGE = 45 * 60 * 1000;
const LIMIT_BY_NETWORK = 8;
const LIMIT_BY_SITE = 24;

export type QuestionnaireRequest = { version: 1; networkTag?: string };
type Request = { id: string; submittedAt: string; recipient: string; questionnaire?: QuestionnaireRequest };
type Receipt = { status: "accepted" | "suppressed" | "rejected"; providerId?: string };

const tag = (key: string, value: string) => createHmac("sha256", key).update(value).digest("hex");
export function questionnaireEnabled(): boolean {
  return process.env.VERCEL_ENV === "production" && process.env.BHG_QUESTIONNAIRE_EMAIL !== "off"
    && Boolean(process.env.CRON_SECRET && process.env.BLOB_READ_WRITE_TOKEN && process.env.RESEND_API_KEY);
}
export function newQuestionnaireRequest(network: string | null): QuestionnaireRequest | undefined {
  const key = process.env.CRON_SECRET;
  if (!key || !questionnaireEnabled()) return undefined;
  // Use only Vercel's trusted forwarding metadata, never a submitted form field.
  const ip = network?.split(",")[0]?.trim();
  return ip && isIP(ip) ? { version: 1, networkTag: tag(key, "bhg-questionnaire-ip:" + ip) } : { version: 1 };
}

export function questionnaireEmail(recipient: string) {
  return {
    from: SITE + " <noreply@send.bhgsafety.com>",
    to: [recipient],
    reply_to: "info@bhgsafety.com",
    subject: "Your BHG training questionnaire",
    text: "Hi,\n\nThanks for reaching out to " + SITE
      + ". I’ve attached the training questionnaire so we can learn what your team needs. Fill in what you know, save the PDF, and reply with it attached. Estimates are fine if your dates or headcount aren’t final.\n\nThanks,\nThe " + SITE + " Team",
    attachments: [{ filename: PDF, path: SITE_ORIGIN + "/forms/" + PDF }],
  };
}

async function reserve(store: Store, prefix: string, id: string, limit: number) {
  for (let slot = 0; slot < limit; slot++) {
    const result = await store.create(prefix + "/" + slot + ".json", { id });
    if (result.id === id) return true;
  }
  return false;
}

/** Optional customer receipt, independent of the internal notification or CRM write. */
export async function deliverQuestionnaire(
  store: Store, request: Request, now: number = Date.now(),
): Promise<"settled" | "pending"> {
  if (request.questionnaire?.version !== 1
      || process.env.VERCEL_ENV !== "production" || process.env.BHG_QUESTIONNAIRE_EMAIL === "off") return "settled";
  const time = Date.parse(request.submittedAt);
  if (!Number.isFinite(time) || time > now || now - time >= MAX_AGE) return "settled";
  const key = process.env.CRON_SECRET;
  const apiKey = process.env.RESEND_API_KEY;
  if (!key || !apiKey) return "pending";
  const recipient = request.recipient.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(recipient) || /[,;<>]/.test(recipient) || recipient.length > 254) return "settled";
  const iso = new Date(time).toISOString();
  const root = "questionnaires/v1/guards/" + iso.slice(0, 10) + "/" + SITE_KEY + "/";
  const bucket = root + iso.slice(11, 13) + "/";
  const record = root + "receipts/" + request.id + ".json";
  try {
    if (await store.read<Receipt>(record)) return "settled";
    // Claim durable slots in the original submit hour (not the retry hour).
    // One per recipient per day per site, optional per-network cap, and a
    // hard per-site hourly limit even if forwarding metadata is unavailable.
    const allowed = await reserve(store, root + "recipient/" + tag(key, recipient.toLowerCase()), request.id, 1)
      && (!request.questionnaire.networkTag
        || await reserve(store, bucket + "network/" + request.questionnaire.networkTag, request.id, LIMIT_BY_NETWORK))
      && await reserve(store, bucket + "site", request.id, LIMIT_BY_SITE);
    if (!allowed) {
      await store.create<Receipt>(record, { status: "suppressed" });
      return "settled";
    }
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        "Idempotency-Key": "bhg-questionnaire-v1-" + SITE_KEY + "-" + request.id,
      },
      body: JSON.stringify(questionnaireEmail(recipient)),
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok && typeof data.id === "string" && data.id) {
      await store.create<Receipt>(record, { status: "accepted", providerId: data.id });
      return "settled";
    }
    if (response.status >= 400 && response.status < 500 && ![408, 409, 425, 429].includes(response.status)) {
      await store.create<Receipt>(record, { status: "rejected" });
      console.error("Questionnaire email rejected", { reference: request.id, status: response.status });
      return "settled";
    }
    console.error("Questionnaire email pending", { reference: request.id, status: response.status });
  } catch {
    console.error("Questionnaire email pending", { reference: request.id });
  }
  return "pending";
}
