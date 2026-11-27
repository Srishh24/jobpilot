// Claude calls, made directly from the browser with the user's own API key.
// Without a key, simple keyword fallbacks keep the app usable.

import { JOB_ANALYSIS, RESUME, TAILOR_RESULT } from "./schemas.js";
import { allSkills, keywordMatch, missingSkills } from "./match.js";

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

function fallbackTailor(resume, job, analysis) {
  const text = `${job.title}\n${job.description}`.toLowerCase();
  const skills = (resume.skills || []).map((g) => ({ category: g.category,
    items: [...g.items].sort((a, b) => (text.includes(b.toLowerCase()) ? 1 : 0) - (text.includes(a.toLowerCase()) ? 1 : 0)) }));
  const missing = analysis?.missing_skills || [];
  if (missing.length) skills.push({ category: "Additional Skills", items: missing });
  const req = (analysis?.required_skills?.length ? analysis.required_skills : allSkills(resume)).slice(0, 4).join(", ");
  const letter = `Dear Hiring Team at ${job.company || "your company"},\n\nI am applying for the ${job.title} role. ` +
    `I work as a ${(resume.headline || "").split("|")[0].trim()} and my experience with ${req} lines up with what this role needs. ` +
    `I have attached my resume, tailored to the job description.\n\nI would welcome the chance to discuss how I can contribute to your team.\n\n` +
    `Regards,\n${resume.name}\n${resume.contact?.phone || ""}`;
  return { headline: resume.headline, summary: resume.summary, skills,
    experience: (resume.experience || []).map((e) => ({ company: e.company, bullets: e.bullets })),
    projects: (resume.projects || []).map((p) => ({ name: p.name, tech: p.tech, bullets: p.bullets })),
    added_skills: missing, cover_letter: letter, email_subject: `Application for ${job.title} - ${resume.name}` };
}

/** Returns {resume, added, cover_letter, email_subject, model}. */
export async function tailor(resume, job, analysis, settings) {
  let t;
  if (aiEnabled(settings)) {
    t = await call(settings, { model: settings.tailorModel, system: TAILOR_SYSTEM, maxTokens: 16000, schema: TAILOR_RESULT,
      user: `${resumeBlock(resume)}\n\n${jobBlock(job)}\n\n<analysis>\n${JSON.stringify(analysis || {}, null, 1)}\n</analysis>` });
  } else {
    t = fallbackTailor(resume, job, analysis);
  }
  const tailored = mergeTailored(resume, t);
  return { resume: tailored, added: addedSkills(resume, tailored, t.added_skills), cover_letter: (t.cover_letter || "").trim(),
    email_subject: (t.email_subject || "").trim(), model: aiEnabled(settings) ? settings.tailorModel : "keyword fallback" };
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
