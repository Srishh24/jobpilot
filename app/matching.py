"""Free, local matching: keyword score, location filter, apply-email detection."""
from __future__ import annotations

import re

from .profile import Preferences
from .schemas import Resume

# Extra spellings that should count as the same skill.
ALIASES: dict[str, list[str]] = {
    "aws": ["amazon web services"],
    "ec2": ["elastic compute cloud"],
    "s3": ["simple storage service"],
    "iam": ["identity and access management"],
    "systems manager (ssm)": ["ssm", "systems manager"],
    "amazon athena": ["athena"],
    "aws glue": ["glue"],
    "aws glue data catalog": ["glue catalog", "data catalog"],
    "amazon quicksight": ["quicksight"],
    "amazon bedrock": ["bedrock"],
    "generative ai": ["genai", "gen ai", "llm", "llms"],
    "llm agents": ["ai agents", "agentic", "agents"],
    "rag": ["retrieval augmented generation", "retrieval-augmented generation"],
    "aws cdk": ["cdk"],
    "github actions": ["ci/cd", "cicd"],
    "amazon ecs": ["ecs"],
    "amazon eks basics": ["eks", "kubernetes"],
    "linux administration": ["linux"],
    "monitoring & alerting": ["monitoring", "observability"],
    "incident management": ["incident response", "on-call"],
    "cost optimization": ["finops", "cost optimisation"],
    "backup & dr": ["disaster recovery", "aws backup"],
    "s3 data lake": ["data lake"],
    "openai api": ["openai", "chatgpt"],
    "prompt engineering": ["prompting"],
}

TITLE_HINTS = ["cloud", "aws", "devops", "sre", "site reliability", "automation", "cloudops",
               "infrastructure", "platform", "data engineer", "ai engineer", "mlops", "genai", "it operations"]

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
EMAIL_BLOCK = ("noreply", "no-reply", "donotreply", "privacy", "example.com", "support@", "abuse@", "unsubscribe")
EMAIL_PREFER = ("career", "hr", "job", "hiring", "recruit", "talent", "resume", "cv", "apply", "people")


def _pattern(term: str) -> re.Pattern:
    # Word boundaries that also work for terms like "c++" or "ci/cd".
    return re.compile(r"(?<![a-z0-9])" + re.escape(term.lower()) + r"(?![a-z0-9])")


def sub_terms(s: str) -> list[str]:
    """Extra search terms from a skill's parts: "Digital Signal Processing (DSP)" -> ["digital signal processing", "dsp"]."""
    m = re.match(r"^(.*?)\s*\((.*)\)\s*$", s)
    parts = [m.group(1), *m.group(2).split(",")] if m else [s]
    out = [x.strip() for p in parts for x in p.split(" / ")]
    return [x for x in out if len(x) >= 2 and x != s]


def keyword_match(resume: Resume, title: str, description: str, prefs: Preferences) -> tuple[int, list[str]]:
    """Score 0-100. Each matched skill is 8 points; a related title adds 20."""
    text = f"{title}\n{description}".lower()
    matched: list[str] = []
    for skill in resume.all_skills():
        terms = [skill.lower(), *ALIASES.get(skill.lower(), []), *sub_terms(skill.lower())]
        if any(_pattern(t).search(text) for t in terms):
            matched.append(skill)
    t = title.lower()
    roles = [r.lower() for r in prefs.target_roles]
    title_bonus = 20 if any(h in t for h in TITLE_HINTS) or any(r in t for r in roles) else 0
    return min(100, len(matched) * 8 + title_bonus), matched


def title_excluded(title: str, prefs: Preferences) -> bool:
    t = title.lower()
    return any(_pattern(k).search(t) for k in prefs.exclude_title_keywords)


def location_ok(location: str, is_remote: bool, country: str, prefs: Preferences) -> bool:
    loc = location.lower()
    if any(_pattern(k.lower()).search(loc) for k in prefs.location_keywords):
        return True
    in_india = country.lower() in ("in", "ind", "india") or bool(re.search(r"\bindia\b|\bin\b$", loc))
    return bool(prefs.include_remote_india and is_remote and in_india)


def find_apply_email(description: str) -> str:
    """Pick the address a JD asks resumes to be sent to, if any."""
    found = [e.rstrip(".") for e in EMAIL_RE.findall(description or "")]
    found = [e for e in found if not any(b in e.lower() for b in EMAIL_BLOCK)]
    if not found:
        return ""
    preferred = [e for e in found if any(p in e.lower().split("@")[0] for p in EMAIL_PREFER)]
    return (preferred or found)[0]


def dedup_key(title: str, company: str, location: str) -> str:
    def norm(s: str) -> str:
        return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()
    city = norm(location).split(" ")[0] if location else ""
    return f"{norm(title)}|{norm(company)}|{city}"


# Common JD skills, used to spot skills a JD asks for that the master lacks
# (only needed when no AI key is configured).
COMMON_TECH = [
    "Azure", "GCP", "Kubernetes", "Helm", "Argo CD", "Prometheus", "Grafana", "Datadog", "New Relic",
    "Splunk", "ELK", "OpenSearch", "PagerDuty", "GitLab CI", "Jenkins", "Ansible", "Terraform", "Packer",
    "Python", "Go", "Java", "PowerShell", "Shell Scripting", "Redshift", "Snowflake", "Databricks",
    "Apache Spark", "PySpark", "Airflow", "Kafka", "Amazon Kinesis", "Power BI", "Tableau", "SageMaker",
    "MLflow", "PyTorch", "TensorFlow", "LangGraph", "Vector Database", "Pinecone", "Networking",
    "Load Balancing", "AWS WAF", "GuardDuty", "Security Hub", "KMS", "Secrets Manager", "API Gateway",
    "Aurora", "ElastiCache", "CloudFront", "AWS Control Tower", "AWS SSO", "Nagios", "Zabbix",
]


def jd_skills_missing(resume: Resume, title: str, description: str) -> list[str]:
    text = f"{title}\n{description}".lower()
    # Exact names only: e.g. "Amazon EKS basics" counts as a match for "Kubernetes" in scoring,
    # but a JD that asks for Kubernetes should still list it as something to prepare.
    have = {s.lower() for s in resume.all_skills()}
    return [t for t in COMMON_TECH if t.lower() not in have and _pattern(t.lower()).search(text)]
