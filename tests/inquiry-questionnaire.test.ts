import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { submitInquiry } from "../src/lib/inquiry-submit";
import { drainInquiries, pendingKey, type Store } from "../src/lib/inquiry-delivery";
import { deliverQuestionnaire, newQuestionnaireRequest } from "../src/lib/inquiry-questionnaire";

const crm = { url: "https://crm.example.test/contact", source: "bhg-fixture", token: "test" };
const expectedFrom = "BHG Forklift Training <noreply@send.bhgsafety.com>";
const expectedPdf = "bhg-forklift-training-inquiry.pdf";
const expectedLink = "https://www.bhgforklifttraining.com/forms/bhg-forklift-training-inquiry.pdf";

function memory() {
  const records = new Map<string, unknown>();
  const store: Store = {
    async read<T>(key: string) { return structuredClone(records.get(key) ?? null) as T | null; },
    async create<T>(key: string, value: T) {
      if (!records.has(key)) records.set(key, structuredClone(value));
      return structuredClone(records.get(key)) as T;
    },
    async remove(key) { records.delete(key); },
    async list() { return { keys: [...records.keys()].filter((key) => key.includes("/pending/")) }; },
  };
  return { store, records };
}

function provider() {
  const questionnaire: Array<{ key: string; body: Record<string, unknown> }> = [];
  const office: unknown[] = [];
  const leads: unknown[] = [];
  let status = 200;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    if (url === crm.url) {
      leads.push(body);
      return Response.json({ ok: true });
    }
    assert.equal(url, "https://api.resend.com/emails");
    const key = (init?.headers as Record<string, string>)["Idempotency-Key"];
    if (key.startsWith("bhg-questionnaire-v1-")) {
      questionnaire.push({ key, body });
      return Response.json(status === 200 ? { id: "questionnaire-test" } : {}, { status });
    }
    office.push(body);
    return Response.json({ id: "office-test" });
  };
  return { questionnaire, office, leads, setStatus(value: number) { status = value; } };
}

const recipient = "training-request@example.test";
async function contact(store: Store, opts: { contactPage?: boolean; changes?: Record<string, string> } = {}) {
  const id = opts.changes?.submissionId || randomUUID();
  const form = new FormData();
  for (const [k, v] of Object.entries({
    name: "Training Test", company: "Fixture", phone: "555-555-0100", email: recipient,
    source: "the Contact page", message: "Private message must not be copied into the questionnaire.", submissionId: id,
    ...opts.changes,
  })) form.set(k, v);
  const deferred: Array<() => Promise<void>> = [];
  const result = await submitInquiry(form, {
    store, referer: "https://example.test/contact", defer: (work) => { deferred.push(work); },
    ...(opts.contactPage === false ? {} : { questionnaire: { network: "192.0.2.11" } }),
  });
  for (const work of deferred) await work();
  return { id, result };
}

test("prospect questionnaires are scoped, rate-limited and independent of lead routing", async (t) => {
  const env = { ...process.env };
  const fetcher = globalThis.fetch;
  Object.assign(process.env, {
    VERCEL_ENV: "production", RESEND_API_KEY: "fixture", BLOB_READ_WRITE_TOKEN: "fixture",
    CRON_SECRET: "fixture", CRM_INTAKE_ENABLED: "true", CRM_INTAKE_URL: crm.url,
    CRM_INTAKE_SOURCE: crm.source, CRM_INTAKE_TOKEN: crm.token,
  });
  delete process.env.BHG_QUESTIONNAIRE_EMAIL;
  try {
    await t.test("one accepted Contact request sends the exact website PDF and keeps office/CRM delivery", async () => {
      const { store, records } = memory();
      const p = provider();
      const { id, result } = await contact(store);
      assert.equal(result.status, "success");
      assert.equal(p.office.length, 1);
      assert.equal(p.leads.length, 1);
      assert.equal(p.questionnaire.length, 1);
      const { body } = p.questionnaire[0];
      assert.deepEqual(body.to, [recipient]);
      assert.equal(body.from, expectedFrom);
      assert.equal(body.reply_to, "info@bhgsafety.com");
      assert.equal(body.subject, "Your BHG training questionnaire");
      assert.deepEqual(body.attachments, [{ path: expectedLink, filename: expectedPdf }]);
      assert.ok(!String(body.text).includes("Private message"));
      assert.ok(!records.has(pendingKey(id)));
      await contact(store, { changes: { submissionId: id } });
      assert.equal(p.office.length, 1);
      assert.equal(p.leads.length, 1);
      assert.equal(p.questionnaire.length, 1);
      await contact(store);
      assert.equal(p.office.length, 2);
      assert.equal(p.leads.length, 2);
      assert.equal(p.questionnaire.length, 1);
    });

    await t.test("the legacy service action, invalid submissions, honeypot, and preview do not email prospects", async () => {
      const { store } = memory();
      const p = provider();
      await contact(store, { contactPage: false });
      assert.equal(p.office.length, 1);
      assert.equal(p.leads.length, 1);
      assert.equal((await contact(store, { changes: { email: "invalid" } })).result.status, "error");
      await contact(store, { changes: { website: "honeypot" } });
      process.env.VERCEL_ENV = "preview";
      try { await contact(store); } finally { process.env.VERCEL_ENV = "production"; }
      assert.equal(p.office.length, 1);
      assert.equal(p.leads.length, 1);
      assert.equal(p.questionnaire.length, 0);
    });

    await t.test("questionnaire retry preserves the same provider key without resending office mail or duplicating CRM", async () => {
      const { store, records } = memory();
      const p = provider();
      p.setStatus(503);
      const { id, result } = await contact(store);
      assert.equal(result.status, "success");
      assert.ok(records.has(pendingKey(id)));
      assert.equal(p.office.length, 1);
      assert.equal(p.leads.length, 1);
      assert.equal(p.questionnaire.length, 1);
      p.setStatus(200);
      await drainInquiries(store, crm);
      assert.equal(p.office.length, 1);
      assert.equal(p.leads.length, 1);
      assert.equal(p.questionnaire.length, 2);
      assert.deepEqual(p.questionnaire[0], p.questionnaire[1]);
      assert.ok(!records.has(pendingKey(id)));
    });

    await t.test("permanent email failure does not discard the lead or keep it in retry", async () => {
      const { store, records } = memory();
      const p = provider();
      p.setStatus(422);
      const { id, result } = await contact(store);
      assert.equal(result.status, "success");
      assert.ok(!records.has(pendingKey(id)));
      assert.equal(p.office.length, 1);
      assert.equal(p.leads.length, 1);
      assert.equal(p.questionnaire.length, 1);
    });

    await t.test("network limit and old request cutoff short-circuit outbound sends", async () => {
      const { store } = memory();
      const p = provider();
      const now = Date.parse("2026-12-11T20:15:00.000Z");
      const questionnaire = newQuestionnaireRequest("192.0.2.44");
      assert.ok(questionnaire?.networkTag && !questionnaire.networkTag.includes("192.0.2.44"));
      for (let n = 0; n < 9; n++) {
        assert.equal(await deliverQuestionnaire(store, { id: randomUUID(), recipient: "fixture" + n + "@example.test",
          submittedAt: new Date(now).toISOString(), questionnaire }, now), "settled");
      }
      assert.equal(p.questionnaire.length, 8);
      await deliverQuestionnaire(store, { id: randomUUID(), recipient, submittedAt: new Date(now - 3_600_000).toISOString(), questionnaire }, now);
      assert.equal(p.questionnaire.length, 8);
      assert.equal(await deliverQuestionnaire(store, { id: randomUUID(), recipient, submittedAt: new Date(now).toISOString() }, now), "settled");
      assert.equal(p.questionnaire.length, 8);
    });
  } finally {
    globalThis.fetch = fetcher;
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
});
