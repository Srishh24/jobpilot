// Free, local matching (same rules as app/matching.py): the KW score.

export const ALIASES = {
  "aws": ["amazon web services"], "ec2": ["elastic compute cloud"], "s3": ["simple storage service"],
  "iam": ["identity and access management"], "systems manager (ssm)": ["ssm", "systems manager"],
  "amazon athena": ["athena"], "aws glue": ["glue"], "aws glue data catalog": ["glue catalog", "data catalog"],
  "amazon quicksight": ["quicksight"], "amazon bedrock": ["bedrock"], "generative ai": ["genai", "gen ai", "llm", "llms"],
  "llm agents": ["ai agents", "agentic", "agents"], "rag": ["retrieval augmented generation", "retrieval-augmented generation"],
  "aws cdk": ["cdk"], "github actions": ["ci/cd", "cicd"], "amazon ecs": ["ecs"], "amazon eks basics": ["eks", "kubernetes"],
  "linux administration": ["linux"], "monitoring & alerting": ["monitoring", "observability"],
  "incident management": ["incident response", "on-call"], "cost optimization": ["finops", "cost optimisation"],
  "backup & dr": ["disaster recovery", "aws backup"], "s3 data lake": ["data lake"], "openai api": ["openai", "chatgpt"],
  "prompt engineering": ["prompting"], "javascript": ["js"], "typescript": ["ts"], "node.js": ["nodejs", "node"],
  "react": ["react.js", "reactjs"], "postgresql": ["postgres"], "kubernetes": ["k8s"], "machine learning": ["ml"],
  "microsoft excel": ["excel"], "power bi": ["powerbi"],
};

// Role words come from your own target roles and resume headline, so nobody is nudged toward one field.
const GENERIC_WORDS = ["engineer", "developer", "manager", "senior", "analyst", "associate", "specialist", "lead", "junior"];

const reCache = new Map();
export function pattern(term) {
  let re = reCache.get(term);
  if (!re) {
    re = new RegExp("(?<![a-z0-9])" + term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![a-z0-9])");
    reCache.set(term, re);
  }
  return re;
}

/** Extra search terms from a skill's parts: "Digital Signal Processing (DSP)" -> ["digital signal processing", "dsp"],
 *  "Mobile Communication (4G LTE, 5G)" -> [..., "4g lte", "5g"], "Bash / Shell Scripting" -> ["bash", "shell scripting"]. */
const subCache = new Map();
export function subTerms(s) {
  if (subCache.has(s)) return subCache.get(s);
  const m = s.match(/^(.*?)\s*\((.*)\)\s*$/);
  const parts = m ? [m[1], ...m[2].split(",")] : [s];
  const out = parts.flatMap((p) => p.split(" / ")).map((p) => p.trim()).filter((p) => p.length >= 2 && p !== s);
  subCache.set(s, out);
  return out;
}

export function allSkills(resume) {
  return (resume?.skills || []).flatMap((g) => g.items || []).filter(Boolean);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function monthIndex(text, fallbackNow) {
  const t = String(text || "").toLowerCase().replace(/[\[\]]/g, "").trim();
  if (!t) return null;
  if (/present|current|now|ongoing/.test(t)) return fallbackNow;
  const y = t.match(/(19|20)\d{2}/);
  if (!y) return null;
  const m = MONTHS.findIndex((x) => t.includes(x));
  return Number(y[0]) * 12 + (m < 0 ? 0 : m);
}

/** Years of professional experience: from the dates in the resume's experience entries, else the "total experience" answer. */
export function candidateYears(resume, settings) {
  const now = new Date().getFullYear() * 12 + new Date().getMonth();
  const spans = (resume?.experience || []).map((x) => [monthIndex(x.start, now), monthIndex(x.end, now)]).filter(([a, b]) => a !== null && b !== null && b >= a)
    .sort((p, q) => p[0] - q[0]);
  let months = 0, end = -1;
  for (const [a, b] of spans) { const from = Math.max(a, end); if (b > from) months += b - from; end = Math.max(end, b); }
  if (months) return Math.round((months / 12) * 10) / 10;
  const typed = parseFloat(String(settings?.answers?.totalExperience || "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(typed) ? typed : null;
}

/** The minimum years of experience a job asks for (first "N years" / "N-M years" / "N+ years" near the word experience). */
export function requiredYears(text) {
  const t = String(text || "").toLowerCase();
  const re = /(\d{1,2})(?:\s*(?:\+|-|\u2013|to)\s*(\d{1,2}))?\s*\+?\s*(?:years?|yrs?)\b/g;
  let m;
  while ((m = re.exec(t))) {
    const around = t.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60);
    if (/experience|exp\b/.test(around)) return Number(m[1]);
  }
  return null;
}

const SENIOR_TITLE = /\b(senior|sr\.?|lead|staff|principal|architect|manager)\b/;

/** Points to take off when the job asks for more experience than you have. */
export function experiencePenalty(resume, settings, title, description) {
  const have = candidateYears(resume, settings);
  if (have === null) return { penalty: 0, have, need: null };
  const need = requiredYears(description);
  let penalty = 0;
  if (need !== null) penalty = need - have > 1 ? Math.min(45, Math.round((need - have - 1) * 15)) : 0;
  else if (have < 4 && SENIOR_TITLE.test((title || "").toLowerCase())) penalty = 15;
  return { penalty, have, need };
}

/** Returns {score 0-100, matched skills}. 8 points per matched skill, +20 for a related title, minus an experience-gap penalty. */
export function keywordMatch(resume, settings, title, description) {
  const text = `${title}\n${description}`.toLowerCase();
  const matched = [];
  for (const skill of allSkills(resume)) {
    const s = skill.toLowerCase().trim();
    if (!s) continue;
    const terms = [s, ...(ALIASES[s] || []), ...subTerms(s)];
    // includes() first: it is much cheaper than the word-boundary regex and rules out most skills.
    if (terms.some((t) => text.includes(t) && pattern(t).test(text))) matched.push(skill);
  }
  const t = (title || "").toLowerCase();
  const roles = [...(settings.targetRoles || []), ...String(resume?.headline || "").split("|")].map((r) => r.trim().toLowerCase()).filter((r) => r.length > 2);
  const roleWords = roles.flatMap((r) => r.split(/\s+/)).filter((w) => w.length > 3 && !GENERIC_WORDS.includes(w));
  const related = roles.some((r) => t.includes(r)) || roleWords.some((w) => pattern(w).test(t));
  const exp = experiencePenalty(resume, settings, title, description);
  // Cap first, then subtract: with a long skill list the raw total is often far above 100, which hid the penalty.
  return { score: Math.max(0, Math.min(100, matched.length * 8 + (related ? 20 : 0)) - exp.penalty), matched, experience: exp };
}

export function titleExcluded(title, settings) {
  const t = (title || "").toLowerCase();
  return (settings.excludeTitle || []).some((k) => k.trim() && pattern(k.trim().toLowerCase()).test(t));
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_BLOCK = ["noreply", "no-reply", "donotreply", "privacy", "example.com", "support@", "abuse@", "unsubscribe"];
const EMAIL_PREFER = ["career", "hr", "job", "hiring", "recruit", "talent", "resume", "cv", "apply", "people"];

export function findApplyEmail(description) {
  const found = ((description || "").match(EMAIL_RE) || []).map((e) => e.replace(/\.$/, ""))
    .filter((e) => !EMAIL_BLOCK.some((b) => e.toLowerCase().includes(b)));
  if (!found.length) return "";
  return found.find((e) => EMAIL_PREFER.some((p) => e.toLowerCase().split("@")[0].includes(p))) || found[0];
}

const COMMON_TECH = ["Azure", "GCP", "Kubernetes", "Helm", "Argo CD", "Prometheus", "Grafana", "Datadog", "New Relic", "Splunk",
  "ELK", "OpenSearch", "PagerDuty", "GitLab CI", "Jenkins", "Ansible", "Terraform", "Packer", "Python", "Go", "Java",
  "PowerShell", "Shell Scripting", "Redshift", "Snowflake", "Databricks", "Apache Spark", "PySpark", "Airflow", "Kafka",
  "Amazon Kinesis", "Power BI", "Tableau", "SageMaker", "MLflow", "PyTorch", "TensorFlow", "LangGraph", "Vector Database",
  "Pinecone", "Networking", "Load Balancing", "AWS WAF", "GuardDuty", "Security Hub", "KMS", "Secrets Manager", "API Gateway",
  "Aurora", "ElastiCache", "CloudFront", "AWS Control Tower", "Nagios", "Zabbix", "SQL", "Excel", "React", "Node.js",
  "TypeScript", "JavaScript", "Docker", "Linux", "Git", "REST APIs", "Microservices", "Spring Boot", "MongoDB", "PostgreSQL"];

/** JD skills (from a common list) that the resume does not list by exact name. */
export function missingSkills(resume, title, description) {
  const text = `${title}\n${description}`.toLowerCase();
  const have = new Set(allSkills(resume).map((s) => s.toLowerCase()));
  return COMMON_TECH.filter((t) => !have.has(t.toLowerCase()) && pattern(t.toLowerCase()).test(text));
}
