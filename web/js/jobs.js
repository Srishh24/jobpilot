// Loads the published job files, adds your own jobs, and scores everything against your resume.

import { store } from "./store.js";
import { findApplyEmail, keywordMatch, titleExcluded } from "./match.js";

let meta = null, metaAt = 0;
const regionCache = new Map(); // region id -> jobs[]
const RECHECK_MS = 10 * 60 * 1000;

/** Job data is re-published every few hours; a tab left open checks for a new version every 10 minutes. */
export async function loadMeta() {
  if (meta && Date.now() - metaAt < RECHECK_MS) return meta;
  let next = null;
  try {
    const r = await fetch("data/meta.json", { cache: "no-cache" });
    next = r.ok ? await r.json() : null;
  } catch { /* offline: keep what we have */ }
  metaAt = Date.now();
  if (!next) return meta || (meta = { regions: {}, total: 0 });
  if (meta && next.updated_at !== meta.updated_at) regionCache.clear();  // new jobs were published
  meta = next;
  return meta;
}

async function loadRegion(id) {
  if (regionCache.has(id)) return regionCache.get(id);
  let jobs = [];
  try {
    const r = await fetch(`data/jobs-${encodeURIComponent(id)}.json`, { cache: "no-cache" });
    if (r.ok) jobs = (await r.json()).map((j) => ({ ...j, location: String(j.location || "").replace(/\s*,(\s*,)+/g, ",").replace(/^[\s,]+|[\s,]+$/g, "") }));
  } catch { /* region file missing */ }
  regionCache.set(id, jobs);
  return jobs;
}

/** All jobs in the regions you chose, plus jobs you added; deduped by id. */
export async function loadJobs(regions) {
  await loadMeta();
  const lists = await Promise.all(regions.map(loadRegion));
  const byId = new Map();
  for (const j of store.extraJobs) byId.set(j.id, j);
  for (const list of lists) for (const j of list) if (!byId.has(j.id)) byId.set(j.id, j);
  return [...byId.values()];
}

export function findJob(id) {
  const extra = store.extraJobs.find((j) => j.id === id);
  if (extra) return extra;
  for (const list of regionCache.values()) { const j = list.find((x) => x.id === id); if (j) return j; }
  const app = Object.values(store.apps).find((a) => a.job?.id === id);
  return app?.job || null;
}

const scoreCache = new Map();
let lastSkills = null, skillsKey = "";
export function score(job, resume, settings) {
  // The resume object is re-read from storage on every page, so compare its content (hashed once per object).
  if (resume?.skills !== lastSkills) {
    lastSkills = resume?.skills;
    const raw = resume ? `${JSON.stringify(resume.skills)}|${resume.headline}|${JSON.stringify(resume.experience?.map((e) => [e.start, e.end]))}` : "";
    skillsKey = `${raw.length}:${hash(raw)}`;
  }
  const key = `${job.id}|${skillsKey}|${settings.targetRoles.join()}`;
  let s = scoreCache.get(key);
  if (!s) { s = resume ? keywordMatch(resume, settings, job.title, job.description) : { score: 0, matched: [] }; scoreCache.set(key, s); }
  return s;
}
export const clearScores = () => scoreCache.clear();
function hash(str) { let h = 0; for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0; return h; }

export function visible(job, settings) {
  if (titleExcluded(job.title, settings)) return false;
  const days = Number(settings.postedWithinDays) || 0;
  if (days && job.source !== "manual") {
    const when = Date.parse(job.posted_at || job.first_seen || "");
    if (!Number.isNaN(when) && Date.now() - when > days * 86400000) return false;
  }
  return true;
}

async function sha12(s) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export const dedupKey = (title, company, location) => `${norm(title)}|${norm(company)}|${norm(location).split(" ")[0] || ""}`;

export async function makeJob(fields) {
  const key = dedupKey(fields.title, fields.company, fields.location);
  const now = new Date().toISOString();
  return { id: await sha12(key), key, source: "manual", regions: [], apply: [], remote: false, salary: "", employment_type: "",
    posted_at: now, first_seen: now, last_seen: now, ...fields, apply_email: fields.apply_email || findApplyEmail(fields.description) };
}

/** Live JSearch query with your own RapidAPI key (Google for Jobs: LinkedIn, Naukri, Indeed, ...). */
export async function liveSearch(query, settings, datePosted = "week") {
  const url = new URL("https://jsearch.p.rapidapi.com/search");
  url.search = new URLSearchParams({ query, page: "1", num_pages: "1", country: "in", date_posted: datePosted });
  const r = await fetch(url, { headers: { "X-RapidAPI-Key": settings.rapidapiKey, "X-RapidAPI-Host": "jsearch.p.rapidapi.com" } });
  if (!r.ok) throw new Error(`JSearch error ${r.status}${r.status === 403 ? " (check your key / subscribe to JSearch)" : ""}`);
  let data = (await r.json()).data || [];
  if (!Array.isArray(data)) data = data.jobs || [];
  const out = [];
  for (const j of data) {
    const location = j.job_location || [j.job_city, j.job_state].filter(Boolean).join(", ");
    const apply = (j.apply_options || []).filter((o) => o.apply_link).map((o) => ({ publisher: o.publisher || "", link: o.apply_link, direct: !!o.is_direct }));
    out.push(await makeJob({ source: "jsearch", title: j.job_title || "", company: j.employer_name || "", location,
      description: j.job_description || "", url: j.job_apply_link || apply[0]?.link || "", publisher: j.job_publisher || "",
      apply, remote: !!j.job_is_remote, posted_at: j.job_posted_at_datetime_utc || new Date().toISOString() }));
  }
  return out;
}
