// Home (dashboard), Discover (job list + detail), Add a job.

import { aiEnabled, analyze } from "./ai.js";
import { appFor, canScore, changed, onChange, recentError, retryFailed, scoreJobs, scoringProblem, tailorJob, tailorMany, tailorWithChat, wasSkipped } from "./actions.js";
import { coachHtml, mountCoach } from "./coach.js";
import { findJob, liveSearch, loadJobs, loadMeta, makeJob, score, visible } from "./jobs.js";
import { aiStatus } from "./llm.js";
import { candidateYears, requiredYears } from "./match.js";
import { store } from "./store.js";
import { chips, empty, ext, highlight, ring } from "./ui.js";
import { ago, day, html, toast } from "./util.js";

const SOURCES = { boards: "Company career sites", jsearch: "LinkedIn / Naukri / Indeed", jboard: "JoinDevOps", adzuna: "Adzuna", jooble: "Jooble", manual: "Added by me" };
const isBoard = (src) => !["jsearch", "jboard", "adzuna", "jooble", "manual"].includes(src);
const via = (j) => (j.publisher || j.source || "").replace(/ careers \((.*)\)/, " · $1");
const firstName = () => (store.profile?.name || "").replace(/^\[.*\]$/, "").split(/\s+/)[0];

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

/** Score + status for every visible job in the chosen regions. */
async function rowsFor(settings, regions = settings.regions) {
  const resume = store.profile;
  const all = await loadJobs(regions.length ? regions : ["ncr"]);
  const state = store.jobState;
  const apps = new Map(Object.values(store.apps).map((a) => [a.job_id, a]));
  return all.filter((j) => visible(j, settings)).map((j) => {
    const st = state[j.id] || {}, app = apps.get(j.id), sc = score(j, resume, settings);
    const status = app ? (app.status === "draft" ? "queued" : "applied") : st.status || "new";
    const ai = st.analysis && !st.analysis.keyword_only ? st.ai_score : null;
    return { j, st, app, status, kw: sc.score, matched: sc.matched, ai, best: ai ?? sc.score,
      fresh: store.prevVisit && (j.first_seen || "") > store.prevVisit };
  });
}

const open = (r) => ["new", "analyzed"].includes(r.status);

// ---- Home -----------------------------------------------------------------------

function onboarding(s, meta) {
  const st = aiStatus(s);
  const steps = [
    [!!store.profile, "Create your master resume", "Upload your PDF or Word resume, or type your skills.", "#/resume", "Create resume"],
    [st.on, "Connect a free AI", "Unlocks AI match scores, real resume rewriting and your interview coach. Free with a Google account.", "#/settings?focus=ai", "Connect AI"],
    [s.regions.length > 0 && store.settings !== null && localStorage.getItem("jobpilot.settings") !== null, "Choose your cities", `Delhi NCR is selected. ${Object.keys(meta.regions || {}).length} regions available.`, "#/settings?focus=where", "Choose"],
    [Object.keys(store.apps).length > 0, "Tailor your first application", "Pick a job, let the AI rewrite your resume, review and apply.", "#/discover", "Find jobs"],
  ];
  const done = steps.filter((x) => x[0]).length;
  if (done === steps.length) return "";
  return html`<section class="card onboarding">
    <div class="row spread"><h2 class="m0">Get set up</h2><span class="muted small">${done} of ${steps.length} done</span></div>
    <div class="bar"><span style="width:${(done / steps.length) * 100}%"></span></div>
    <ol class="checklist">${steps.map(([ok, t, d, href, cta]) => html`<li class="${ok ? "ok" : ""}">
      <span class="tick">${ok ? "✓" : ""}</span><div><b>${t}</b><div class="small muted">${d}</div></div>
      ${ok ? "" : html`<a class="btn ${steps.find((x) => !x[0])[1] === t ? "primary" : ""}" href="${href}">${cta}</a>`}</li>`)}</ol></section>`;
}

function pickCard(r) {
  const a = r.st.analysis && !r.st.analysis.keyword_only ? r.st.analysis : null;
  return html`<a class="pick" href="#/discover?job=${r.j.id}">
    ${ring(r.ai ?? r.kw, 46, r.ai !== null ? "AI match" : "Keyword match")}
    <div class="pick-body"><b>${r.j.title}</b><div class="small muted">${r.j.company} · ${r.j.location}</div>
      <div class="small reason">${a ? html`✨ ${a.match_reasons}` : r.matched.length ? html`Matches ${r.matched.slice(0, 4).join(", ")}` : ""}</div></div>
    ${r.fresh ? html`<span class="badge new">New</span>` : ""}</a>`;
}

export async function home() {
  const s = store.settings, meta = await loadMeta(), st = aiStatus(s);
  const apps = Object.values(store.apps);
  const name = firstName();
  let rows = store.profile ? await rowsFor(s) : [];
  const fresh = rows.filter((r) => r.fresh && open(r) && r.kw >= s.minKeyword).length;
  // With AI on, AI-checked jobs rated well come first and AI-checked low scorers are left out; unchecked keyword
  // matches only fill the remaining places until the AI has checked them (a keyword 100 must not outrank an AI 80).
  const gate = st.on && s.autoPicks;
  const pickable = (r) => open(r) && r.kw >= s.minKeyword && (!gate || r.ai === null || r.ai >= s.minAiScore);
  const rank = (a, b) => (gate ? (b.ai !== null) - (a.ai !== null) : 0) || b.best - a.best || b.kw - a.kw;
  const topPicks = (list) => list.filter(pickable).sort(rank);
  const candidates = topPicks(rows);
  const picks = candidates.slice(0, 6);
  const drafts = apps.filter((a) => a.status === "draft");
  const stale = apps.filter((a) => a.status === "applied" && Date.now() - Date.parse(a.applied_at || a.updated_at) > 7 * 864e5);
  const interviews = apps.filter((a) => a.status === "interview");

  return { html: html`
    <div class="hero">
      <div><h1>${greeting()}${name ? `, ${name}` : ""} 👋</h1>
        <p class="sub">${meta.updated_at ? html`Jobs refreshed ${ago(meta.updated_at)} from ${meta.boards || "70+"} career sites and job portals. They update automatically every 6 hours.` : "Jobs are being collected for the first time."}</p></div>
      <span class="ai-pill ${st.on ? "on" : ""}">${st.on ? html`✨ AI on · ${st.name}${st.free ? " (free)" : ""}` : "AI off"}</span>
    </div>
    ${onboarding(s, meta)}
    ${store.profile ? html`
    <div class="tiles">
      <a class="tile" href="#/discover?sort=newest"><b>${fresh}</b><span>New matches since your last visit</span></a>
      <a class="tile" href="#/apps"><b>${drafts.length}</b><span>Ready to apply</span></a>
      <a class="tile" href="#/apps"><b>${apps.length - drafts.length}</b><span>Applied</span></a>
      <a class="tile" href="#/apps"><b>${interviews.length}</b><span>Interviews</span></a>
    </div>
    <section class="card">
      <div class="row spread"><h2 class="m0">${st.on ? "✨ AI picks for you" : "Top matches for you"}</h2><a href="#/discover">See all ${candidates.length} →</a></div>
      ${st.on ? html`<p class="small muted">Jobs ${st.name} rated ${s.minAiScore}+ against your whole resume. Jobs without ✨ aren't checked yet.</p>`
              : html`<p class="small muted">Ranked by keyword match. <a href="#/settings?focus=ai">Connect a free AI</a> and it reads every job and explains the fit.</p>`}
      <div class="picks" id="picks">${picks.length ? picks.map(pickCard) : empty("🔎", "No matches yet", "Add more skills to your resume, or choose more cities in Settings.")}</div>
    </section>
    ${drafts.length || stale.length ? html`<section class="card"><h2 class="m0">Next steps</h2><ul class="todo">
      ${drafts.slice(0, 4).map((a) => html`<li>📝 <a href="#/app/${a.id}">Review and send your application to <b>${a.job.company}</b></a> <span class="muted small">${a.job.title}</span></li>`)}
      ${stale.slice(0, 4).map((a) => html`<li>⏰ <a href="#/app/${a.id}?tab=coach">Follow up with <b>${a.job.company}</b></a> <span class="muted small">applied ${ago(a.applied_at)}, no update yet</span></li>`)}
    </ul></section>` : ""}` : ""}`,
  mount(el) {
    if (!st.on || !s.autoPicks || !store.profile) return;
    let live = true, timer = 0;
    const repaint = async () => {
      rows = await rowsFor(store.settings);
      const top = topPicks(rows).slice(0, 6), box = el.querySelector("#picks");
      if (box) box.innerHTML = top.length ? top.map(pickCard).map((x) => x.s).join("") : empty("🔎", "No matches yet", "Add more skills to your resume, or choose more cities in Settings.").s;
      return top;
    };
    const off = onChange(() => { clearTimeout(timer); timer = setTimeout(repaint, 300); });
    // Check the unchecked picks; low scorers drop out and the next ones move up, so check those too (a few rounds at most).
    (async () => {
      let top = picks;
      for (let round = 0; round < 3 && live; round++) {
        const todo = top.filter((r) => r.ai === null && canScore(r.j, r.st)).map((r) => r.j);
        if (!todo.length) break;
        const res = await scoreJobs(todo, { quiet: round > 0 });
        if (res.problem || !live) break;
        top = await repaint();
      }
    })();
    return () => { live = false; off(); };
  } };
}

// ---- Discover ---------------------------------------------------------------------

function jobCard(r, selected) {
  return html`<li class="jcard ${selected ? "on" : ""} ${r.status === "skipped" ? "dim" : ""}" data-id="${r.j.id}">
    <label class="jcheck" title="Select"><input type="checkbox" name="ids" value="${r.j.id}"></label>
    <a href="#/discover?job=${r.j.id}" class="jlink">
      ${ring(r.ai ?? r.kw, 42, r.ai !== null ? "AI match score" : "Keyword match score (KW)")}
      <div class="jbody"><div class="jtitle">${r.j.title}</div>
        <div class="small muted">${r.j.company} · ${r.j.location}${r.j.remote ? " · remote" : ""}</div>
        <div class="jchips">${chips(r.matched.slice(0, 4))}${r.matched.length > 4 ? html`<span class="small muted">+${r.matched.length - 4}</span>` : ""}</div>
      </div>
      <div class="jmeta">${r.fresh ? html`<span class="badge new">New</span>` : ""}
        ${r.status === "queued" ? html`<span class="badge">Draft</span>` : r.status === "applied" ? html`<span class="badge ok">Applied</span>` : ""}
        ${r.ai !== null ? html`<span class="badge ai" title="Scored by AI">✨ AI</span>` : aiDown() ? html`<span class="badge" title="Keyword match only; the AI hasn't checked this job yet">not AI-checked</span>` : ""}
        <span class="small muted">${ago(r.j.posted_at || r.j.first_seen)}</span></div>
    </a></li>`;
}

const analyzing = new Set();
// The AI counts as unavailable for 15 minutes after a busy / rate-limit / quota error.
let lastAutoCheck = 0;
const aiDown = () => !!(scoringProblem && Date.now() - scoringProblem.at < 15 * 60 * 1000);

function insight(job, st) {
  const s = store.settings, a = st.analysis;
  const resume = store.profile, kw = score(job, resume, s);
  if (a && !a.keyword_only) {
    return html`<div class="insight">
      <div class="row">${ring(st.ai_score, 56, "AI match")}<div><b>AI fit analysis</b><div class="small muted">by ${a.model || aiStatus(s).fast}</div></div></div>
      ${a.summary ? html`<p>${a.summary}</p>` : ""}
      <p class="reason">✨ ${a.match_reasons}</p>
      <div class="grid2 tight">
        <div><div class="small muted">You have</div>${chips(kw.matched.slice(0, 12), "ok")}</div>
        <div><div class="small muted">You're missing</div>${a.missing_skills?.length ? chips(a.missing_skills, "miss") : html`<span class="small">Nothing major 🎉</span>`}</div>
      </div>
      <dl class="kv small"><dt>Experience asked</dt><dd>${a.experience_required || "Not stated"}${a.seniority && a.seniority !== "unknown" ? ` · ${a.seniority}` : ""}</dd>
        ${a.salary ? html`<dt>Salary</dt><dd>${a.salary}</dd>` : ""}
        <dt>Required</dt><dd>${chips(a.required_skills)}</dd>${a.nice_to_have?.length ? html`<dt>Nice to have</dt><dd>${chips(a.nice_to_have)}</dd>` : ""}</dl>
    </div>`;
  }
  if (aiEnabled(s) && resume) {
    return html`<div class="insight loading" data-analyzing="${job.id}"><div class="row"><span class="spinner"></span><b>AI is reading this job…</b></div>
      <div class="small muted thought">Comparing it with your resume.</div>${recentError(st) ? html`<p class="small danger">${st.error}</p>` : ""}</div>`;
  }
  return html`<div class="insight">
    <div class="row">${ring(kw.score, 56, "Keyword match")}<div><b>Keyword match</b><div class="small muted">${kw.matched.length} of your skills appear in this job</div></div></div>
    <div class="small muted">You have</div>${chips(kw.matched, "ok")}
    <div class="callout">✨ <a href="#/settings?focus=ai">Connect a free AI</a> to see the requirements, the skills you're missing and an honest fit score.</div></div>`;
}

function detailHtml(job) {
  if (!job) return empty("👈", "Pick a job", "Select a job on the left to see the AI's fit analysis and tailor your resume.");
  const st = store.jobState[job.id] || {}, app = appFor(job.id), s = store.settings;
  const kw = score(job, store.profile, s);
  return html`<div class="detail" data-job="${job.id}">
    <a class="back-mobile" href="#/discover">← All jobs</a>
    <h2 class="m0">${job.title}</h2>
    <p class="sub">${job.company} · ${job.location}${job.salary ? ` · ${job.salary}` : ""}<br><span class="small">via ${via(job)} · posted ${day(job.posted_at) || "–"}</span></p>
    <div class="row actions">
      ${app ? html`<a class="btn primary" href="#/app/${app.id}">${app.status === "draft" ? "📝 Open your tailored application" : "📂 View application"}</a>`
            : html`<button class="primary big" data-tailor>✨ Tailor my resume for this job</button>
                   <button data-chat title="Copy everything into ChatGPT, Gemini or Claude.ai yourself and paste the answer back">📋 Use ChatGPT instead</button>`}
      ${app ? "" : html`<button data-skip>${st.status === "skipped" ? "↩ Restore" : "Not interested"}</button>`}
      ${job.url ? ext(job.url, "Open posting ↗", "btn") : ""}
    </div>
    ${insight(job, st)}
    <details class="card flat" ${store.settings.coachOpen ? "open" : ""}><summary><b>🤖 Ask your AI coach about this job</b></summary>${coachHtml(job, { compact: true })}</details>
    <details class="card flat" open><summary><b>Job description</b> <span class="small muted">· your skills highlighted</span></summary>
      <div class="jd">${job.description ? highlight(job.description, [...kw.matched, ...(st.analysis?.missing_skills || [])]) : "No description from this source. Open the posting."}</div></details>
  </div>`;
}

function mountDetail(pane, job, rerenderCard) {
  if (!job) return;
  mountCoach(pane, job);
  pane.querySelector("[data-tailor]")?.addEventListener("click", (ev) => { ev.target.disabled = true; ev.target.textContent = "✨ Tailoring… (see the panel)"; tailorJob(job); });
  pane.querySelector("[data-chat]")?.addEventListener("click", (ev) => { ev.target.disabled = true; tailorWithChat(job); });
  pane.querySelector("[data-skip]")?.addEventListener("click", () => {
    const st = store.jobState[job.id] || {};
    store.setJobState(job.id, { status: st.status === "skipped" ? (st.analysis ? "analyzed" : "new") : "skipped" });
    toast(st.status === "skipped" ? "Restored." : "Hidden from your feed.", "ok");
    rerenderCard(job.id); pane.innerHTML = detailHtml(job).s; mountDetail(pane, job, rerenderCard);
  });
  const box = pane.querySelector(`[data-analyzing="${CSS.escape(job.id)}"]`);
  if (box && !analyzing.has(job.id) && !recentError(store.jobState[job.id])) {
    analyzing.add(job.id);
    let thought = "";
    analyze(store.profile, job, store.settings, { onThought: (t) => { thought = (thought + t).slice(-240); const el = box.querySelector(".thought"); if (el) el.textContent = `🧠 ${thought}`; } })
      .then((a) => store.setJobState(job.id, { analysis: a, ai_score: a.match_score, error: "", ...(open({ status: store.jobState[job.id]?.status || "new" }) ? { status: "analyzed" } : {}) }))
      .catch((e) => store.setJobState(job.id, { error: e.message, error_at: Date.now() }))
      .finally(() => {
        analyzing.delete(job.id);
        rerenderCard(job.id);
        const cur = pane.querySelector(".detail");
        if (cur?.dataset.job === job.id) { pane.innerHTML = detailHtml(job).s; mountDetail(pane, job, rerenderCard); }
      });
  }
}

export async function discover(q) {
  const s = store.settings, meta = await loadMeta();
  const regionIds = Object.keys(meta.regions || {});
  const region = q.get("region") || "";
  const regions = region ? [region] : s.regions;
  const st = aiStatus(s);
  // With AI on, "For you" lists only jobs the AI has already rated at or above the minimum.
  // Jobs not yet rated are checked in the background and appear once they pass.
  const gate = st.on && s.autoPicks && !!store.profile;
  const text = (q.get("q") || "").toLowerCase(), src = q.get("src") || "", sort = q.get("sort") || "best";
  const show = q.get("show") || "open", min = q.has("min") ? Number(q.get("min")) : gate ? s.minAiScore : s.minKeyword;
  const by = { best: (a, b) => b.best - a.best || b.kw - a.kw, newest: (a, b) => (b.j.first_seen || "").localeCompare(a.j.first_seen || "") || b.kw - a.kw,
    kw: (a, b) => b.kw - a.kw };
  // If the AI is unavailable, unchecked keyword matches are shown too (clearly labelled) so the page is never stuck empty.
  const passes = (r) => open(r) && (!gate ? r.kw >= min : r.ai !== null ? r.ai >= min : aiDown() && r.kw >= s.minKeyword);
  const waiting = (r) => gate && open(r) && r.ai === null && r.kw >= s.minKeyword && canScore(r.j, r.st);
  const filterRows = (all) => {
    let out = all.filter((r) => (show === "open" ? passes(r) : show === "skipped" ? r.status === "skipped" : show === "applied" ? ["queued", "applied"].includes(r.status) : true));
    if (src) out = out.filter((r) => (src === "boards" ? isBoard(r.j.source) : r.j.source === src));
    if (text) out = out.filter((r) => `${r.j.title} ${r.j.company} ${r.j.location} ${r.j.description}`.toLowerCase().includes(text));
    return out.sort(by[sort] || by.best);
  };
  // Jobs to check next: ones published in the last 3 days first (so new jobs show up), then the best keyword matches.
  const recent = (r) => Date.now() - Date.parse(r.j.first_seen || 0) < 3 * 864e5;
  const pendingOf = (all) => all.filter(waiting).filter((r) => !src || (src === "boards" ? isBoard(r.j.source) : r.j.source === src))
    .filter((r) => !text || `${r.j.title} ${r.j.company} ${r.j.location} ${r.j.description}`.toLowerCase().includes(text))
    .sort((a, b) => recent(b) - recent(a) || b.kw - a.kw);
  const allRows = await rowsFor(s, regions);
  const counts = { open: allRows.filter(passes).length, skipped: allRows.filter((r) => r.status === "skipped").length,
    applied: allRows.filter((r) => ["queued", "applied"].includes(r.status)).length };
  const rows = filterRows(allRows);
  const limit = Number(q.get("limit")) || 60;
  const shown = rows.slice(0, limit);
  const selId = q.get("job") || "";
  const selJob = selId ? findJob(selId) : shown[0]?.j;
  const qs = (patch) => "#/discover?" + new URLSearchParams(Object.entries({ ...Object.fromEntries(q), ...patch }).filter(([, v]) => v !== "")).toString();
  const ROUND = 16;                 // jobs per round: 2 AI requests of 8, sent together
  const AUTO_ROUNDS = 2, ENOUGH = 10; // on opening, check up to 32 jobs, stopping early once 10 pass
  const gated = gate && show === "open";
  const pending = gated ? pendingOf(allRows) : [];
  return { html: html`
    <div class="row spread"><div><h1>Discover jobs</h1>
      <p class="sub"><span id="nmatch">${rows.length}</span> matching jobs in ${region ? meta.regions?.[region]?.name : s.regions.map((r) => meta.regions?.[r]?.name?.split(" (")[0] || r).join(", ")}
        · updated ${ago(meta.updated_at)} · <a href="#/help">where jobs come from</a></p></div>
      <div class="row"><a class="btn" href="#/add">+ Add a job</a>
        ${gated ? html`<button id="scoreall" class="primary" ${pending.length ? "" : "hidden"}>✨ Check ${Math.min(ROUND, pending.length)} more with AI</button>` : ""}</div></div>
    ${gated ? html`<div class="small" id="gatestatus"></div>` : ""}
    ${s.rapidapiKey ? html`<form id="live" class="card flat row"><b>🔴 Live search</b><span class="small muted">LinkedIn, Naukri, Indeed… right now</span>
      <input type="text" name="query" value="${(s.targetRoles[0] || "jobs")} jobs in ${meta.regions?.[s.regions[0]]?.name?.split(" (")[0] || "Delhi NCR"}" class="grow"><button class="primary">Search</button></form>` : ""}
    <form id="filter" class="filters">
      <input type="search" name="q" value="${q.get("q") || ""}" placeholder="🔍  Search title, company, skill…" class="grow">
      <select name="region" aria-label="City"><option value="">My cities</option>${regionIds.map((id) => html`<option value="${id}" ${region === id ? "selected" : ""}>${meta.regions[id].name.split(" (")[0]}</option>`)}</select>
      <select name="src" aria-label="Source"><option value="">All sources</option>${Object.entries(SOURCES).map(([v, t]) => html`<option value="${v}" ${src === v ? "selected" : ""}>${t}</option>`)}</select>
      <select name="sort" aria-label="Sort">${[["best", "Best match"], ["newest", "Newest"], ["kw", "Keyword match"]].map(([v, t]) => html`<option value="${v}" ${sort === v ? "selected" : ""}>${t}</option>`)}</select>
      <input type="hidden" name="show" value="${show}"><input type="hidden" name="min" value="${min}">
    </form>
    <div class="tabs small">${[["open", html`For you (<span id="nopen">${counts.open}</span>)`], ["applied", `In progress (${counts.applied})`], ["skipped", `Hidden (${counts.skipped})`], ["all", "All"]]
      .map(([v, t]) => html`<a href="${qs({ show: v, job: "", limit: "" })}" class="${show === v ? "on" : ""}">${t}</a>`)}
      <span class="grow"></span><label class="inline small" title="${gate ? "Only show jobs the AI rated at least this high" : "Hide jobs with a lower keyword match"}">Min ${gate ? "AI" : "keyword"} match <input type="range" id="min" min="0" max="80" step="5" value="${min}"> <b id="minv">${min}</b></label></div>
    <div class="split">
      <div class="listpane">
        <div class="bulk" id="bulk" hidden><b id="nsel">0</b> selected <button class="primary small" id="bulk-tailor">✨ Tailor all</button><button class="small" id="bulk-skip">Hide</button></div>
        <ul class="jlist" id="jlist">${shown.map((r) => jobCard(r, selJob && r.j.id === selJob.id))}</ul>
        ${shown.length || gated ? "" : empty("🔍", "No jobs match", "Try another city, lower the minimum match, or add more skills to your resume.", html`<a class="btn" href="${qs({ min: 0, q: "", src: "" })}">Clear filters</a>`)}
        ${rows.length > limit ? html`<a class="btn wide" href="${qs({ limit: limit + 60 })}">Show more (${rows.length - limit})</a>` : ""}
      </div>
      <div class="detailpane ${selId ? "has" : ""}" id="detail">${store.profile ? detailHtml(selJob) : html`<div class="card">${empty("📄", "Create your resume first", "JobPilot matches and tailors jobs using your master resume.", html`<a class="btn primary" href="#/resume">Create my resume</a>`)}</div>`}</div>
    </div>`,
  mount(el) {
    const pane = el.querySelector("#detail"), list = el.querySelector("#jlist");
    const rowById = (id) => rows.find((r) => r.j.id === id);
    const rerenderCard = async (id) => {
      const fresh = (await rowsFor(store.settings, regions)).find((r) => r.j.id === id);
      const li = list.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (!fresh || !li) return;
      const sel = li.classList.contains("on");
      // An AI score below the minimum removes the job from "For you" (the open job stays until you pick another).
      if (show === "open" && !sel && !passes(fresh)) li.remove();
      else li.outerHTML = jobCard(fresh, sel).s;
    };
    if (store.profile && selJob) mountDetail(pane, selJob, rerenderCard);

    list.addEventListener("click", (ev) => {
      const a = ev.target.closest("a.jlink");
      if (!a || ev.metaKey || ev.ctrlKey) return;
      ev.preventDefault();
      const id = a.closest("li").dataset.id, job = rowById(id)?.j || findJob(id);
      list.querySelectorAll("li.on").forEach((x) => x.classList.remove("on"));
      a.closest("li").classList.add("on");
      history.replaceState(null, "", qs({ job: id }));
      pane.classList.add("has");
      pane.innerHTML = detailHtml(job).s;
      pane.scrollTop = 0;
      if (window.innerWidth < 900) window.scrollTo({ top: 0 });
      mountDetail(pane, job, rerenderCard);
    });
    const bulk = el.querySelector("#bulk");
    const selected = () => [...list.querySelectorAll("input[name=ids]:checked")].map((c) => c.value);
    list.addEventListener("change", () => { const n = selected().length; bulk.hidden = !n; el.querySelector("#nsel").textContent = n; });
    el.querySelector("#bulk-tailor").addEventListener("click", () => {
      const jobs = selected().map((id) => rowById(id)?.j).filter(Boolean);
      if (jobs.length > 10 && !confirm(`Tailor ${jobs.length} resumes one after another?`)) return;
      tailorMany(jobs);
      toast(`Tailoring ${jobs.length} resume(s). Watch the AI panel; they'll appear under Applications.`, "ok");
    });
    el.querySelector("#bulk-skip").addEventListener("click", () => {
      store.patchJobStates(Object.fromEntries(selected().map((id) => [id, { status: "skipped" }]))); changed({}); location.reload();
    });

    const filter = el.querySelector("#filter");
    const go = () => { location.hash = "#/discover?" + new URLSearchParams([...new FormData(filter)].filter(([, v]) => v !== "")).toString(); };
    filter.addEventListener("change", go);
    filter.addEventListener("submit", (ev) => { ev.preventDefault(); go(); });
    const range = el.querySelector("#min");
    range.addEventListener("input", () => (el.querySelector("#minv").textContent = range.value));
    range.addEventListener("change", () => { filter.min.value = range.value; go(); });

    el.querySelector("#live")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const btn = ev.target.querySelector("button"); btn.disabled = true; btn.textContent = "Searching…";
      try {
        const found = await liveSearch(new FormData(ev.target).get("query"), store.settings);
        const extra = store.extraJobs, have = new Set(extra.map((j) => j.id));
        const fresh = found.filter((j) => !have.has(j.id));
        store.saveExtraJobs([...fresh, ...extra].slice(0, 500));
        toast(`${found.length} results, ${fresh.length} new.`, "ok");
        location.hash = "#/discover?src=jsearch&sort=newest&min=0&t=" + Date.now();
      } catch (e) { toast(e.message, "err"); } finally { btn.disabled = false; btn.textContent = "Search"; }
    });
    // Check the best unchecked jobs with the AI in the background; jobs that pass appear as results arrive.
    let timer = 0, running = false, checking = 0, all = allRows;
    const status = el.querySelector("#gatestatus"), more = el.querySelector("#scoreall");
    const paint = () => {
      const left = pendingOf(all).length, passing = filterRows(all).length;
      for (const id of ["nmatch", "nopen"]) { const n = el.querySelector(`#${id}`); if (n) n.textContent = id === "nopen" ? all.filter(passes).length : passing; }
      if (more) { more.hidden = running || !left || aiDown(); more.textContent = `✨ Check ${Math.min(ROUND, left)} more with AI`; }
      if (!status) return;
      if (running) {
        status.innerHTML = html`<div class="card flat"><span class="spinner"></span> The AI is checking ${checking} jobs against your resume.
          ${passing ? `${passing} rated ${min}+ so far.` : `Jobs it rates ${min}+ appear here in about a minute.`}</div>`.s;
      } else if (aiDown()) {
        status.innerHTML = html`<div class="callout warn">⚠ ${scoringProblem.message} Meanwhile you also see jobs the AI <b>hasn't checked yet</b>
          (keyword match only), so their score may change when you open them. <button type="button" class="link" id="retryai">Try the AI again</button></div>`.s;
      } else if (!passing) {
        status.innerHTML = emptyHelp(left).s;
      } else {
        status.innerHTML = html`<p class="muted m0">Showing only jobs the AI rated ${min}+ for you.${left ? ` ${left} more not checked yet.` : ""}</p>`.s;
      }
      status.querySelector("#retryai")?.addEventListener("click", () => { checkJobs(1); });
      status.querySelector("#showlower")?.addEventListener("click", (ev) => { location.hash = qs({ min: ev.target.dataset.min, job: "", limit: "" }); });
      status.querySelector("#retryfailed")?.addEventListener("click", () => { retryFailed(failedRows().map((r) => r.j.id)); checkJobs(1); });
      status.querySelector("#addcities")?.addEventListener("click", (ev) => {
        store.patchSettings({ regions: [...new Set([...store.settings.regions, ...ev.target.dataset.ids.split(",")])] });
        toast("Cities added. Checking their jobs…", "ok");
        location.hash = `#/discover?t=${Date.now()}`;
      });
    };
    // Why the list is empty, with a way forward for each reason.
    const failedRows = () => all.filter((r) => open(r) && r.ai === null && (recentError(r.st) || wasSkipped(r.j.id)));
    const emptyHelp = (left) => {
      const checked = all.filter((r) => open(r) && r.ai !== null), failed = failedRows();
      const best = checked.reduce((m, r) => Math.max(m, r.ai), 0), lower = Math.floor(best / 5) * 5;
      const nLower = checked.filter((r) => r.ai >= lower).length;
      const have = candidateYears(store.profile, s);
      const senior = have === null ? 0 : checked.filter((r) => { const need = requiredYears(r.j.description); return need !== null && need - have >= 2; }).length;
      const others = region ? [] : Object.entries(meta.regions || {}).filter(([id, r]) => !regions.includes(id) && r.count > 20)
        .sort((a, b) => b[1].count - a[1].count).slice(0, 3);
      const err = failed.map((r) => r.st.error).find(Boolean);
      return html`<div class="card flat"><b>No job has an AI rating of ${min}+ yet.</b><ul class="small m0">
        ${checked.length ? html`<li>The AI checked ${checked.length} job${checked.length === 1 ? "" : "s"} here; the best scored <b>${best}</b>.
          ${senior ? `${senior} of them ask for at least 2 more years of experience than your ${have}.` : ""}
          ${best && lower < min ? html`<button type="button" class="link" id="showlower" data-min="${lower}">Show the ${nLower} rated ${lower}+</button>` : ""}</li>` : ""}
        ${failed.length ? html`<li>${failed.length} couldn't be checked${err ? html` (<span class="muted">${err.slice(0, 120)}</span>)` : ""}.
          <button type="button" class="link" id="retryfailed">Check them again</button></li>` : ""}
        ${left ? html`<li>${left} more aren't checked yet: press “Check more with AI”.</li>` : ""}
        ${others.length ? html`<li>Other cities have more jobs: ${others.map(([, r]) => `${r.name.split(" (")[0]} (${r.count.toLocaleString("en-IN")})`).join(", ")}.
          <button type="button" class="link" id="addcities" data-ids="${others.map(([id]) => id).join(",")}">Add them to my cities</button></li>` : ""}
        ${!checked.length && !failed.length && !left ? html`<li>No job here matches your resume's keywords. Pick more cities or add skills to your resume.</li>` : ""}
      </ul></div>`;
    };
    const refresh = async () => {
      all = await rowsFor(store.settings, regions);
      if (!selected().length) {  // do not reshuffle while you are selecting jobs
        const now = filterRows(all).slice(0, limit), cur = list.querySelector("li.on")?.dataset.id || selJob?.id;
        list.innerHTML = now.map((r) => jobCard(r, r.j.id === cur)).map((x) => x.s).join("");
      }
      paint();
    };
    const checkJobs = async (rounds, stopAt = Infinity) => {
      if (running) return;
      running = true; paint();
      try {
        all = await rowsFor(store.settings, regions);  // saved state may have changed (e.g. failures cleared for a retry)
        for (let n = 0; n < rounds; n++) {
          const next = pendingOf(all).slice(0, ROUND).map((r) => r.j);
          if (!next.length) break;
          checking = next.length; paint();
          const res = await scoreJobs(next, { quiet: true });
          await refresh();
          if (res.problem || filterRows(all).length >= stopAt) break;
        }
      } finally { running = false; await refresh(); }
    };
    more?.addEventListener("click", () => checkJobs(1));
    if (gated) {
      paint();
      // Always check a round of new jobs on opening (at most every 10 minutes, so changing filters doesn't use up the AI);
      // two rounds when the list is still short.
      const few = shown.length < ENOUGH;
      if (pending.length && !aiDown() && (few || Date.now() - lastAutoCheck > 10 * 60 * 1000)) {
        lastAutoCheck = Date.now();
        checkJobs(few ? AUTO_ROUNDS : 1, few ? ENOUGH : Infinity);
      }
    }
    return onChange((w) => {
      if (!w.job) return;
      if (gated) { clearTimeout(timer); timer = setTimeout(refresh, 350); } else rerenderCard(w.job);
    });
  } };
}

// ---- Add a job ---------------------------------------------------------------------

export function addView() {
  return { html: html`
    <a class="back" href="#/discover">← Discover</a>
    <h1>Add a job</h1>
    <p class="sub">Found something on LinkedIn, Naukri, WhatsApp or a referral? Paste it here and the AI tailors your resume for it.</p>
    <form id="f" class="card">
      <label>Full job description *</label><textarea name="description" rows="12" class="prose" required placeholder="Paste the whole job post…"></textarea>
      <div class="grid2">
        <div><label>Job title *</label><input type="text" name="title" required></div>
        <div><label>Company</label><input type="text" name="company"></div>
        <div><label>Location</label><input type="text" name="location" placeholder="Noida"></div>
        <div><label>Found on</label><input type="text" name="publisher" placeholder="LinkedIn, Naukri.com, referral…"></div>
        <div><label>Posting / apply link</label><input type="url" name="url"></div>
        <div><label>Apply email (if given)</label><input type="email" name="apply_email"></div>
      </div>
      <p class="row"><button class="primary big">✨ Tailor my resume for this job</button></p>
    </form>`,
  mount(el) {
    const f = el.querySelector("#f");
    f.description.addEventListener("blur", () => {
      // Guess the title from the first short line of the pasted post.
      if (f.title.value) return;
      const line = f.description.value.split("\n").map((x) => x.trim()).find((x) => x.length > 3 && x.length < 80);
      if (line) f.title.value = line.replace(/^(job title|role|position)\s*[:\-]\s*/i, "");
    });
    f.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const d = Object.fromEntries(new FormData(f));
      for (const k in d) d[k] = String(d[k]).trim();
      const job = await makeJob({ ...d, publisher: d.publisher || "Added by me", apply: d.url ? [{ publisher: d.publisher || "link", link: d.url, direct: true }] : [] });
      store.saveExtraJobs([job, ...store.extraJobs.filter((j) => j.id !== job.id)]);
      location.hash = `#/discover?job=${job.id}&show=all`;
      tailorJob(job);
    });
  } };
}
