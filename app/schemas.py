"""Pydantic models for resumes and AI outputs."""
from __future__ import annotations

from pydantic import BaseModel, Field


class Contact(BaseModel):
    email: str = ""
    phone: str = ""
    location: str = ""
    linkedin: str = ""
    github: str = ""


class SkillGroup(BaseModel):
    category: str
    items: list[str] = Field(default_factory=list)


class Experience(BaseModel):
    company: str
    title: str
    location: str = ""
    start: str = ""
    end: str = ""
    bullets: list[str] = Field(default_factory=list)


class Project(BaseModel):
    name: str
    tech: str = ""
    bullets: list[str] = Field(default_factory=list)


class Certification(BaseModel):
    name: str
    issuer: str = ""
    year: str = ""


class Education(BaseModel):
    degree: str
    institution: str = ""
    year: str = ""
    details: str = ""


class Resume(BaseModel):
    name: str
    headline: str = ""
    contact: Contact = Field(default_factory=Contact)
    summary: str = ""
    skills: list[SkillGroup] = Field(default_factory=list)
    experience: list[Experience] = Field(default_factory=list)
    projects: list[Project] = Field(default_factory=list)
    certifications: list[Certification] = Field(default_factory=list)
    education: list[Education] = Field(default_factory=list)

    def all_skills(self) -> list[str]:
        return [s for g in self.skills for s in g.items]


# ---- AI structured outputs -------------------------------------------------


class JobAnalysis(BaseModel):
    summary: str = Field(description="Two-sentence summary of the role and team.")
    required_skills: list[str] = Field(description="Must-have skills and tools named in the JD.")
    nice_to_have: list[str] = Field(description="Preferred or bonus skills named in the JD.")
    experience_required: str = Field(description="Years of experience asked for, e.g. '2-4 years'. Empty if not stated.")
    seniority: str = Field(description="One of: intern, junior, mid, senior, lead, manager, unknown.")
    salary: str = Field(description="Salary or CTC if stated, else empty.")
    apply_email: str = Field(description="Email address the JD asks candidates to send resumes to, copied exactly. Empty if none.")
    match_score: int = Field(description="0-100: how well the candidate fits this JD.")
    match_reasons: str = Field(description="One or two sentences on why the score is what it is.")
    missing_skills: list[str] = Field(description="Required skills the candidate's master resume does not show.")


class TailoredBullets(BaseModel):
    company: str = Field(description="Company name, copied from the master resume.")
    bullets: list[str]


class TailoredProject(BaseModel):
    name: str = Field(description="Project name, copied from the master resume.")
    tech: str
    bullets: list[str]


class TailorResult(BaseModel):
    headline: str
    summary: str
    skills: list[SkillGroup]
    experience: list[TailoredBullets] = Field(description="Same entries, same order as the master resume.")
    projects: list[TailoredProject] = Field(description="Same entries, same order as the master resume.")
    added_skills: list[str] = Field(description="Every skill you added that is NOT in the master resume.")
    cover_letter: str = Field(description="Short cover letter / email body, 120-180 words, plain text.")
    email_subject: str
