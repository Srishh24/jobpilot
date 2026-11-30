// Claude calls, made directly from the browser with the user's own API key.
// Without a key, simple keyword fallbacks keep the app usable.

import { JOB_ANALYSIS, RESUME, TAILOR_RESULT } from "./schemas.js";
import { ALIASES, allSkills, keywordMatch, missingSkills, pattern } from "./match.js";

const API = "https://api.anthropic.com/v1/messages";
const VERSION = "2026-10-21";

export const aiEnabled = (settings) => Boolean(settings.anthropicKey);

async function call(settings, { model, system, user, schema, maxTokens = 8000, effort }) {
  const body = { model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }],
    output_config: { format: { type: "json_schema", schema }, ...(effort ? { effort } : {}) } };
  let res;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = await fetch(API, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": settings.anthropicKey, "anthropic-version": VERSION,
        "anthropic-dangerous-direct-browser-access": "true" },
      body: JSON.stringify(body),
    });
    if (![429, 500, 502, 503, 529].includes(res.status)) break;
    await new Promise((r) => setTimeout(r, (Number(res.headers.get("retry-after")) || 2 ** attempt * 3) * 1000));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || res.statusText;
    if (res.status === 401) throw new Error("Claude API key was rejected. Check it in Settings.");
    throw new Error(`Claude API error ${res.status}: ${msg}`);
  }
  const text = (data.content || []).find((c) => c.type === "text")?.text;
  if (!text) throw new Error(`Claude returned no answer (stop_reason=${data.stop_reason})`);
  return JSON.parse(text);
}

const jobBlock = (j) => `<job>\nTitle: ${j.title}\nCompany: ${j.company}\nLocation: ${j.location}\n\n${(j.description || "").slice(0, 30000)}\n</job>`;
const resumeBlock = (r) => `<master_resume>\n${JSON.stringify(r, null, 1)}\n</master_resume>`;

// ---- analysis -----------------------------------------------------------------

const ANALYZE_SYSTEM = `You screen job descriptions for one candidate whose master resume you are given.
Extract the job's requirements and score the fit from 0 to 100.
Scoring guide: 80+ strong fit; 55-79 good fit with some gaps; 30-54 partial fit (some skills overlap);
below 30 poor fit. Be generous with partial overlap: the candidate wants to apply even to jobs that
only partly match, but score senior roles that ask for far more experience than the candidate has lower.
For apply_email, copy an address only if the JD text itself asks for resumes or applications to be
sent there; otherwise return an empty string.`;

export async function analyze(resume, job, settings) {
  if (!aiEnabled(settings)) {
    const { score, matched } = keywordMatch(resume, settings, job.title, job.description);
    const missing = missingSkills(resume, job.title, job.description);
    return { summary: "", required_skills: [...matched, ...missing], nice_to_have: [], experience_required: "",
      seniority: "unknown", salary: "", apply_email: "", match_score: score, match_reasons: `${matched.length} of your skills appear in the JD.`,
      missing_skills: missing, keyword_only: true };
  }
  const a = await call(settings, { model: settings.analyzeModel, system: ANALYZE_SYSTEM, user: `${resumeBlock(resume)}\n\n${jobBlock(job)}`,
    schema: JOB_ANALYSIS, maxTokens: 4000, effort: "low" });
  a.match_score = Math.max(0, Math.min(100, Math.round(a.match_score)));
  if (a.apply_email && !(job.description || "").toLowerCase().includes(a.apply_email.toLowerCase())) a.apply_email = "";
  return a;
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
4. Skills: put the JD's skills first in each category; drop skills irrelevant to this JD only if a
   category has more than 12 items.
5. Length: one to two pages. At most 6 bullets for the current role and 4 for older roles; each
   bullet one or two lines, starting with a strong past- or present-tense verb.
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

/** Returns {resume, added, cover_letter, email_subject, model}. */
export async function tailor(resume, job, analysis, settings) {
  let t;
  if (aiEnabled(settings)) {
    t = await call(settings, { model: settings.tailorModel, system: TAILOR_SYSTEM, maxTokens: 16000, schema: TAILOR_RESULT,
      user: `${resumeBlock(resume)}\n\n${jobBlock(job)}\n\n<analysis>\n${JSON.stringify(analysis || {}, null, 1)}\n</analysis>` });
  } else {
    t = fallbackTailor(resume, job, analysis, settings);
  }
  const tailored = mergeTailored(resume, t);
  // Keyword mode reorders projects by relevance; they are copied whole from the master, so use them as-is.
  if (!aiEnabled(settings)) tailored.projects = structuredClone(t.projects);
  return { resume: tailored, added: addedSkills(resume, tailored, t.added_skills), cover_letter: (t.cover_letter || "").trim(),
    email_subject: (t.email_subject || "").trim(), model: aiEnabled(settings) ? settings.tailorModel : "keyword mode" };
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

export async function buildResume(notes, settings) {
  return call(settings, { model: settings.tailorModel, system: BUILD_SYSTEM, user: `<candidate_notes>\n${notes}\n</candidate_notes>`,
    schema: RESUME, maxTokens: 16000 });
}

export async function parseResume(text, settings) {
  return call(settings, { model: settings.analyzeModel, system: PARSE_SYSTEM, user: `<resume_text>\n${text.slice(0, 60000)}\n</resume_text>`,
    schema: RESUME, maxTokens: 16000 });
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
