// AI steps for JobPilot (analysis, tailoring, refining, coaching, resume building).
// They run on whichever provider is connected (see llm.js); without one, keyword fallbacks keep the app usable.

import { JOB_ANALYSIS, RESUME, TAILOR_RESULT } from "./schemas.js";
import { ALIASES, allSkills, candidateYears, keywordMatch, missingSkills, pattern, requiredYears } from "./match.js";
import { aiStatus, generate } from "./llm.js";

export const aiEnabled = (settings) => aiStatus(settings).on;
export const aiLabel = (settings, tier = "smart") => { const st = aiStatus(settings); return st.on ? (tier === "fast" ? st.fast : st.smart) : "keyword mode"; };

const jobBlock = (j) => `<job>\nTitle: ${j.title}\nCompany: ${j.company}\nLocation: ${j.location}\n\n${(j.description || "").slice(0, 30000)}\n</job>`;
const resumeBlock = (r) => `<master_resume>\n${JSON.stringify(r, null, 1)}\n</master_resume>`;

// ---- analysis -----------------------------------------------------------------

const ANALYZE_SYSTEM = `You screen job descriptions for one candidate whose master resume you are given.
Extract the job's requirements and score the fit from 0 to 100.
Scoring guide: 80+ strong fit; 55-79 good fit with some gaps; 30-54 partial fit (some skills overlap);
below 30 poor fit. Be generous with partial overlap: the candidate wants to apply even to jobs that
only partly match. Experience counts: the candidate's years of experience are given in <candidate_experience>.
If the job asks for more years than the candidate has, lower the score: about 10 points per missing year
beyond the first, and keep it below 45 when the gap is 3 years or more. A senior or lead title with no
stated years also lowers the score for a candidate with under 4 years.
For apply_email, copy an address only if the JD text itself asks for resumes or applications to be
sent there; otherwise return an empty string.`;

export async function analyze(resume, job, settings, cb = {}) {
  if (!aiEnabled(settings)) {
    const { score, matched } = keywordMatch(resume, settings, job.title, job.description);
    const missing = missingSkills(resume, job.title, job.description);
    return { summary: "", required_skills: [...matched, ...missing], nice_to_have: [], experience_required: "",
      seniority: "unknown", salary: "", apply_email: "", match_score: score, match_reasons: `${matched.length} of your skills appear in the JD.`,
      missing_skills: missing, keyword_only: true };
  }
  const a = await generate(settings, { tier: "fast", system: ANALYZE_SYSTEM, input: `${resumeBlock(resume)}\n<candidate_experience>About ${candidateYears(resume, settings) ?? "an unknown number of"} years of professional experience</candidate_experience>\n\n${jobBlock(job)}`,
    schema: JOB_ANALYSIS, maxTokens: 4000, ...cb });
  a.match_score = Math.max(0, Math.min(100, Math.round(Number(a.match_score) || 0)));
  // Guard: a job asking 3+ more years than the candidate has never scores above 45, whatever the model said.
  const have = candidateYears(resume, settings), need = requiredYears(job.description);
  if (have !== null && need !== null && need - have >= 3) a.match_score = Math.min(a.match_score, 45);
  for (const k of ["required_skills", "nice_to_have", "missing_skills"]) a[k] = Array.isArray(a[k]) ? a[k] : [];
  if (a.apply_email && !(job.description || "").toLowerCase().includes(String(a.apply_email).toLowerCase())) a.apply_email = "";
  a.model = aiLabel(settings, "fast");
  return a;
}

// ---- batch screening (Discover): many jobs per AI request -----------------------------

const SCREEN_SCHEMA = {
  type: "object", additionalProperties: false, required: ["results"],
  properties: { results: { type: "array", items: { type: "object", additionalProperties: false,
    required: ["id", "match_score", "match_reasons", "experience_required", "seniority", "required_skills", "missing_skills"],
    properties: {
      id: { type: "string", description: "The job's id, copied exactly." },
      match_score: { type: "integer", description: "Fit from 0 to 100." },
      match_reasons: { type: "string", description: "One sentence: the main overlap and the biggest gap." },
      experience_required: { type: "string", description: "Years of experience asked for, e.g. '2-4 years'. Empty if not stated." },
      seniority: { type: "string", description: "One of: intern, junior, mid, senior, lead, manager, unknown." },
      required_skills: { type: "array", items: { type: "string" }, description: "Up to 8 key skills the job asks for." },
      missing_skills: { type: "array", items: { type: "string" }, description: "Up to 6 of those the candidate's resume lacks." },
    } } } },
};

const SCREEN_SYSTEM = `You screen several job descriptions for one candidate (summarised in <candidate>) and score each fit from 0 to 100.
Scoring guide: 80+ strong fit; 55-79 good fit with some gaps; 30-54 partial fit (some skills overlap);
below 30 poor fit. Be generous with partial overlap: the candidate wants to apply even to jobs that
only partly match. Experience counts: if a job asks for more years than the candidate has, lower the score
by about 10 points per missing year beyond the first, and keep it below 45 when the gap is 3 years or more.
A senior or lead title with no stated years also lowers the score for a candidate with under 4 years.
Return one result per job, using each job's id exactly as given.`;

/** A short version of the resume for screening (fewer tokens, faster answers). */
function compactResume(r, years) {
  const lines = [`Headline: ${r.headline || ""}`, `Years of professional experience: ${years ?? "unknown"}`,
    `Skills: ${allSkills(r).join(", ")}`,
    ...(r.experience || []).map((e) => `Role: ${e.title} at ${e.company} (${[e.start, e.end].filter(Boolean).join(" - ")})`),
    ...(r.projects || []).map((p) => `Project: ${p.name} (${p.tech || ""})`),
    ...(r.education || []).map((e) => `Education: ${e.degree}${e.institution ? `, ${e.institution}` : ""}`)];
  return `<candidate>\n${lines.join("\n")}\n</candidate>`;
}

/** Score up to ~8 jobs in one request. Returns {jobId: analysis}; jobs the model skipped are missing. */
export async function screenJobs(resume, jobs, settings, cb = {}) {
  const years = candidateYears(resume, settings);
  const block = jobs.map((j) => `<job id="${j.id}">\nTitle: ${j.title}\nCompany: ${j.company}\nLocation: ${j.location}\n\n${(j.description || "").slice(0, 3500)}\n</job>`).join("\n\n");
  const out = await generate(settings, { tier: "fast", system: SCREEN_SYSTEM, schema: SCREEN_SCHEMA, maxTokens: 8000, ...cb,
    input: `${compactResume(resume, years)}\n\n${block}` });
  const results = Array.isArray(out?.results) ? out.results : [];
  const clean = (v) => String(v ?? "").trim().replace(/^["'#]+|["']+$/g, "").toLowerCase();
  // Match each result to its job by id; if the model mangled the ids but answered every job in order, match by position.
  const matched = results.map((x) => jobs.find((j) => j.id.toLowerCase() === clean(x?.id)));
  if (results.length === jobs.length && matched.some((m) => !m)) results.forEach((_, i) => { if (!matched[i] && !matched.includes(jobs[i])) matched[i] = jobs[i]; });
  const byId = {};
  results.forEach((x, i) => {
    const job = matched[i];
    if (!job || byId[job.id]) return;
    let score = Math.max(0, Math.min(100, Math.round(Number(x.match_score) || 0)));
    const need = requiredYears(job.description);
    if (years !== null && need !== null && need - years >= 3) score = Math.min(score, 45);
    const list = (v, n) => (Array.isArray(v) ? v.map(String).filter(Boolean).slice(0, n) : []);
    byId[job.id] = { summary: "", required_skills: list(x.required_skills, 8), nice_to_have: [], missing_skills: list(x.missing_skills, 6),
      experience_required: String(x.experience_required || ""), seniority: String(x.seniority || "unknown"), salary: "", apply_email: "",
      match_score: score, match_reasons: String(x.match_reasons || ""), model: aiLabel(settings, "fast"), screened: true };
  });
  return byId;
}

// ---- tailoring ----------------------------------------------------------------

const TAILOR_SYSTEM = `You tailor a candidate's master resume to one job description so it passes ATS
screening and reads well to a recruiter in India.

Rules:
1. Keep the resume's structure. Return the same experience entries and the same projects, in the
   same order, copying company and project names exactly. Employers, job titles, dates,
   certifications and education are not yours to change and are not part of your output.
2. Rewrite the headline, summary and bullets to use the JD's own wording for skills and duties the
   candidate already has. Lead each entry with the bullets most relevant to this JD. Keep every
   number and every [bracketed placeholder] exactly as written.
3. The candidate WANTS you to add skills the JD asks for that the master resume lacks; they will
   study them before interviews. Add them to the most fitting skill category (or a new category),
   and you may mention them in the summary and in bullets where they extend existing work naturally.
   List every added skill in added_skills. Do not invent employers, job titles, degrees,
   certifications or metrics.
4. Skills: order the categories by how much this JD needs them, and put the JD's skills first in
   each category. Keep at most 6 categories and 10 items per category; drop the skills least relevant
   to this JD first.
5. Length: exactly ONE page (the candidate is early in their career). Summary 2-3 sentences. At most
   4 bullets for the current role and 3 for older roles, ordered most relevant first; each bullet
   one or two lines, starting with a strong past- or present-tense verb. Projects: at most 2
   bullets each.
6. cover_letter: 120-180 words, plain text, addressed to the hiring team at the company, naming the
   role, two or three concrete matches, and ending with the candidate's name. No placeholders other
   than ones copied from the resume.
7. email_subject: "Application for <job title> - <candidate name>".`;

export function mergeTailored(master, t) {
  const out = structuredClone(master);
  out.headline = t.headline || master.headline;
  out.summary = t.summary || master.summary;
  if (t.skills?.length) out.skills = t.skills.filter((g) => g.items?.length);
  const same = (a, b) => (a || "").trim().toLowerCase() === (b || "").trim().toLowerCase();
  (out.experience || []).forEach((e, i) => {
    const te = (t.experience || []).length === out.experience.length ? t.experience[i] : (t.experience || []).find((x) => same(x.company, e.company));
    if (te?.bullets?.length) e.bullets = te.bullets;
  });
  (out.projects || []).forEach((p, i) => {
    const tp = (t.projects || []).length === out.projects.length ? t.projects[i] : (t.projects || []).find((x) => same(x.name, p.name));
    if (tp?.bullets?.length) { p.bullets = tp.bullets; p.tech = tp.tech || p.tech; }
  });
  return out;
}

export function addedSkills(master, tailored, claimed = []) {
  const have = new Set(allSkills(master).map((s) => s.trim().toLowerCase()));
  const seen = new Set();
  return [...allSkills(tailored), ...claimed].map((s) => s.trim()).filter((s) => {
    const k = s.toLowerCase();
    if (!s || have.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Clean a posting title for use in a headline: "Sr. Cloud Engineer (AWS) - Noida" -> "Sr. Cloud Engineer". */
export function cleanTitle(title) {
  return String(title || "").replace(/\s*[([].*?[)\]]\s*/g, " ").split(/\s+[-–|,]\s+/)[0]
    .replace(/\s+(I{1,3}|IV|V|[1-5])$/, "").replace(/\s+/g, " ").trim();
}

const list = (items) => items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/**
 * No-AI tailoring. It can't rewrite sentences, but it does reshape the resume around the JD:
 * headline names the role and its key skills, the summary leads with the JD's skills, skill groups
 * and bullets are ordered by how much of the JD they cover (least relevant bullets dropped), and
 * the JD skills you lack are added for you to prepare.
 */
function fallbackTailor(resume, job, analysis, settings = {}) {
  const jdText = `${job.title}\n${job.description}`;
  const { matched } = keywordMatch(resume, settings, job.title, job.description);
  const missing = analysis?.missing_skills?.length ? analysis.missing_skills : missingSkills(resume, job.title, job.description);
  const terms = [...new Set([...matched, ...missing].map((s) => s.toLowerCase()))]
    .flatMap((s) => [s, ...(ALIASES[s] || [])]);
  const jdLower = jdText.toLowerCase();
  // How often each skill appears in the JD: skills the JD repeats rank higher.
  const weight = (s) => { const m = jdLower.match(new RegExp(pattern(s.toLowerCase()).source, "g")); return m ? m.length : 0; };
  const relevance = (text) => { const t = String(text || "").toLowerCase(); return terms.filter((x) => pattern(x).test(t)).length; };
  const byRelevance = (items, key = (x) => x) => items.map((x, i) => ({ x, i, r: relevance(key(x)) }))
    .sort((a, b) => b.r - a.r || a.i - b.i).map((o) => o.x);

  const top = [...matched].sort((a, b) => weight(b) - weight(a));
  const role = cleanTitle(job.title) || (resume.headline || "").split("|")[0].trim();
  const headline = [role, ...top.slice(0, 3)].join(" | ");

  // Keep the opening sentence (role and years), add a sentence on this JD's skills, then the
  // remaining sentences most relevant to the JD first.
  const sentences = (resume.summary || "").split(/(?<=\.)\s+/).filter(Boolean);
  const others = byRelevance(sentences.slice(1));
  const focus = top.length ? `Hands-on with ${list(top.slice(0, 5))}, the core skills this ${role} role asks for.` : "";
  const summary = [sentences[0], focus, ...others].filter(Boolean).join(" ") +
    (missing.length ? ` Also working with ${list(missing.slice(0, 4))}.` : "");

  const skills = byRelevance(resume.skills || [], (g) => g.items.join(" ")).map((g) => ({
    category: g.category,
    items: [...g.items].sort((a, b) => weight(b) - weight(a) || (relevance(b) - relevance(a))),
  }));
  if (missing.length) skills.splice(1, 0, { category: "Also for this role", items: missing });

  const experience = (resume.experience || []).map((e, i) => {
    const keep = i === 0 ? 6 : 4;
    return { company: e.company, bullets: byRelevance(e.bullets || []).slice(0, keep) };
  });
  const projects = byRelevance(resume.projects || [], (p) => `${p.name} ${p.tech} ${p.bullets.join(" ")}`)
    .map((p) => ({ name: p.name, tech: p.tech, bullets: p.bullets }));

  const strengths = top.slice(0, 4);
  const bestBullet = experience[0]?.bullets?.[0];
  const letter = `Dear Hiring Team at ${job.company || "your company"},\n\n` +
    `I am applying for the ${role} role. ${strengths.length ? `My day-to-day work covers ${list(strengths)}, which your job description asks for.` : ""}` +
    `${bestBullet ? ` For example: ${bestBullet.replace(/\.$/, "")}.` : ""}` +
    `${missing.length ? ` I am also building my skills in ${list(missing.slice(0, 3))}.` : ""}\n\n` +
    `I have attached my resume, tailored to this role, and would welcome the chance to discuss how I can contribute to your team.\n\n` +
    `Regards,\n${resume.name}\n${resume.contact?.phone || ""}`;
  return { headline, summary, skills, experience, projects, added_skills: missing, cover_letter: letter.trim(),
    email_subject: `Application for ${role} - ${resume.name}` };
}

function finish(master, t, model, keepProjects = false) {
  const tailored = mergeTailored(master, t);
  // Keyword mode reorders projects by relevance; they are copied whole from the master, so use them as-is.
  if (keepProjects) tailored.projects = structuredClone(t.projects);
  return { resume: tailored, added: addedSkills(master, tailored, t.added_skills || []), cover_letter: (t.cover_letter || "").trim(),
    email_subject: (t.email_subject || "").trim(), model };
}

/** Returns {resume, added, cover_letter, email_subject, model}. cb: {onThought, onStatus, signal}. */
export async function tailor(resume, job, analysis, settings, cb = {}) {
  if (!aiEnabled(settings)) return finish(resume, fallbackTailor(resume, job, analysis, settings), "keyword mode", true);
  const t = await generate(settings, { tier: "smart", system: TAILOR_SYSTEM, maxTokens: 16000, schema: TAILOR_RESULT, ...cb,
    input: `${resumeBlock(resume)}\n\n${jobBlock(job)}\n\n<analysis>\n${JSON.stringify(analysis || {}, null, 1)}\n</analysis>` });
  return finish(resume, t, aiLabel(settings));
}

const REFINE_SYSTEM = `${TAILOR_SYSTEM}

You are now REVISING an already tailored resume. Apply the candidate's instruction to the current version.
Change only what the instruction asks for and keep everything else as it is. The same rules still apply.`;

/** Revise the current tailored resume with a free-form instruction ("make it more senior", "focus on Terraform"…). */
export async function refine(master, app, job, instruction, settings, cb = {}) {
  const current = { headline: app.resume.headline, summary: app.resume.summary, skills: app.resume.skills,
    experience: app.resume.experience.map((e) => ({ company: e.company, bullets: e.bullets })),
    projects: (app.resume.projects || []).map((p) => ({ name: p.name, tech: p.tech, bullets: p.bullets })),
    cover_letter: app.cover_letter, email_subject: app.email_subject };
  const t = await generate(settings, { tier: "smart", system: REFINE_SYSTEM, maxTokens: 16000, schema: TAILOR_RESULT, ...cb,
    input: `${resumeBlock(master)}\n\n${jobBlock(job)}\n\n<current_tailored_version>\n${JSON.stringify(current, null, 1)}\n</current_tailored_version>\n\n<instruction>\n${instruction}\n</instruction>` });
  return finish(master, t, aiLabel(settings));
}

// ---- coach (free-form, streamed) ------------------------------------------------

const COACH_SYSTEM = `You are JobPilot, a friendly, practical career coach for job seekers in India.
You know the candidate's master resume and, when given, one specific job. Be concrete and specific to
THIS candidate and THIS job; never generic. Use short paragraphs, bullet points and **bold** key terms.
Keep answers under 350 words unless asked for more. Never invent facts about the candidate's past.`;

export const COACH_PRESETS = [
  ["fit", "💡 Why am I a fit?", "In 5 bullets, explain why I'm a strong fit for this job and the 2 biggest gaps I should address."],
  ["questions", "🎤 Interview questions", "List the 8 interview questions I'm most likely to get for this job, each with a 2-3 line model answer based on my resume."],
  ["plan", "📚 7-day prep plan", "Make a 7-day study plan to prepare for this job's interview, focused on the skills I lack or that were added to my resume. Include free resources."],
  ["message", "✉️ Message the recruiter", "Write a short LinkedIn connection note (under 300 characters) and a follow-up message to the recruiter or hiring manager for this job."],
  ["salary", "💰 Salary & negotiation", "Give a realistic salary range in India for this role and my experience, and 4 negotiation tips."],
];

export async function coach(settings, { resume, job, history = [], message, onText, onThought, onStatus, signal }) {
  const convo = history.slice(-8).map((m) => `${m.role === "user" ? "Candidate" : "Coach"}: ${m.text}`).join("\n\n");
  const input = `${resumeBlock(resume)}\n\n${job ? jobBlock({ ...job, description: (job.description || "").slice(0, 15000) }) : ""}` +
    `${convo ? `\n\n<conversation_so_far>\n${convo}\n</conversation_so_far>` : ""}\n\nCandidate: ${message}`;
  return generate(settings, { tier: "smart", system: COACH_SYSTEM, input, maxTokens: 4000, onText, onThought, onStatus, signal });
}

// ---- resume builder -----------------------------------------------------------

const BUILD_SYSTEM = `You write a candidate's MASTER resume: the full list of everything they can do, which will
later be tailored to each job. You get their notes: some facts, roles, skills, maybe rough sentences.
Rules:
- Use the facts given. Never invent employers, job titles, dates, degrees or certifications.
- If a needed fact is missing (a company name, a date, a number), write a [bracketed placeholder] such as
  [Company Name], [Jan 2023] or [30%] so the candidate can fill it in.
- Group skills into 4-8 clear categories using standard industry names (e.g. "Amazon Athena", not "athena").
  Include every skill they mention, plus closely related tools that are normally part of the work they describe.
- For each role write 4-6 achievement bullets that describe realistic work for that title and skill set,
  each starting with a strong verb and including a [placeholder] metric where a number would help.
- Summary: 3-4 sentences without "I"/"my", naming years of experience, core areas and certifications.
- headline: "Role | Area | Area" style, under 90 characters.
- Leave contact fields empty when not given (do not use placeholders there).`;

const PARSE_SYSTEM = `Convert the candidate's existing resume text into the JSON schema. Copy facts, wording and numbers
exactly; fix only obvious typos and split run-together bullets. Group skills into clear categories. Put anything
that does not fit (awards, languages) into the summary or a project. Leave fields empty when absent.`;

export async function buildResume(notes, settings, cb = {}) {
  return generate(settings, { tier: "smart", system: BUILD_SYSTEM, input: `<candidate_notes>\n${notes}\n</candidate_notes>`,
    schema: RESUME, maxTokens: 16000, ...cb });
}

export async function parseResume(text, settings, cb = {}) {
  return generate(settings, { tier: "smart", system: PARSE_SYSTEM, input: `<resume_text>\n${text.slice(0, 60000)}\n</resume_text>`,
    schema: RESUME, maxTokens: 16000, ...cb });
}

const IMPROVE_SYSTEM = `You review a candidate's MASTER resume (the full list of what they can do, later tailored per job).
Give 3 to 6 specific, actionable suggestions to make it stronger for the roles they target: missing skills that
are standard for those roles, weak or vague bullets (quote them and propose a rewrite), missing metrics, and
[placeholders] they still need to fill. Be concise. Use bullet points and **bold**.`;

export async function reviewResume(resume, settings, cb = {}) {
  return generate(settings, { tier: "smart", system: IMPROVE_SYSTEM, input: `${resumeBlock(resume)}\n\nTarget roles: ${(settings.targetRoles || []).join(", ")}`,
    maxTokens: 3000, ...cb });
}

/** No-AI starter resume from the quick-start form. */
export function starterResume(q) {
  const skills = (q.skills || "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  return {
    name: q.name || "[Your Name]", headline: [q.role, ...(q.areas || "").split(",").map((s) => s.trim()).filter(Boolean)].filter(Boolean).join(" | "),
    contact: { email: q.email || "", phone: q.phone || "", location: q.location || "", linkedin: q.linkedin || "", github: "" },
    summary: `${q.role || "Professional"} with ${q.years || "[X]"} years of experience in ${skills.slice(0, 5).join(", ") || "[your core skills]"}.` +
      (q.certs ? ` Certifications: ${q.certs}.` : ""),
    skills: skills.length ? [{ category: "Skills", items: skills }] : [],
    experience: [{ company: q.company || "[Company Name]", title: q.role || "[Job Title]", location: "", start: "[Start]", end: "Present",
      bullets: (q.work || "").split("\n").map((s) => s.trim()).filter(Boolean) }],
    projects: [],
    certifications: (q.certs || "").split(",").map((s) => s.trim()).filter(Boolean).map((name) => ({ name, issuer: "", year: "" })),
    education: q.degree ? [{ degree: q.degree, institution: q.college || "", year: "", details: "" }] : [],
  };
}

// ---- free "paste into an AI chat" tailoring --------------------------------------

const CHAT_FORMAT = `Reply with ONLY one JSON object (no explanation, no markdown) with exactly these keys:
{
  "headline": "string",
  "summary": "string",
  "skills": [{"category": "string", "items": ["string"]}],
  "experience": [{"company": "exact company name from the master resume", "bullets": ["string"]}],
  "projects": [{"name": "exact project name from the master resume", "tech": "string", "bullets": ["string"]}],
  "added_skills": ["every skill you added that is not in the master resume"],
  "cover_letter": "string",
  "email_subject": "string"
}`;

/** One self-contained prompt for ChatGPT / Gemini / Claude.ai. */
export function chatPrompt(resume, job, analysis) {
  return `${TAILOR_SYSTEM}\n\n${CHAT_FORMAT}\n\n${resumeBlock(resume)}\n\n${jobBlock({ ...job, description: (job.description || "").slice(0, 12000) })}` +
    (analysis && !analysis.keyword_only ? `\n\n<analysis>\n${JSON.stringify({ required_skills: analysis.required_skills, missing_skills: analysis.missing_skills }, null, 1)}\n</analysis>` : "");
}

/** Parse the chat's answer (tolerates ```json fences and text around the JSON). */
export function parseChatAnswer(text, master) {
  const s = String(text || "");
  const start = s.indexOf("{"), end = s.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("No JSON found. Copy the whole answer from the chat, starting at { and ending at }.");
  let t;
  try { t = JSON.parse(s.slice(start, end + 1)); } catch (e) { throw new Error(`The answer is not valid JSON (${e.message}). Ask the chat to "reply with only the JSON" and paste again.`); }
  const arr = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => (typeof v === "string" ? v : "");
  const clean = {
    headline: str(t.headline), summary: str(t.summary),
    skills: arr(t.skills).filter((g) => g && typeof g === "object").map((g) => ({ category: str(g.category) || "Skills", items: arr(g.items).map(String).filter(Boolean) })),
    experience: arr(t.experience).map((e) => ({ company: str(e?.company), bullets: arr(e?.bullets).map(String).filter(Boolean) })),
    projects: arr(t.projects).map((p) => ({ name: str(p?.name), tech: str(p?.tech), bullets: arr(p?.bullets).map(String).filter(Boolean) })),
    added_skills: arr(t.added_skills).map(String), cover_letter: str(t.cover_letter), email_subject: str(t.email_subject),
  };
  if (!clean.summary && !clean.experience.length && !clean.skills.length) throw new Error("The JSON has none of the expected fields (summary, skills, experience).");
  const tailored = mergeTailored(master, clean);
  return { resume: tailored, added: addedSkills(master, tailored, clean.added_skills), cover_letter: clean.cover_letter.trim(),
    email_subject: clean.email_subject.trim() };
}

// ---- free "paste into an AI chat" resume import -----------------------------------

const RESUME_FORMAT = `Reply with ONLY one JSON object (no explanation, no markdown) with exactly these keys:
{
  "name": "string",
  "headline": "string",
  "contact": {"email": "string", "phone": "string", "location": "string", "linkedin": "string", "github": "string"},
  "summary": "string",
  "skills": [{"category": "string", "items": ["string"]}],
  "experience": [{"company": "string", "title": "string", "location": "string", "start": "string", "end": "string", "bullets": ["string"]}],
  "projects": [{"name": "string", "tech": "string", "bullets": ["string"]}],
  "certifications": [{"name": "string", "issuer": "string", "year": "string"}],
  "education": [{"degree": "string", "institution": "string", "year": "string", "details": "string"}]
}`;

/** One self-contained prompt that turns resume text (or YAML) into JobPilot's resume JSON. */
export function resumeChatPrompt(text) {
  return `${PARSE_SYSTEM}\n\n${RESUME_FORMAT}\n\n<resume_text>\n${String(text || "").slice(0, 60000)}\n</resume_text>`;
}

/** Parse the chat's resume JSON (tolerates ```json fences and text around it). */
export function parseResumeAnswer(text) {
  const s = String(text || "");
  const start = s.indexOf("{"), end = s.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("No JSON found. Copy the whole answer from the chat, starting at { and ending at }.");
  let t;
  try { t = JSON.parse(s.slice(start, end + 1)); } catch (e) { throw new Error(`The answer is not valid JSON (${e.message}). Ask the chat to "reply with only the JSON" and paste again.`); }
  const arr = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => (v === null || v === undefined ? "" : String(v));
  const c = t.contact || {};
  const r = {
    name: str(t.name), headline: str(t.headline), summary: str(t.summary),
    contact: { email: str(c.email), phone: str(c.phone), location: str(c.location), linkedin: str(c.linkedin), github: str(c.github) },
    skills: arr(t.skills).filter((g) => g && typeof g === "object").map((g) => ({ category: str(g.category) || "Skills", items: arr(g.items).map(str).filter(Boolean) }))
      .filter((g) => g.items.length),
    experience: arr(t.experience).map((e) => ({ company: str(e?.company), title: str(e?.title), location: str(e?.location), start: str(e?.start),
      end: str(e?.end), bullets: arr(e?.bullets).map(str).filter(Boolean) })).filter((e) => e.company || e.title),
    projects: arr(t.projects).map((p) => ({ name: str(p?.name), tech: str(p?.tech), bullets: arr(p?.bullets).map(str).filter(Boolean) })).filter((p) => p.name),
    certifications: arr(t.certifications).map((x) => ({ name: str(x?.name), issuer: str(x?.issuer), year: str(x?.year) })).filter((x) => x.name),
    education: arr(t.education).map((x) => ({ degree: str(x?.degree), institution: str(x?.institution), year: str(x?.year), details: str(x?.details) })).filter((x) => x.degree),
  };
  if (!r.name || (!r.skills.length && !r.experience.length)) throw new Error("The JSON is missing your name, skills or experience. Paste the chat's whole answer.");
  return r;
}
