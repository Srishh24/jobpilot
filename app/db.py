"""SQLite storage for jobs, applications and background runs."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Optional

from sqlalchemy import JSON, Column, Text
from sqlmodel import Field, Session, SQLModel, create_engine

from .config import DATA_DIR

engine = create_engine(
    f"sqlite:///{DATA_DIR / 'jobpilot.db'}",
    connect_args={"check_same_thread": False},
)


def now() -> datetime:
    """Timezone-aware local time (SQLModel stores it as UTC)."""
    return datetime.now().astimezone()


class JobStatus:
    NEW = "new"            # found, keyword-scored
    ANALYZED = "analyzed"  # AI read the JD
    QUEUED = "queued"      # tailored resume waiting for your review
    APPLIED = "applied"
    SKIPPED = "skipped"


class AppStatus:
    DRAFT = "draft"  # in the review queue
    APPLIED = "applied"
    INTERVIEW = "interview"
    OFFER = "offer"
    REJECTED = "rejected"
    NO_RESPONSE = "no_response"
    WITHDRAWN = "withdrawn"

    TRACKED = [APPLIED, INTERVIEW, OFFER, REJECTED, NO_RESPONSE, WITHDRAWN]


class Job(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    source: str  # jsearch | adzuna | manual
    external_id: str = ""
    dedup_key: str = Field(index=True, unique=True)
    title: str
    company: str = ""
    location: str = ""
    publisher: str = ""  # LinkedIn, Naukri.com, Indeed, company site ...
    url: str = ""
    apply_options: list[dict[str, Any]] = Field(default_factory=list, sa_column=Column(JSON))
    description: str = Field(default="", sa_column=Column(Text))
    employment_type: str = ""
    is_remote: bool = False
    salary: str = ""
    posted_at: str = ""
    apply_email: str = ""

    keyword_score: int = 0
    matched_skills: list[str] = Field(default_factory=list, sa_column=Column(JSON))

    ai_score: Optional[int] = None
    analysis: dict[str, Any] = Field(default_factory=dict, sa_column=Column(JSON))

    status: str = Field(default=JobStatus.NEW, index=True)
    error: str = ""
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)


class Application(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    job_id: int = Field(foreign_key="job.id", unique=True)
    resume: dict[str, Any] = Field(default_factory=dict, sa_column=Column(JSON))
    added_skills: list[str] = Field(default_factory=list, sa_column=Column(JSON))
    cover_letter: str = Field(default="", sa_column=Column(Text))
    email_subject: str = ""
    channel: str = "assisted"  # email | assisted
    apply_target: str = ""  # email address or URL
    pdf_path: str = ""
    tailor_model: str = ""
    status: str = Field(default=AppStatus.DRAFT, index=True)
    applied_at: Optional[datetime] = None
    notes: str = Field(default="", sa_column=Column(Text))
    error: str = ""
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)


class Run(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    kind: str  # search | analyze | tailor
    status: str = "running"  # running | done | failed
    message: str = Field(default="", sa_column=Column(Text))
    started_at: datetime = Field(default_factory=now)
    finished_at: Optional[datetime] = None


def init_db() -> None:
    SQLModel.metadata.create_all(engine)


def session() -> Session:
    return Session(engine, expire_on_commit=False)
