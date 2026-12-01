// JobPilot Apply: background service worker.
// Holds the apply queue, opens each job's form in one tab, answers questions with the user's AI key,
// and reports results back to the JobPilot web app.

const DEFAULTS = { autoSubmit: true, autoConsent: true, delaySeconds: 5 };
const APP_URLS = ["https://srishh24.github.io/jobpilot/*", "http://127.0.0.1:8090/*", "http://localhost:8090/*"];

const get = async (k) => (await chrome.storage.local.get(k))[k];
const set = (obj) => chrome.storage.local.set(obj);

async function state() {
  const s = await chrome.storage.local.get(["queue", "index", "tabId", "running", "results", "options", "profile", "answers", "ai"]);
  return { queue: [], index: 0, tabId: null, running: false, results: [], ...s, options: { ...DEFAULTS, ...(s.options || {}) } };
}

async function pushResultsToApp() {
  const { results = [] } = await chrome.storage.local.get("results");
  if (!results.length) return;
  for (const t of await chrome.tabs.query({ url: APP_URLS })) {
    chrome.tabs.sendMessage(t.id, { type: "results", results }).catch(() => {});
  }
}

async function record(appId, status, extra = {}) {
  const s = await state();
  const results = s.results.filter((r) => r.appId !== appId);
  results.push({ appId, status, at: new Date().toISOString(), ...extra });
  await set({ results });
  pushResultsToApp();
}

async function openCurrent() {
  const s = await state();
  const item = s.queue[s.index];
  if (!item) { await set({ running: false }); return null; }
  if (s.tabId !== null) {
    try { await chrome.tabs.update(s.tabId, { url: item.url, active: true }); return item; } catch { /* tab was closed */ }
  }
  const tab = await chrome.tabs.create({ url: item.url, active: true });
  await set({ tabId: tab.id });
  return item;
}

async function advance(reason) {
  const s = await state();
  const next = s.index + 1;
  await set({ index: next });
  if (next >= s.queue.length) {
    await set({ running: false });
    return { done: true, reason };
  }
  await openCurrent();
  return { done: false };
}

// ---- AI answers for free-text questions -----------------------------------------

const ANSWER_SCHEMA = {
  type: "object",
  properties: { answers: { type: "array", items: { type: "object", properties: { id: { type: "string" }, answer: { type: "string" } }, required: ["id", "answer"] } } },
  required: ["answers"],
};

const ANSWER_SYSTEM = `You fill in a job application form for a candidate, using their resume and the job description.
Answer each question truthfully from the resume, in the first person, specific to this job and company.
Keep each answer within its max_length (characters) and usually 40-120 words for open questions; one short phrase for short fields.
If a question asks for a fact that is not in the resume or the saved answers (e.g. a reference's phone number, a passport number),
return an empty string for it. Never invent employers, degrees or numbers.`;

async function aiAnswers(ai, item, profile, answers, questions) {
  const input = `<resume>\n${JSON.stringify(item.resume || {}, null, 1)}\n</resume>\n\n<saved_answers>\n${JSON.stringify(answers || {}, null, 1)}\n</saved_answers>\n\n` +
    `<job>\nTitle: ${item.title}\nCompany: ${item.company}\n\n${(item.jd || "").slice(0, 12000)}\n</job>\n\n<cover_letter>\n${item.coverLetter || ""}\n</cover_letter>\n\n` +
    `<questions>\n${JSON.stringify(questions, null, 1)}\n</questions>`;
  if (ai.provider === "gemini") {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": ai.geminiKey },
      body: JSON.stringify({ model: ai.smart, input, system_instruction: ANSWER_SYSTEM, store: false,
        generation_config: { thinking_level: "low" }, response_format: { type: "text", mime_type: "application/json", schema: ANSWER_SCHEMA } }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d?.error?.message || `Gemini error ${r.status}`);
    const text = (d.steps || []).filter((x) => x.type === "model_output").flatMap((x) => x.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)).answers || [];
  }
  if (ai.provider === "claude") {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": ai.anthropicKey, "anthropic-version": "2026-10-21",
        "anthropic-dangerous-direct-browser-access": "true" },
      body: JSON.stringify({ model: ai.smart, max_tokens: 4000, system: ANSWER_SYSTEM, messages: [{ role: "user", content: input }],
        output_config: { effort: "low", format: { type: "json_schema", schema: ANSWER_SCHEMA } } }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d?.error?.message || `Claude error ${r.status}`);
    return JSON.parse((d.content || []).find((c) => c.type === "text")?.text || "{}").answers || [];
  }
  return [];
}

// ---- messages ---------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    const s = await state();
    switch (msg.type) {
      // from the web app (via bridge.js)
      case "start": {
        await set({ queue: msg.queue, index: 0, running: true, profile: msg.profile, answers: msg.answers, ai: msg.ai, tabId: null });
        await openCurrent();
        return { ok: true, count: msg.queue.length };
      }
      case "status":
        return { running: s.running, index: s.index, total: s.queue.length, current: s.queue[s.index]?.title || "", options: s.options, version: chrome.runtime.getManifest().version };
      case "ack": {
        const left = s.results.filter((r) => !msg.appIds.includes(r.appId));
        await set({ results: left });
        return { ok: true };
      }
      case "pull":
        return { results: s.results };

      // from the form page (apply.js)
      case "whoami": {
        if (!s.running || !sender.tab || sender.tab.id !== s.tabId) return { active: false };
        const item = s.queue[s.index];
        return { active: true, item, profile: s.profile, answers: s.answers, options: s.options, pos: s.index + 1, total: s.queue.length, hasAI: !!(s.ai && s.ai.provider !== "none") };
      }
      case "answers": {
        if (!s.ai || s.ai.provider === "none") return { answers: [] };
        try { return { answers: await aiAnswers(s.ai, s.queue[s.index], s.profile, s.answers, msg.questions) }; }
        catch (e) { return { answers: [], error: String(e.message || e) }; }
      }
      case "submitted": {
        const item = s.queue[s.index];
        if (!item || (msg.appId && msg.appId !== item.appId)) return { ok: false };
        const { autoClicked } = await chrome.storage.local.get("autoClicked");
        await record(item.appId, "applied", { auto: !!msg.auto || autoClicked === item.appId });
        await set({ autoClicked: null });
        setTimeout(() => advance("submitted"), 2500);
        return { ok: true, last: s.index + 1 >= s.queue.length };
      }
      case "autoclick": await set({ autoClicked: s.queue[s.index]?.appId || null }); return { ok: true };
      case "skip": {
        const item = s.queue[s.index];
        if (item) await record(item.appId, "skipped");
        return advance("skipped");
      }
      case "pause": await set({ running: false }); return { ok: true };
      case "resume": await set({ running: true }); await openCurrent(); return { ok: true };
      case "stop": await set({ running: false, queue: [], index: 0 }); return { ok: true };
      case "options": await set({ options: { ...s.options, ...msg.options } }); return { ok: true };
      default: return { error: "unknown message" };
    }
  })().then(reply, (e) => reply({ error: String(e) }));
  return true; // async reply
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const s = await state();
  if (tabId === s.tabId) await set({ tabId: null, running: false });
});
