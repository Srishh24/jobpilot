"""Runtime settings, read from environment variables or the .env file."""
from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

DATA_DIR = Path(os.getenv("JOBPILOT_DATA_DIR", ROOT / "data"))
RESUME_DIR = DATA_DIR / "resumes"
DEFAULTS_DIR = Path(__file__).resolve().parent / "defaults"
DATA_DIR.mkdir(parents=True, exist_ok=True)
RESUME_DIR.mkdir(parents=True, exist_ok=True)


def env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


# AI. Haiku is cheap enough to analyze every job; Sonnet writes the resumes.
ANTHROPIC_API_KEY = env("ANTHROPIC_API_KEY")
ANALYZE_MODEL = env("ANALYZE_MODEL", "claude-haiku-5-5")
TAILOR_MODEL = env("TAILOR_MODEL", "claude-sonnet-5-5")

# Job sources
RAPIDAPI_KEY = env("RAPIDAPI_KEY")  # JSearch (Google for Jobs: LinkedIn, Naukri, Indeed, ...)
ADZUNA_APP_ID = env("ADZUNA_APP_ID")
ADZUNA_APP_KEY = env("ADZUNA_APP_KEY")

# Email applying
SMTP_HOST = env("SMTP_HOST", "smtp.gmail.com")
SMTP_PORT = int(env("SMTP_PORT", "587") or 587)
SMTP_USER = env("SMTP_USER")
SMTP_PASSWORD = env("SMTP_PASSWORD")
SMTP_FROM_NAME = env("SMTP_FROM_NAME")
DAILY_EMAIL_LIMIT = int(env("DAILY_EMAIL_LIMIT", "15") or 15)


def status() -> dict[str, bool]:
    """Which integrations are configured (never exposes values)."""
    return {
        "anthropic": bool(ANTHROPIC_API_KEY),
        "jsearch": bool(RAPIDAPI_KEY),
        "adzuna": bool(ADZUNA_APP_ID and ADZUNA_APP_KEY),
        "smtp": bool(SMTP_USER and SMTP_PASSWORD),
    }
