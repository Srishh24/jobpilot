"""AI steps: analyze a job description, and tailor the resume to it.

Model choice (Nov 2026 list prices, per million input/output tokens):
- Analysis uses Claude Haiku 5.5 ($0.10 / $0.50): about $0.0005 per job.
- Tailoring uses Claude Sonnet 5.5 ($2 / $10): about $0.03-0.05 per resume.
Both are configurable in .env (ANALYZE_MODEL, TAILOR_MODEL).

Without an ANTHROPIC_API_KEY, a keyword-based fallback runs so the app still
works end to end; its output is much plainer.
"""
from __future__ import annotations

import json
import logging

from . import config
from .matching import jd_skills_missing, keyword_match
from .profile import Preferences
from .schemas import JobAnalysis, Resume, SkillGroup, TailorResult

log = logging.getLogger(__name__)

_client = None


def client():
    global _client
    if _client is None:
        import anthropic
        _client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY, max_retries=3)
    return _client


def enabled() -> bool:
    return bool(config.ANTHROPIC_API_KEY)


def _job_block(title: str, company: str, location: str, description: str) -> str:
    return f"<job>\nTitle: {title}\nCompany: {company}\nLocation: {location}\n\n{description[:30000]}\n</job>"


def _resume_block(resume: Resume) -> str:
    return f"<master_resume>\n{resume.model_dump_json(indent=1)}\n</master_resume>"


# ---- Analysis ---------------------------------------------------------------

ANALYZE_SYSTEM = """You screen job descriptions for one candidate whose master resume you are given.
Extract the job's requirements and score the fit from 0 to 100.
Scoring guide: 80+ strong fit; 55-79 good fit with some gaps; 30-54 partial fit (some skills overlap);
below 30 poor fit. Be generous with partial overlap: the candidate wants to apply even to jobs that
only partly match, but score senior roles that ask for far more experience than the candidate has lower.
For apply_email, copy an address only if the JD text itself asks for resumes or applications to be
sent there; otherwise return an empty string."""


def analyze(resume: Resume, title: str, company: str, location: str, description: str,
            prefs: Preferences) -> JobAnalysis:
    if not enabled():
        return _fallback_analysis(resume, title, description, prefs)
    msg = client().messages.parse(
        model=config.ANALYZE_MODEL,
        max_tokens=4000,
        system=ANALYZE_SYSTEM,
        messages=[{"role": "user", "content": _resume_block(resume) + "\n\n" + _job_block(title, company, location, description)}],
        output_format=JobAnalysis,
        output_config={"effort": "low"},
    )
    result = msg.parsed_output
    if result is None:
        raise RuntimeError(f"Analysis returned no structured output (stop_reason={msg.stop_reason})")
    result.match_score = max(0, min(100, result.match_score))
    return result


def _fallback_analysis(resume: Resume, title: str, description: str, prefs: Preferences) -> JobAnalysis:
    score, matched = keyword_match(resume, title, description, prefs)
    missing = jd_skills_missing(resume, title, description)
    return JobAnalysis(
        summary="(Keyword analysis: add ANTHROPIC_API_KEY for an AI summary.)",
        required_skills=matched + missing,
        nice_to_have=[],
        experience_required="",
        seniority="unknown",
        salary="",
        apply_email="",
        match_score=score,
        match_reasons=f"{len(matched)} of your skills appear in the JD.",
        missing_skills=missing,
    )


# ---- Tailoring --------------------------------------------------------------

TAILOR_SYSTEM = """You tailor a candidate's master resume to one job description so it passes ATS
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
7. email_subject: "Application for <job title> - <candidate name>"."""


def tailor(resume: Resume, title: str, company: str, location: str, description: str,
           analysis: dict) -> tuple[Resume, list[str], str, str]:
    """Returns (tailored resume, added skills, cover letter, email subject)."""
    if enabled():
        content = (_resume_block(resume) + "\n\n" + _job_block(title, company, location, description)
                   + "\n\n<analysis>\n" + json.dumps(analysis, indent=1) + "\n</analysis>")
        msg = client().messages.parse(
            model=config.TAILOR_MODEL,
            max_tokens=16000,
            system=TAILOR_SYSTEM,
            messages=[{"role": "user", "content": content}],
            output_format=TailorResult,
        )
        result = msg.parsed_output
        if result is None:
            raise RuntimeError(f"Tailoring returned no structured output (stop_reason={msg.stop_reason})")
    else:
        result = _fallback_tailor(resume, title, company, description, analysis)
    tailored = merge(resume, result)
    added = added_skills(resume, tailored, result.added_skills)
    return tailored, added, result.cover_letter.strip(), result.email_subject.strip()


def merge(master: Resume, t: TailorResult) -> Resume:
    """Apply the AI's rewrite to a copy of the master, keeping factual fields from the master."""
    out = master.model_copy(deep=True)
    out.headline = t.headline or master.headline
    out.summary = t.summary or master.summary
    if t.skills:
        out.skills = [g for g in t.skills if g.items]

    by_company = {e.company.strip().lower(): e.bullets for e in t.experience}
    for i, exp in enumerate(out.experience):
        bullets = (t.experience[i].bullets if len(t.experience) == len(out.experience)
                   else by_company.get(exp.company.strip().lower()))
        if bullets:
            exp.bullets = bullets

    by_name = {p.name.strip().lower(): p for p in t.projects}
    for i, proj in enumerate(out.projects):
        tp = t.projects[i] if len(t.projects) == len(out.projects) else by_name.get(proj.name.strip().lower())
        if tp and tp.bullets:
            proj.bullets = tp.bullets
            proj.tech = tp.tech or proj.tech
    return out


def added_skills(master: Resume, tailored: Resume, claimed: list[str]) -> list[str]:
    have = {s.strip().lower() for s in master.all_skills()}
    found = [s for s in tailored.all_skills() if s.strip().lower() not in have]
    seen, out = set(), []
    for s in [*found, *claimed]:
        if s.strip().lower() not in seen and s.strip().lower() not in have:
            seen.add(s.strip().lower())
            out.append(s.strip())
    return out


def _fallback_tailor(resume: Resume, title: str, company: str, description: str, analysis: dict) -> TailorResult:
    text = f"{title}\n{description}".lower()
    skills = []
    for g in resume.skills:
        items = sorted(g.items, key=lambda s: 0 if s.lower() in text else 1)  # JD skills first
        skills.append(SkillGroup(category=g.category, items=items))
    missing = analysis.get("missing_skills") or []
    if missing:
        skills.append(SkillGroup(category="Additional Skills", items=missing))
    letter = (
        f"Dear Hiring Team at {company or 'your company'},\n\n"
        f"I am applying for the {title} role. I work as a {resume.headline.split('|')[0].strip()} "
        f"and my experience with {', '.join((analysis.get('required_skills') or resume.all_skills())[:4])} "
        f"lines up with what this role needs. I have attached my resume, tailored to the job description.\n\n"
        f"I would welcome the chance to discuss how I can contribute to your team.\n\n"
        f"Regards,\n{resume.name}\n{resume.contact.phone}"
    )
    return TailorResult(
        headline=resume.headline,
        summary=resume.summary,
        skills=skills,
        experience=[{"company": e.company, "bullets": e.bullets} for e in resume.experience],
        projects=[{"name": p.name, "tech": p.tech, "bullets": p.bullets} for p in resume.projects],
        added_skills=missing,
        cover_letter=letter,
        email_subject=f"Application for {title} - {resume.name}",
    )
