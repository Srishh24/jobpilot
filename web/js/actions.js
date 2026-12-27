// Things the app does with jobs and applications (AI scoring, tailoring, status changes).

import { aiEnabled, aiLabel, analyze, refine, screenJobs, tailor } from "./ai.js";
import { store } from "./store.js";
import { activity } from "./ui.js";
import { toast, uid } from "./util.js";

export const TRACKED = ["applied", "interview", "offer", "rejected", "no_response", "withdrawn"];
export const appFor = (jobId) => Object.values(store.apps).find((a) => a.job_id === jobId);

const listeners = new Set();
/** Views subscribe to re-render parts of the page when data changes. */
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const changed = (what) => listeners.forEach((fn) => { try { fn(what); } catch (e) { console.error(e); } });

export function applyTarget(job, analysis) {
  const email = job.apply_email || analysis?.apply_email;
  if (email) return { channel: "email", target: email };
  const direct = (job.apply || []).find((o) => o.direct)?.link;
  return { channel: "assisted", target: direct || job.url || (job.apply || [])[0]?.link || "" };
}

function needResume() {
  if (store.profile) return false;
  toast("Create your master resume first.", "warn");
  location.hash = "#/resume";
  return true;
}

const scoring = new Set();
const tried = new Set();         // asked this session but the AI skipped them: don't ask again until reload
const SCREEN_SIZE = 8;           // jobs per AI request
const ERROR_RETRY_MS = 60 * 60 * 1000;

/** A failed AI check is retried after an hour (errors used to stick forever and hid the job). */
export const recentError = (st) => !!(st?.error && st.error_at && Date.now() - st.error_at < ERROR_RETRY_MS);
/** st: the job's saved state, if the caller already has it (reading it from storage per job is slow). */
export const canScore = (job, st = store.jobState[job.id]) => !scoring.has(job.id) && !tried.has(job.id) && !recentError(st);
/** The AI was asked about this job this session but left it out of its answer. */
export const wasSkipped = (id) => tried.has(id);
/** Forget failures and skips so these jobs are checked again. */
export function retryFailed(ids) {
  ids.forEach((id) => tried.delete(id));
  store.patchJobStates(Object.fromEntries(ids.map((id) => [id, { error: "", error_at: 0 }])));
}

/** Set when the AI is unavailable (busy, rate-limited, out of quota, bad key); cleared when a check succeeds. */
export let scoringProblem = null;

/** Score jobs with the AI in the background, several per request. Returns {scored, problem}. */
export async function scoreJobs(jobs, { quiet = false } = {}) {
  const s = store.settings, resume = store.profile;
  if (!resume || !aiEnabled(s)) return { scored: 0, problem: null };
  const states = store.jobState;
  const todo = jobs.filter((j) => canScore(j, states[j.id]));
  if (!todo.length) return { scored: 0, problem: scoringProblem };
  todo.forEach((j) => scoring.add(j.id));
  const act = quiet ? null : activity(`Checking ${todo.length} job${todo.length > 1 ? "s" : ""} against your resume`);
  let scored = 0, done = 0;
  const batches = [];
  for (let i = 0; i < todo.length; i += SCREEN_SIZE) batches.push(todo.slice(i, i + SCREEN_SIZE));
  try {
    // Two requests at a time (the AI layer also limits concurrency for the free tier).
    let stop = null, fails = 0;
    const run = async (batch, depth = 0) => {
      if (stop) return;
      act?.step(`Reading ${batch.length} job descriptions…`);
      try {
        const byId = await screenJobs(resume, batch, s, { onThought: act ? (t) => act.thought(t) : undefined });
        const states = store.jobState, patches = {};
        for (const j of batch) {
          const a = byId[j.id];
          if (!a) { tried.add(j.id); continue; }
          patches[j.id] = { analysis: a, ai_score: a.match_score, error: "", error_at: 0, ...(states[j.id]?.status === "skipped" ? {} : { status: "analyzed" }) };
          scored++;
        }
        store.patchJobStates(patches);
        scoringProblem = null;
        changed({ job: batch[0].id, batch: true });
      } catch (e) {
        if (["quota", "key", "busy", "rate", "network"].includes(e.kind)) { stop = e; return; }
        // A cut-off or malformed answer usually means too much text at once: try once more in two halves.
        if (depth === 0 && batch.length > 1) {
          const half = Math.ceil(batch.length / 2);
          await run(batch.slice(0, half), 1);
          await run(batch.slice(half), 1);
          return;
        }
        // The same error on every request (e.g. the AI rejects the request) is a problem with the AI, not these jobs.
        if (++fails >= 2 && !scored) { stop = e; return; }
        const at = Date.now();
        store.patchJobStates(Object.fromEntries(batch.map((j) => [j.id, { error: e.message, error_at: at }])));
        changed({ job: batch[0].id, batch: true });
      }
      if (!depth) act?.progress(++done / batches.length);
    };
    const queue = [...batches];
    await Promise.all([0, 1].map(async () => { while (queue.length && !stop) await run(queue.shift()); }));
    if (stop) {
      scoringProblem = { message: stop.message, kind: stop.kind, at: Date.now() };
      act?.fail(stop.message);
      if (quiet) toast(stop.message, "warn", 8000);
      changed({ scoring: true });
      return { scored, problem: scoringProblem };
    }
    act?.done(`Checked ${scored} job${scored === 1 ? "" : "s"}.`);
    return { scored, problem: null };
  } finally { todo.forEach((j) => scoring.delete(j.id)); }
}

function saveDraft(job, existing, analysis, res, aiScore) {
  const { channel, target } = applyTarget(job, analysis);
  const now = new Date().toISOString();
  const app = { id: existing?.id || uid(), job_id: job.id, job: { ...job }, analysis, ai_score: aiScore,
    resume: res.resume, added_skills: res.added, cover_letter: res.cover_letter, email_subject: res.email_subject, model: res.model,
    channel, apply_target: target, status: "draft", notes: existing?.notes || "", history: existing?.history || [],
    chat: existing?.chat || [], created_at: existing?.created_at || now, updated_at: now, applied_at: null };
  store.saveApp(app);
  store.setJobState(job.id, { status: "queued", error: "" });
  changed({ app: app.id });
  return app;
}

/** A keyword-mode draft (no AI call), to be finished in ChatGPT / Gemini / Claude.ai on the application page. */
async function keywordDraft(job, existing, analysis) {
  const kw = { ...store.settings, provider: "none" }, resume = store.profile;
  const an = analysis || await analyze(resume, job, kw);
  const res = await tailor(resume, job, an, kw);
  return saveDraft(job, existing, an, { ...res, model: "keyword mode" }, an.keyword_only ? null : an.match_score);
}

/** Skip the built-in AI: make a draft and open it with the copy-paste ChatGPT box. */
export async function tailorWithChat(job) {
  if (needResume()) return null;
  const existing = appFor(job.id);
  if (existing) { location.hash = `#/app/${existing.id}?chat=1`; return existing.id; }
  const app = await keywordDraft(job, null, store.jobState[job.id]?.analysis);
  location.hash = `#/app/${app.id}?chat=1`;
  return app.id;
}

// Still looking at this job (it's in the URL, or it's the first job Discover opened by default)?
const stillOnJob = (job) => location.hash.includes(job.id) || (location.hash.startsWith("#/discover") && !location.hash.includes("job="));

/** Tailor one job: analyse (if needed), tailor, save as a draft application. Returns the app id. */
export async function tailorJob(job, { open = true } = {}) {
  if (needResume()) return null;
  const s = store.settings, resume = store.profile, ai = aiEnabled(s);
  const existing = appFor(job.id);
  if (existing && existing.status !== "draft") { location.hash = `#/app/${existing.id}`; return existing.id; }
  const act = activity(`Tailoring for ${job.company || job.title}`, { cancellable: ai });
  let analysis = null;
  try {
    const st = store.jobState[job.id] || {};
    analysis = st.analysis;
    if (!analysis || (ai && analysis.keyword_only)) {
      act.step(ai ? "Reading the job description and comparing it with your resume…" : "Matching your skills to the job…");
      analysis = await analyze(resume, job, s, { onThought: (t) => act.thought(t), signal: act.signal });
      store.setJobState(job.id, { analysis, ai_score: ai ? analysis.match_score : null, status: "analyzed", error: "" });
    }
    act.progress(0.35);
    act.step(ai ? `Rewriting your resume for this role (${aiLabel(s)})…` : "Reordering your resume around the job's skills…");
    const res = await tailor(resume, job, analysis, s, {
      onThought: (t) => act.thought(t), onStatus: (m) => act.step(m), signal: act.signal,
      onText: (_d, all) => act.progress(Math.min(0.95, 0.35 + all.length / 9000)),
    });
    const app = saveDraft(job, existing, analysis, res, ai ? analysis.match_score : null);
    act.done(ai ? `Resume rewritten · ${res.added.length} skill${res.added.length === 1 ? "" : "s"} added to prepare` : "Resume ready (keyword mode)",
      `#/app/${app.id}`, "Open application");
    if (open && stillOnJob(job)) location.hash = `#/app/${app.id}`;
    return app.id;
  } catch (e) {
    if (e.name === "AbortError") { act.fail("Stopped."); return null; }
    if (!ai) {
      act.fail(e.message);
      store.setJobState(job.id, { error: e.message });
      changed({ job: job.id });
      return null;
    }
    // The AI failed (busy, rate limit, quota…): keep a keyword-mode draft so you can finish it in ChatGPT.
    const app = await keywordDraft(job, existing, analysis && !analysis.keyword_only ? analysis : null);
    act.done(`${e.message} Saved a draft: paste the prompt into ChatGPT on the next page.`, `#/app/${app.id}?chat=1`, "Finish with ChatGPT");
    if (open && stillOnJob(job)) location.hash = `#/app/${app.id}?chat=1`;
    return app.id;
  }
}

export async function tailorMany(jobs) {
  for (const j of jobs) await tailorJob(j, { open: false });
}

/** Revise a draft with an instruction. */
export async function refineApp(appId, instruction) {
  const a = store.apps[appId], s = store.settings;
  if (!a || !store.profile) return false;
  if (!aiEnabled(s)) { toast("Connect a free Gemini key in Settings to refine with AI.", "warn"); return false; }
  const act = activity(`Refining: “${instruction.slice(0, 50)}”`, { cancellable: true });
  try {
    act.step("Revising your resume…");
    const res = await refine(store.profile, a, a.job, instruction, s, { onThought: (t) => act.thought(t), onStatus: (m) => act.step(m), signal: act.signal });
    const prev = { resume: a.resume, cover_letter: a.cover_letter, added_skills: a.added_skills, model: a.model, at: a.updated_at };
    store.saveApp({ ...a, resume: res.resume, added_skills: res.added, cover_letter: res.cover_letter || a.cover_letter,
      email_subject: res.email_subject || a.email_subject, model: res.model, updated_at: new Date().toISOString(),
      history: [...(a.history || []), { instruction, ...prev }].slice(-5) });
    changed({ app: appId });
    act.done("Done. Your resume was updated.");
    return true;
  } catch (e) {
    act.fail(e.name === "AbortError" ? "Stopped." : e.message);
    return false;
  }
}

export function undoRefine(appId) {
  const a = store.apps[appId];
  const last = a?.history?.at(-1);
  if (!last) return;
  store.saveApp({ ...a, resume: last.resume, cover_letter: last.cover_letter, added_skills: last.added_skills, model: last.model,
    updated_at: new Date().toISOString(), history: a.history.slice(0, -1) });
  changed({ app: appId });
}

export function setStatus(appId, status) {
  const a = store.apps[appId];
  if (!a) return;
  const now = new Date().toISOString();
  const next = { ...a, status, updated_at: now };
  if (status !== "draft" && !a.applied_at) next.applied_at = now;
  store.saveApp(next);
  store.setJobState(a.job_id, { status: status === "draft" ? "queued" : "applied" });
  changed({ app: appId });
}

export function discard(appId) {
  const a = store.apps[appId];
  if (!a) return;
  store.deleteApp(appId);
  store.setJobState(a.job_id, { status: "skipped" });
  changed({ app: appId });
}
