"""Render a Resume to an ATS-friendly, single-column PDF."""
from __future__ import annotations

import re
from pathlib import Path
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import HRFlowable, KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from .config import RESUME_DIR
from .schemas import Resume

ACCENT = colors.HexColor("#1f3a5f")


def _fonts() -> tuple[str, str]:
    """Use Arial from macOS when present (covers the rupee sign); fall back to Helvetica."""
    base = Path("/System/Library/Fonts/Supplemental")
    reg, bold = base / "Arial.ttf", base / "Arial Bold.ttf"
    if reg.exists() and bold.exists():
        try:
            pdfmetrics.registerFont(TTFont("ResumeSans", str(reg)))
            pdfmetrics.registerFont(TTFont("ResumeSans-Bold", str(bold)))
            return "ResumeSans", "ResumeSans-Bold"
        except Exception:  # pragma: no cover - font file unreadable
            pass
    return "Helvetica", "Helvetica-Bold"


FONT, BOLD = _fonts()
S = {
    "name": ParagraphStyle("name", fontName=BOLD, fontSize=19, leading=23, textColor=ACCENT),
    "headline": ParagraphStyle("headline", fontName=FONT, fontSize=10.5, leading=14),
    "contact": ParagraphStyle("contact", fontName=FONT, fontSize=9, leading=12, textColor=colors.HexColor("#444444")),
    "h": ParagraphStyle("h", fontName=BOLD, fontSize=10.5, leading=13, textColor=ACCENT, spaceBefore=7),
    "body": ParagraphStyle("body", fontName=FONT, fontSize=9.5, leading=12.5),
    "role": ParagraphStyle("role", fontName=BOLD, fontSize=10, leading=13),
    "date": ParagraphStyle("date", fontName=FONT, fontSize=9.5, leading=13, alignment=TA_RIGHT),
    "sub": ParagraphStyle("sub", fontName=FONT, fontSize=9, leading=12, textColor=colors.HexColor("#555555")),
    "bullet": ParagraphStyle("bullet", fontName=FONT, fontSize=9.5, leading=12.5, leftIndent=11, bulletIndent=2),
}


def e(text: str) -> str:
    return escape(text or "")


def _section(title: str) -> list:
    return [Paragraph(title.upper(), S["h"]),
            HRFlowable(width="100%", thickness=0.6, color=ACCENT, spaceBefore=1, spaceAfter=4)]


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
    contact = " | ".join(x for x in (c.phone, c.email, c.location, c.linkedin, c.github) if x)
    story += [Paragraph(e(contact), S["contact"]), Spacer(1, 3)]

    if r.summary:
        story += _section("Professional Summary") + [Paragraph(e(r.summary), S["body"])]

    if r.skills:
        story += _section("Technical Skills")
        for g in r.skills:
            story.append(Paragraph(f"<font name='{BOLD}'>{e(g.category)}:</font> {e(', '.join(g.items))}", S["body"]))

    if r.experience:
        story += _section("Professional Experience")
        for x in r.experience:
            dates = " - ".join(p for p in (x.start, x.end) if p)
            head = [_row(f"{e(x.title)}, {e(x.company)}", dates)]
            if x.location:
                head.append(Paragraph(e(x.location), S["sub"]))
            bullets = _bullets(x.bullets)
            story.append(KeepTogether(head + bullets[:2]))
            story += bullets[2:] + [Spacer(1, 3)]

    if r.projects:
        story += _section("Projects")
        for p in r.projects:
            head = f"{e(p.name)}" + (f"<font name='{FONT}' color='#555555'> | {e(p.tech)}</font>" if p.tech else "")
            story.append(KeepTogether([Paragraph(head, S["role"]), *_bullets(p.bullets)]))

    if r.certifications:
        story += _section("Certifications")
        story += _bullets([" - ".join(x for x in (c.name, c.issuer, c.year) if x) for c in r.certifications])

    if r.education:
        story += _section("Education")
        for ed in r.education:
            story.append(_row(f"{e(ed.degree)}, {e(ed.institution)}" if ed.institution else e(ed.degree), ed.year))
            if ed.details:
                story.append(Paragraph(e(ed.details), S["sub"]))
    return story


def slug(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9]+", "_", text).strip("_")[:40] or "x"


def render_pdf(r: Resume, job_id: int, company: str) -> Path:
    path = RESUME_DIR / f"{job_id}_{slug(company)}.pdf"
    doc = SimpleDocTemplate(str(path), pagesize=A4, leftMargin=15 * mm, rightMargin=15 * mm,
                            topMargin=12 * mm, bottomMargin=12 * mm, title=f"{r.name} - Resume", author=r.name)
    doc.build(build_story(r))
    return path


def attachment_name(r: Resume, company: str) -> str:
    return f"{slug(r.name)}_Resume_{slug(company)}.pdf"
