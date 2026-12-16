"""Render a Resume to an ATS-friendly, single-column PDF."""
from __future__ import annotations

import io
import re
import threading
from pathlib import Path
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import HRFlowable, KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from .config import RESUME_DIR
from .schemas import Resume

ACCENT = colors.HexColor("#1f3a5f")


def _fonts() -> tuple[str, str, str]:
    """Times New Roman from macOS when present (covers the rupee sign); fall back to built-in Times."""
    base = Path("/System/Library/Fonts/Supplemental")
    files = {"ResumeSerif": "Times New Roman.ttf", "ResumeSerif-Bold": "Times New Roman Bold.ttf",
             "ResumeSerif-Italic": "Times New Roman Italic.ttf"}
    if all((base / f).exists() for f in files.values()):
        try:
            for name, f in files.items():
                pdfmetrics.registerFont(TTFont(name, str(base / f)))
            return "ResumeSerif", "ResumeSerif-Bold", "ResumeSerif-Italic"
        except Exception:  # pragma: no cover - font file unreadable
            pass
    return "Times-Roman", "Times-Bold", "Times-Italic"


FONT, BOLD, ITALIC = _fonts()
GREY = colors.HexColor("#555555")
_BASE = {  # name: (font, size, leading, extra)
    "name": (BOLD, 21, 25, dict(textColor=ACCENT, alignment=TA_CENTER)),
    "headline": (FONT, 10.5, 14, dict(textColor=GREY, alignment=TA_CENTER)),
    "contact": (FONT, 9.5, 12, dict(textColor=GREY, alignment=TA_CENTER)),
    "h": (BOLD, 11.5, 14, dict(textColor=ACCENT, spaceBefore=8)),
    "body": (FONT, 10, 12.5, {}),
    "role": (BOLD, 10.5, 13, {}),
    "date": (BOLD, 10, 13, dict(alignment=TA_RIGHT)),
    "sub": (FONT, 9.5, 12, dict(textColor=GREY)),
    "company": (ITALIC, 9.5, 12, dict(textColor=GREY)),
    "bullet": (FONT, 10, 12.5, dict(leftIndent=14, bulletIndent=3)),
}


def _styles(k: float = 1.0) -> dict[str, ParagraphStyle]:
    out = {}
    for n, (font, size, leading, extra) in _BASE.items():
        ex = dict(extra)
        if "spaceBefore" in ex:
            ex["spaceBefore"] *= k
        out[n] = ParagraphStyle(n, fontName=font, fontSize=size * k, leading=leading * k, **ex)
    return out


S = _styles()
_LOCK = threading.Lock()  # S is swapped while a scaled PDF is built


def e(text: str) -> str:
    return escape(text or "")


def _section(title: str) -> list:
    return [Paragraph(title.upper(), S["h"]),
            HRFlowable(width="100%", thickness=0.8, color=ACCENT, spaceBefore=1, spaceAfter=4)]


def _add(story: list, title: str, first: list, rest: list) -> None:
    """Add a section, keeping its heading on the same page as its first entry."""
    story.append(KeepTogether(_section(title) + first))
    story += rest


def _bullets(items: list[str]) -> list:
    return [Paragraph(e(b), S["bullet"], bulletText="•") for b in items if b.strip()]


def _row(left: str, right: str) -> Table:
    t = Table([[Paragraph(left, S["role"]), Paragraph(e(right), S["date"])]], colWidths=["72%", "28%"])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0),
                           ("RIGHTPADDING", (0, 0), (-1, -1), 0), ("TOPPADDING", (0, 0), (-1, -1), 2),
                           ("BOTTOMPADDING", (0, 0), (-1, -1), 0)]))
    return t


def build_story(r: Resume) -> list:
    story: list = [Paragraph(e(r.name), S["name"])]
    if r.headline:
        story.append(Paragraph(e(r.headline), S["headline"]))
    c = r.contact
    contact = " | ".join(x for x in (c.email, c.phone, c.location, c.linkedin, c.github) if x)
    story += [Paragraph(e(contact), S["contact"]), Spacer(1, 3),
              HRFlowable(width="100%", thickness=0.8, color=ACCENT, spaceBefore=0, spaceAfter=0)]

    if r.summary:
        _add(story, "Professional Summary", [Paragraph(e(r.summary), S["body"])], [])

    if r.skills:
        lines = [Paragraph(f"<font name='{BOLD}'>{e(g.category)}:</font> {e(', '.join(g.items))}",
                           S["bullet"], bulletText="•") for g in r.skills]
        _add(story, "Technical Skills", lines[:2], lines[2:])

    if r.experience:
        rest: list = []
        first: list = []
        for i, x in enumerate(r.experience):
            dates = " \u2013 ".join(p for p in (x.start, x.end) if p)
            head = [_row(e(x.title), dates)]
            where = " \u2014 ".join(p for p in (x.company, x.location) if p)
            if where:
                head.append(Paragraph(e(where), S["company"]))
            bullets = _bullets(x.bullets)
            if i == 0:
                first = head + bullets[:2]
            else:
                rest.append(KeepTogether(head + bullets[:2]))
            rest += bullets[2:] + [Spacer(1, 3)]
        _add(story, "Professional Experience", first, rest)

    if r.projects:
        blocks = []
        for p in r.projects:
            head = f"{e(p.name)}" + (f"<font name='{FONT}' color='#555555'> | {e(p.tech)}</font>" if p.tech else "")
            blocks.append([Paragraph(head, S["role"]), *_bullets(p.bullets)])
        _add(story, "Projects", blocks[0], [KeepTogether(b) for b in blocks[1:]])

    if r.certifications:
        lines = _bullets([" \u2013 ".join(x for x in (c.name, c.issuer, c.year) if x) for c in r.certifications])
        _add(story, "Certifications", lines[:1], lines[1:])

    if r.education:
        blocks = []
        for ed in r.education:
            b = [_row(e(ed.degree), ed.year)]
            if ed.institution:
                b.append(Paragraph(e(ed.institution), S["sub"]))
            if ed.details:
                b.append(Paragraph(e(ed.details), S["sub"]))
            blocks.append(b)
        _add(story, "Education", blocks[0], [KeepTogether(b) for b in blocks[1:]])
    return story


def slug(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9]+", "_", text).strip("_")[:40] or "x"


# ---- one-page fitting (same steps as web/js/pdf.js) ---------------------------------------------
# Content is cut from the end of each list; tailoring puts the items most relevant to the job first.
CONTENT_STEPS: list[dict] = [
    {},
    dict(bullets=(5, 3), projects=2, proj_bullets=2, skill_groups=8, skill_items=10, certs=3),
    dict(bullets=(4, 3), projects=2, proj_bullets=2, skill_groups=7, skill_items=9, certs=2, sentences=3),
    dict(bullets=(4, 2), projects=2, proj_bullets=2, skill_groups=6, skill_items=8, certs=2, sentences=3),
    dict(bullets=(4, 2), projects=1, proj_bullets=2, skill_groups=6, skill_items=8, certs=1, sentences=3, edu_details=False),
    dict(bullets=(3, 2), projects=1, proj_bullets=2, skill_groups=5, skill_items=7, certs=1, sentences=2, edu_details=False),
    dict(bullets=(3, 1), projects=1, proj_bullets=1, skill_groups=4, skill_items=6, certs=1, sentences=2, edu_details=False),
]
SCALES = (1.0, 0.95, 0.9)


def trim_resume(r: Resume, st: dict) -> Resume:
    out = r.model_copy(deep=True)
    cut = (lambda xs, n: list(xs) if n is None else list(xs)[:n])
    if "bullets" in st:
        for i, x in enumerate(out.experience):
            x.bullets = cut(x.bullets, st["bullets"][0 if i == 0 else 1])
    out.projects = cut(out.projects, st.get("projects"))
    for p in out.projects:
        p.bullets = cut(p.bullets, st.get("proj_bullets"))
    out.skills = cut(out.skills, st.get("skill_groups"))
    for g in out.skills:
        g.items = cut(g.items, st.get("skill_items"))
    out.certifications = cut(out.certifications, st.get("certs"))
    if st.get("sentences") and out.summary:
        out.summary = " ".join(re.split(r"(?<=\.)\s+", out.summary)[: st["sentences"]])
    if st.get("edu_details") is False:
        for ed in out.education:
            ed.details = ""
    return out


def _build(target, r: Resume, k: float) -> int:
    """Build the PDF into target (path or buffer) at font scale k; returns the page count."""
    global S
    pages = [0]

    def count(_canvas, _doc):
        pages[0] += 1

    with _LOCK:
        S = _styles(k)
        try:
            doc = SimpleDocTemplate(target, pagesize=A4, leftMargin=15 * mm, rightMargin=15 * mm,
                                    topMargin=12 * mm * k, bottomMargin=12 * mm * k,
                                    title=f"{r.name} - Resume", author=r.name)
            doc.build(build_story(r), onFirstPage=count, onLaterPages=count)
        finally:
            S = _styles()
    return pages[0]


def fit_one_page(r: Resume) -> tuple[Resume, float]:
    """The first trimmed version and font scale that fits on one page (the smallest one if none does)."""
    for c in CONTENT_STEPS:
        for k in SCALES:
            t = trim_resume(r, c)
            if _build(io.BytesIO(), t, k) <= 1:
                return t, k
    return trim_resume(r, CONTENT_STEPS[-1]), SCALES[-1]


def render_pdf(r: Resume, job_id: int, company: str, one_page: bool = True) -> Path:
    """Tailored resumes are always fitted to one page; pass one_page=False for the full master."""
    path = RESUME_DIR / f"{job_id}_{slug(company)}.pdf"
    r, k = fit_one_page(r) if one_page else (r, 1.0)
    _build(str(path), r, k)
    return path


def attachment_name(r: Resume, company: str) -> str:
    return f"{slug(r.name)}_Resume_{slug(company)}.pdf"
