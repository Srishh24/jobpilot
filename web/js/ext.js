// Talks to the JobPilot Apply browser extension (extension/bridge.js) with window.postMessage.

import { setStatus, changed } from "./actions.js";
import { aiStatus } from "./llm.js";
import { resumeBlob } from "./pdf.js";
import { store } from "./store.js";
import { slug, toast } from "./util.js";

export const SUPPORTED_HOSTS = ["job-boards.greenhouse.io", "boards.greenhouse.io", "jobs.lever.co", "jobs.ashbyhq.com"];
export const ZIP_URL = "jobpilot-extension.zip";

let info = null;                // last "hello" from the extension
const waiters = [];

export const extInfo = () => info;
export const extInstalled = () => !!info;

export function canAutoApply(app) {
  try { return app.channel !== "email" && SUPPORTED_HOSTS.includes(new URL(app.apply_target).hostname); } catch { return false; }
}

function post(msg) { window.postMessage({ source: "jobpilot-app", ...msg }, location.origin); }

/** Resolves true if the extension answers within ms. */
export function detect(ms = 800) {
  if (info) return Promise.resolve(true);
  return new Promise((resolve) => {
    waiters.push(resolve);
    post({ type: "ping" });
    setTimeout(() => resolve(!!info), ms);
  });
}

async function toBase64(blob) {
  const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
  return String(url).split(",")[1];
}

/** Send the chosen draft applications to the extension and start applying. */
export async function startApplying(appIds) {
  if (!(await detect())) { location.hash = "#/extension"; return false; }
  const apps = appIds.map((id) => store.apps[id]).filter((a) => a && a.status === "draft" && canAutoApply(a));
  if (!apps.length) { toast("None of the selected applications can be filled by the extension (it supports Greenhouse, Lever and Ashby forms).", "warn", 8000); return false; }
  const s = store.settings, st = aiStatus(s);
  const queue = [];
  for (const a of apps) {
    queue.push({ appId: a.id, url: a.apply_target, title: a.job.title, company: a.job.company, location: a.job.location || "", jd: (a.job.description || "").slice(0, 15000),
      resume: a.resume, coverLetter: a.cover_letter, pdf: await toBase64(await resumeBlob(a.resume)),
      pdfName: `${slug(a.resume.name)}_Resume_${slug(a.job.company || a.job.title)}.pdf` });
  }
  const profile = apps[0].resume;
  const answers = { ...s.answers, location: s.answers?.location || profile.contact?.location || "" };
  const ai = st.on ? { provider: st.id, smart: st.smart, geminiKey: s.geminiKey, anthropicKey: s.anthropicKey } : { provider: "none" };
  post({ type: "start", queue, profile, answers, ai });
  toast(`Opening ${queue.length} application${queue.length > 1 ? "s" : ""} in a new tab…`, "ok");
  return true;
}

function applyResults(results) {
  const done = [];
  for (const r of results || []) {
    const a = store.apps[r.appId];
    done.push(r.appId);
    if (!a) continue;
    if (r.status === "applied" && a.status === "draft") {
      setStatus(r.appId, "applied");
      store.saveApp({ ...store.apps[r.appId], applied_at: r.at, notes: `${a.notes ? a.notes + "\n" : ""}Applied with the JobPilot extension${r.auto ? " (auto-submitted)" : ""}.` });
      toast(`✅ Applied to ${a.job.company}`, "ok");
    }
  }
  if (done.length) { post({ type: "ack", appIds: done }); changed({ apps: true }); }
}

window.addEventListener("message", (ev) => {
  if (ev.source !== window || ev.origin !== location.origin) return;
  const m = ev.data;
  if (!m || m.source !== "jobpilot-ext") return;
  if (m.type === "hello") {
    const first = !info;
    info = m;
    waiters.splice(0).forEach((w) => w(true));
    if (first) { post({ type: "pull" }); changed({ ext: true }); }
  } else if (m.type === "results") applyResults(m.results);
  else if (m.type === "error") toast(`Extension: ${m.message}`, "err");
});
post({ type: "ping" });
