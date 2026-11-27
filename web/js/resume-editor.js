// Form-based editor for a resume object. render() returns HTML; read() rebuilds the object from the form.

import { html } from "./util.js";

const blank = {
  experience: () => ({ company: "", title: "", location: "", start: "", end: "", bullets: [] }),
  projects: () => ({ name: "", tech: "", bullets: [] }),
  certifications: () => ({ name: "", issuer: "", year: "" }),
  education: () => ({ degree: "", institution: "", year: "", details: "" }),
  skills: () => ({ category: "", items: [] }),
};

export function emptyResume() {
  return { name: "", headline: "", contact: { email: "", phone: "", location: "", linkedin: "", github: "" }, summary: "",
    skills: [blank.skills()], experience: [blank.experience()], projects: [], certifications: [], education: [blank.education()] };
}

const inp = (name, value, label, ph = "", type = "text") =>
  html`<div><label>${label}</label><input type="${type}" data-f="${name}" value="${value || ""}" placeholder="${ph}"></div>`;
const area = (name, value, label, rows = 4, ph = "") =>
  html`<div><label>${label}</label><textarea class="prose" rows="${rows}" data-f="${name}" placeholder="${ph}">${value || ""}</textarea></div>`;

function list(kind, items, title, body, addLabel) {
  return html`<div class="card"><div class="row spread"><h2 class="m0">${title}</h2>
    <button type="button" data-add="${kind}">+ ${addLabel}</button></div>
    ${items.map((it, i) => html`<div class="item" data-list="${kind}" data-i="${i}">
      <div class="row spread"><span class="muted small">#${i + 1}</span>
        <span><button type="button" class="link" data-move="${kind}:${i}:-1" title="Move up">↑</button>
        <button type="button" class="link" data-move="${kind}:${i}:1" title="Move down">↓</button>
        <button type="button" class="link danger" data-del="${kind}:${i}">Remove</button></span></div>
      ${body(it)}</div>`)}
    ${items.length ? "" : html`<p class="muted small">None yet.</p>`}</div>`;
}

export function render(r) {
  const c = r.contact || {};
  return html`
  <div class="card">
    <h2 class="m0">Basics</h2>
    <div class="grid2">
      ${inp("name", r.name, "Full name *", "Asha Verma")}
      ${inp("headline", r.headline, "Headline", "CloudOps Engineer | AWS | Automation")}
      ${inp("contact.email", c.email, "Email", "you@gmail.com")}
      ${inp("contact.phone", c.phone, "Phone", "+91-98xxxxxxxx")}
      ${inp("contact.location", c.location, "Location", "Noida, Uttar Pradesh")}
      ${inp("contact.linkedin", c.linkedin, "LinkedIn", "linkedin.com/in/…")}
      ${inp("contact.github", c.github, "GitHub / portfolio", "github.com/…")}
    </div>
    ${area("summary", r.summary, "Professional summary", 4)}
  </div>
  ${list("skills", r.skills || [], "Skills", (g) => html`<div class="grid2 g13">
      ${inp("category", g.category, "Category", "Cloud (AWS)")}
      ${inp("items", (g.items || []).join(", "), "Skills (comma-separated)", "EC2, S3, Lambda")}</div>`, "Skill group")}
  ${list("experience", r.experience || [], "Experience (most recent first)", (x) => html`<div class="grid2">
      ${inp("title", x.title, "Job title")}${inp("company", x.company, "Company")}
      ${inp("location", x.location, "Location")}<div class="grid2">${inp("start", x.start, "Start", "Jan 2023")}${inp("end", x.end, "End", "Present")}</div></div>
      ${area("bullets", (x.bullets || []).join("\n"), "What you did (one bullet per line)", 5)}`, "Job")}
  ${list("projects", r.projects || [], "Projects", (p) => html`<div class="grid2">${inp("name", p.name, "Project name")}${inp("tech", p.tech, "Tech used")}</div>
      ${area("bullets", (p.bullets || []).join("\n"), "Description (one bullet per line)", 2)}`, "Project")}
  ${list("certifications", r.certifications || [], "Certifications", (x) => html`<div class="grid3">
      ${inp("name", x.name, "Certification")}${inp("issuer", x.issuer, "Issuer")}${inp("year", x.year, "Year")}</div>`, "Certification")}
  ${list("education", r.education || [], "Education", (e) => html`<div class="grid3">
      ${inp("degree", e.degree, "Degree")}${inp("institution", e.institution, "College / university")}${inp("year", e.year, "Year")}</div>
      ${inp("details", e.details, "Details (optional)", "CGPA 8.2, …")}`, "Education")}`;
}

const lines = (s) => String(s || "").split("\n").map((x) => x.replace(/^\s*[•\-*]\s*/, "").trim()).filter(Boolean);

/** Everything in the form, including empty rows (used while editing). */
export function readRaw(root) {
  const val = (el, f) => el.querySelector(`[data-f="${f}"]`)?.value.trim() ?? "";
  const top = root.querySelector("[data-editor]") || root;
  const r = { name: val(top, "name"), headline: val(top, "headline"), summary: val(top, "summary"),
    contact: { email: val(top, "contact.email"), phone: val(top, "contact.phone"), location: val(top, "contact.location"),
      linkedin: val(top, "contact.linkedin"), github: val(top, "contact.github") },
    skills: [], experience: [], projects: [], certifications: [], education: [] };
  for (const el of top.querySelectorAll("[data-list]")) {
    const k = el.dataset.list;
    if (k === "skills") r.skills.push({ category: val(el, "category"), items: val(el, "items").split(",").map((s) => s.trim()).filter(Boolean) });
    if (k === "experience") r.experience.push({ company: val(el, "company"), title: val(el, "title"), location: val(el, "location"), start: val(el, "start"), end: val(el, "end"), bullets: lines(val(el, "bullets")) });
    if (k === "projects") r.projects.push({ name: val(el, "name"), tech: val(el, "tech"), bullets: lines(val(el, "bullets")) });
    if (k === "certifications") r.certifications.push({ name: val(el, "name"), issuer: val(el, "issuer"), year: val(el, "year") });
    if (k === "education") r.education.push({ degree: val(el, "degree"), institution: val(el, "institution"), year: val(el, "year"), details: val(el, "details") });
  }
  return r;
}

/** The resume from the form, with empty rows dropped. */
export function read(root) {
  const r = readRaw(root);
  r.skills = r.skills.filter((g) => g.items.length).map((g) => ({ ...g, category: g.category || "Skills" }));
  r.experience = r.experience.filter((x) => x.company || x.title || x.bullets.length);
  r.projects = r.projects.filter((p) => p.name || p.bullets.length);
  r.certifications = r.certifications.filter((x) => x.name);
  r.education = r.education.filter((e) => e.degree || e.institution);
  return r;
}

/** Wire add/remove/move buttons. container holds [data-editor]; onChange(resume) re-renders. */
export function mount(container, onChange) {
  container.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-add],[data-del],[data-move]");
    if (!b || !container.contains(b)) return;
    ev.preventDefault();
    const r = readRaw(container);
    if (b.dataset.add) r[b.dataset.add].push(blank[b.dataset.add]());
    if (b.dataset.del) { const [k, i] = b.dataset.del.split(":"); r[k].splice(Number(i), 1); }
    if (b.dataset.move) {
      const [k, i, d] = b.dataset.move.split(":"); const a = Number(i), z = a + Number(d);
      if (z >= 0 && z < r[k].length) [r[k][a], r[k][z]] = [r[k][z], r[k][a]];
    }
    onChange(r);
  });
}
