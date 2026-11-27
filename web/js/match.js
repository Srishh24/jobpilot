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

const TITLE_HINTS = ["cloud", "aws", "devops", "sre", "site reliability", "automation", "cloudops", "infrastructure",
  "platform", "data engineer", "ai engineer", "mlops", "genai", "it operations"];

const reCache = new Map();
export function pattern(term) {
  let re = reCache.get(term);
  if (!re) {
    re = new RegExp("(?<![a-z0-9])" + term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![a-z0-9])");
    reCache.set(term, re);
  }
  return re;
}

export function allSkills(resume) {
  return (resume?.skills || []).flatMap((g) => g.items || []).filter(Boolean);
}

/** Returns {score 0-100, matched skills}. 8 points per matched skill, +20 for a related title. */
export function keywordMatch(resume, settings, title, description) {
  const text = `${title}\n${description}`.toLowerCase();
  const matched = [];
  for (const skill of allSkills(resume)) {
    const s = skill.toLowerCase().trim();
    if (!s) continue;
    const terms = [s, ...(ALIASES[s] || [])];
    if (terms.some((t) => pattern(t).test(text))) matched.push(skill);
  }
  const t = (title || "").toLowerCase();
  const roles = (settings.targetRoles || []).map((r) => r.toLowerCase());
  const roleWords = roles.flatMap((r) => r.split(/\s+/)).filter((w) => w.length > 3 && !["engineer", "manager", "senior", "analyst"].includes(w));
  const related = TITLE_HINTS.some((h) => t.includes(h)) || roles.some((r) => t.includes(r)) || roleWords.some((w) => pattern(w).test(t));
  return { score: Math.min(100, matched.length * 8 + (related ? 20 : 0)), matched };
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
