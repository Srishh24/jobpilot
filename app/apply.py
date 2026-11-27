"""Send an approved application by email (SMTP, e.g. Gmail with an app password)."""
from __future__ import annotations

import smtplib
import ssl
from datetime import datetime
from email.message import EmailMessage
from email.utils import formataddr, make_msgid
from pathlib import Path

from sqlmodel import func, select

from . import config
from .db import Application, AppStatus, session


def emails_sent_today() -> int:
    start = datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0)
    with session() as s:
        q = select(func.count()).select_from(Application).where(
            Application.channel == "email", Application.applied_at >= start,
            Application.status != AppStatus.DRAFT)
        return s.exec(q).one()


def send_application_email(to: str, subject: str, body: str, pdf: Path, attachment_name: str,
                           reply_to: str = "") -> None:
    if not (config.SMTP_USER and config.SMTP_PASSWORD):
        raise RuntimeError("SMTP is not configured. Set SMTP_USER and SMTP_PASSWORD in .env.")
    if emails_sent_today() >= config.DAILY_EMAIL_LIMIT:
        raise RuntimeError(f"Daily email limit reached ({config.DAILY_EMAIL_LIMIT}). Raise DAILY_EMAIL_LIMIT in .env if needed.")

    msg = EmailMessage()
    msg["From"] = formataddr((config.SMTP_FROM_NAME, config.SMTP_USER)) if config.SMTP_FROM_NAME else config.SMTP_USER
    msg["To"] = to
    msg["Subject"] = subject
    msg["Message-ID"] = make_msgid()
    if reply_to:
        msg["Reply-To"] = reply_to
    msg.set_content(body)
    msg.add_attachment(pdf.read_bytes(), maintype="application", subtype="pdf", filename=attachment_name)

    ctx = ssl.create_default_context()
    if config.SMTP_PORT == 465:
        with smtplib.SMTP_SSL(config.SMTP_HOST, config.SMTP_PORT, context=ctx, timeout=30) as smtp:
            smtp.login(config.SMTP_USER, config.SMTP_PASSWORD)
            smtp.send_message(msg)
    else:
        with smtplib.SMTP(config.SMTP_HOST, config.SMTP_PORT, timeout=30) as smtp:
            smtp.starttls(context=ctx)
            smtp.login(config.SMTP_USER, config.SMTP_PASSWORD)
            smtp.send_message(msg)
