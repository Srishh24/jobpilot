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

export function docDefinition(r) {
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
    pageSize: "A4", pageMargins: [40, 34, 40, 34], content,
    // A section heading in the bottom ~12% of a page moves to the next page, so it stays with its first entry.
    pageBreakBefore: (node) => node.headlineLevel === 1 && node.startPosition?.verticalRatio > 0.88,
    info: { title: `${r.name} - Resume`, author: r.name },
    defaultStyle: { font: "Roboto", fontSize: 9.5, lineHeight: 1.18 },
    styles: {
      name: { fontSize: 20, bold: true, color: ACCENT, alignment: "center" },
      headline: { fontSize: 10.5, color: "#555555", alignment: "center" },
      contact: { fontSize: 8.8, color: "#555555", alignment: "center" },
      h: { fontSize: 10.5, bold: true, color: ACCENT, margin: [0, 8, 0, 0] },
      body: { fontSize: 9.5 },
      role: { fontSize: 10, bold: true },
      date: { fontSize: 9.5, alignment: "right" },
      sub: { fontSize: 9, color: "#555555" },
    },
  };
}

export async function resumeBlob(resume) {
  if (!window.pdfMake) throw new Error("PDF library did not load. Reload the page.");
  return window.pdfMake.createPdf(docDefinition(resume)).getBlob();
}
