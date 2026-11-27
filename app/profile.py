"""Load and save the master resume and search preferences (YAML files in data/)."""
from __future__ import annotations

import shutil
from pathlib import Path

import yaml
from pydantic import BaseModel, Field, ValidationError

from .config import DATA_DIR, DEFAULTS_DIR
from .schemas import Resume

MASTER_PATH = DATA_DIR / "master_resume.yaml"
PREFS_PATH = DATA_DIR / "preferences.yaml"


class Board(BaseModel):
    ats: str  # greenhouse | lever | ashby
    slug: str
    name: str = ""


DEFAULT_BOARDS = [
    Board(ats="lever", slug="paytm", name="Paytm"),
    Board(ats="lever", slug="meesho", name="Meesho"),
    Board(ats="greenhouse", slug="mongodb", name="MongoDB"),
    Board(ats="greenhouse", slug="agoda", name="Agoda"),
    Board(ats="greenhouse", slug="pubmatic", name="PubMatic"),
    Board(ats="greenhouse", slug="airbnb", name="Airbnb"),
    Board(ats="greenhouse", slug="zscaler", name="Zscaler"),
    Board(ats="greenhouse", slug="inmobi", name="InMobi"),
    Board(ats="greenhouse", slug="rubrik", name="Rubrik"),
    Board(ats="greenhouse", slug="okta", name="Okta"),
    Board(ats="greenhouse", slug="newrelic", name="New Relic"),
    Board(ats="greenhouse", slug="elastic", name="Elastic"),
    Board(ats="greenhouse", slug="databricks", name="Databricks"),
    Board(ats="ashby", slug="sarvam", name="Sarvam AI"),
    Board(ats="ashby", slug="openai", name="OpenAI"),
    Board(ats="ashby", slug="snowflake", name="Snowflake"),
]

DEFAULT_ANSWERS = {
    "notice period": "[30 days]",
    "current ctc": "[X LPA]",
    "expected ctc": "[Y LPA]",
    "total experience": "[3]",
    "years of experience": "[3]",
}


class Preferences(BaseModel):
    target_roles: list[str] = Field(default_factory=list)
    search_locations: list[str] = Field(default_factory=list)
    location_keywords: list[str] = Field(default_factory=list)
    include_remote_india: bool = True
    date_posted: str = "week"
    exclude_title_keywords: list[str] = Field(default_factory=list)
    min_keyword_score: int = 15
    auto_tailor_min_ai_score: int = 55
    max_requests_per_run: int = 18
    company_boards: list[Board] = Field(default_factory=lambda: list(DEFAULT_BOARDS))
    application_answers: dict[str, str] = Field(default_factory=lambda: dict(DEFAULT_ANSWERS))


def _ensure(path: Path, default_name: str) -> None:
    if not path.exists():
        shutil.copy(DEFAULTS_DIR / default_name, path)


def master_text() -> str:
    _ensure(MASTER_PATH, "master_resume.yaml")
    return MASTER_PATH.read_text()


def prefs_text() -> str:
    _ensure(PREFS_PATH, "preferences.yaml")
    return PREFS_PATH.read_text()


def load_master() -> Resume:
    return Resume.model_validate(yaml.safe_load(master_text()))


def load_prefs() -> Preferences:
    return Preferences.model_validate(yaml.safe_load(prefs_text()) or {})


def _validate(text: str, model: type[BaseModel]) -> str | None:
    try:
        model.model_validate(yaml.safe_load(text) or {})
    except yaml.YAMLError as e:
        return f"YAML syntax error: {e}"
    except ValidationError as e:
        return f"Invalid fields: {e}"
    return None


def save_master(text: str) -> str | None:
    """Validate then save. Returns an error message, or None on success."""
    err = _validate(text, Resume)
    if err is None:
        MASTER_PATH.write_text(text)
    return err


def save_prefs(text: str) -> str | None:
    err = _validate(text, Preferences)
    if err is None:
        PREFS_PATH.write_text(text)
    return err
