// Resume -> ATS-friendly single-column PDF (selectable text), using pdfmake.

const ACCENT = "#1f3a5f";

function section(title) {
  return [
    { text: title.toUpperCase(), style: "h", headlineLevel: 1 },
    { canvas: [{ type: "line", x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 0.6, lineColor: ACCENT }], margin: [0, 1, 0, 4] },
  ];
}

const bullets = (items) => (items || []).filter((b) => (b || "").trim()).length
  ? [{ ul: items.filter((b) => (b || "").trim()), style: "body", margin: [4, 1, 0, 3] }] : [];

const row = (left, right) => ({ columns: [{ text: left, style: "role", width: "*" }, { text: right || "", style: "date", width: "auto" }], margin: [0, 3, 0, 0] });
const rule = (margin) => ({ canvas: [{ type: "line", x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 0.8, lineColor: ACCENT }], margin });

export function docDefinition(r, scale = 1) {
  const c = r.contact || {};
  const content = [{ text: r.name || "", style: "name" }];
  if (r.headline) content.push({ text: r.headline, style: "headline" });
  content.push({ text: [c.email, c.phone, c.location, c.linkedin, c.github].filter(Boolean).join("  |  "), style: "contact", margin: [0, 2, 0, 3] });
  content.push(rule([0, 0, 0, 2]));

  if (r.summary) content.push(...section("Professional Summary"), { text: r.summary, style: "body" });
  if (r.skills?.length) {
    content.push(...section("Technical Skills"));
    content.push({ ul: r.skills.map((g) => ({ text: [{ text: `${g.category}: `, bold: true }, (g.items || []).join(", ")] })), style: "body", margin: [4, 0, 0, 2] });
  }
  if (r.experience?.length) {
    content.push(...section("Professional Experience"));
    for (const x of r.experience) {
      content.push({ stack: [row(x.title, [x.start, x.end].filter(Boolean).join(" \u2013 ")),
        ...(x.company || x.location ? [{ text: [x.company, x.location].filter(Boolean).join(" \u2014 "), style: "sub", italics: true }] : []),
        ...bullets(x.bullets)], unbreakable: (x.bullets || []).length <= 3 });
    }
  }
  if (r.projects?.length) {
    content.push(...section("Projects"));
    for (const p of r.projects) {
      content.push({ stack: [{ text: [{ text: p.name, bold: true }, p.tech ? { text: `  |  ${p.tech}`, color: "#555555" } : ""], style: "body", margin: [0, 3, 0, 0] },
        ...bullets(p.bullets)], unbreakable: true });
    }
  }
  if (r.certifications?.length) {
    content.push(...section("Certifications"), ...bullets(r.certifications.map((x) => [x.name, x.issuer, x.year].filter(Boolean).join(" \u2013 "))));
  }
  if (r.education?.length) {
    content.push(...section("Education"));
    for (const e of r.education) {
      content.push(row(e.degree, e.year));
      if (e.institution) content.push({ text: e.institution, style: "sub" });
      if (e.details) content.push({ text: e.details, style: "sub" });
    }
  }
  return {
    pageSize: "A4", pageMargins: [40, 34 * scale, 40, 34 * scale], content,
    // A section heading in the bottom ~12% of a page moves to the next page, so it stays with its first entry.
    pageBreakBefore: (node) => node.headlineLevel === 1 && node.startPosition?.verticalRatio > 0.88,
    info: { title: `${r.name} - Resume`, author: r.name },
    defaultStyle: { font: "Roboto", fontSize: 9.5 * scale, lineHeight: 1.18 },
    styles: scaled(scale, {
      name: { fontSize: 20, bold: true, color: ACCENT, alignment: "center" },
      headline: { fontSize: 10.5, color: "#555555", alignment: "center" },
      contact: { fontSize: 8.8, color: "#555555", alignment: "center" },
      h: { fontSize: 10.5, bold: true, color: ACCENT, margin: [0, 8, 0, 0] },
      body: { fontSize: 9.5 },
      role: { fontSize: 10, bold: true },
      date: { fontSize: 9.5, alignment: "right" },
      sub: { fontSize: 9, color: "#555555" },
    }),
  };
}

const scaled = (k, styles) => Object.fromEntries(Object.entries(styles).map(([n, st]) => [n, {
  ...st, fontSize: st.fontSize * k, ...(st.margin ? { margin: st.margin.map((m) => m * k) } : {}) }]));

// ---- one-page fitting ----------------------------------------------------------------
// Steps tried in order until the resume fits on one page. Content is cut from the end of each
// list, and tailoring puts the items most relevant to the job first, so the least relevant go first.
const CONTENT_STEPS = [
  {},
  { bullets: [5, 3], projects: 2, projBullets: 2, skillGroups: 8, skillItems: 10, certs: 3 },
  { bullets: [4, 3], projects: 2, projBullets: 2, skillGroups: 7, skillItems: 9, certs: 2, sentences: 3 },
  { bullets: [4, 2], projects: 2, projBullets: 2, skillGroups: 6, skillItems: 8, certs: 2, sentences: 3 },
  { bullets: [4, 2], projects: 1, projBullets: 2, skillGroups: 6, skillItems: 8, certs: 1, sentences: 3, eduDetails: false },
  { bullets: [3, 2], projects: 1, projBullets: 2, skillGroups: 5, skillItems: 7, certs: 1, sentences: 2, eduDetails: false },
  { bullets: [3, 1], projects: 1, projBullets: 1, skillGroups: 4, skillItems: 6, certs: 1, sentences: 2, eduDetails: false },
];
// For each content step, try a slightly smaller font before cutting more content.
const SCALES = [1, 0.95, 0.9];
const FIT_STEPS = CONTENT_STEPS.flatMap((c) => SCALES.map((scale) => ({ ...c, scale })));

/** A copy of the resume cut down by one FIT_STEPS entry. */
export function trimResume(r, st) {
  const out = structuredClone(r);
  const cut = (arr, n) => (n === undefined ? arr : (arr || []).slice(0, n));
  if (st.bullets) (out.experience || []).forEach((x, i) => { x.bullets = cut(x.bullets, i === 0 ? st.bullets[0] : st.bullets[1]); });
  out.projects = cut(out.projects, st.projects);
  if (st.projBullets) (out.projects || []).forEach((p) => { p.bullets = cut(p.bullets, st.projBullets); });
  out.skills = cut(out.skills, st.skillGroups).map((g) => ({ ...g, items: cut(g.items, st.skillItems) }));
  out.certifications = cut(out.certifications, st.certs);
  if (st.sentences && out.summary) out.summary = out.summary.split(/(?<=\.)\s+/).slice(0, st.sentences).join(" ");
  if (st.eduDetails === false) (out.education || []).forEach((e) => { e.details = ""; });
  return out;
}

async function pageCount(dd) {
  let pages = 0;
  const probe = { ...dd, footer: (_cur, total) => { pages = total; return ""; } };
  await window.pdfMake.createPdf(probe).getBuffer();
  return pages;
}

/** The first FIT_STEPS version of the resume that fits on one page (the last step if none does). */
export async function fitOnePage(resume) {
  for (const st of FIT_STEPS) {
    const r = trimResume(resume, st), dd = docDefinition(r, st.scale);
    if ((await pageCount(dd)) <= 1) return dd;
  }
  const last = FIT_STEPS[FIT_STEPS.length - 1];
  return docDefinition(trimResume(resume, last), last.scale);
}

/** PDF of a resume. Tailored resumes are always fitted to one page; pass {onePage: false} for the full master. */
export async function resumeBlob(resume, { onePage = true } = {}) {
  if (!window.pdfMake) throw new Error("PDF library did not load. Reload the page.");
  const dd = onePage ? await fitOnePage(resume) : docDefinition(resume);
  return window.pdfMake.createPdf(dd).getBlob();
}
