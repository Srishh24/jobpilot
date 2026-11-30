// No-AI resume importer: turns plain resume text (from a PDF/Word file or paste) into the Resume
// structure by recognising the usual section headings, contact details and date ranges.
// It is less accurate than the AI importer, so the user is asked to check each section.

const HEADINGS = [
  ["summary", /^(professional\s+|career\s+|executive\s+)?(summary|profile|objective|about(\s+me)?|overview)$/i],
  ["skills", /^((technical|key|core|professional)\s+)?(skills|competencies|skill\s*set|technologies|tech(nical)?\s+stack|tools(\s*&\s*technologies)?|expertise)(\s*&\s*(tools|technologies|expertise))?$/i],
  ["experience", /^((professional|work|relevant|industry)\s+)?(experience|employment(\s+history)?|work\s+history|career\s+history|internships?)$/i],
  ["projects", /^((key|personal|academic|selected|notable)\s+)?projects$/i],
  ["certifications", /^(certifications?|certificates|licen[cs]es?(\s*&\s*certifications)?|courses(\s*&\s*certifications)?|certifications?\s*&\s*(courses|training)|training)$/i],
  ["education", /^(education(al\s+(background|qualifications?))?|academics?|academic\s+(background|qualifications?)|qualifications)$/i],
  ["other", /^(achievements|accomplishments|awards(\s*&\s*\w+)?|honou?rs|languages|interests|hobbies|publications|volunteer(ing)?|extra.?curricular.*|activities|declaration|personal\s+details|references)$/i],
];

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
const DATE = `(?:\\[[^\\]]{2,20}\\]|${MONTH}\\s*'?\\d{2,4}|\\d{1,2}[/.-]\\d{4}|\\d{4})`;
const END = `(?:${DATE}|present|current|now|till\\s+date|to\\s+date|ongoing)`;
const RANGE = new RegExp(`\\(?\\s*(${DATE})\\s*(?:-|–|—|to|until)\\s*(${END})\\s*\\)?`, "i");
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE = /(?:\+?\d[\d\s().-]{8,}\d)/;
const LINKEDIN = /(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/[^\s|,)\]]+/i;
const GITHUB = /(?:https?:\/\/)?(?:www\.)?github\.com\/[^\s|,)\]/]+/i;
const BULLET = /^\s*(?:[•●▪◦‣∙·*–-]|\d+[.)])(?:\s+|$)/;

const tidyUrl = (u) => u.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/[?#].*$/, "").replace(/\/$/, "");
const clean = (s) => s.replace(/\s+/g, " ").trim();

function headingOf(line) {
  const t = clean(line).replace(/[:\-–—|]+$/, "").trim();
  if (!t || t.length > 45) return null;
  for (const [key, re] of HEADINGS) if (re.test(t)) return key;
  return null;
}

/** Join wrapped lines into bullets: a new bullet starts at a bullet marker, or at a capitalised line after a full stop. */
function toBullets(lines) {
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const marked = BULLET.test(line);
    const text = line.replace(BULLET, "").trim();
    if (!text) { out.push(""); continue; } // a lone bullet marker: the text follows on the next line
    const prev = out[out.length - 1];
    // Unmarked lines start a new bullet after a full stop, or when they open with an action verb ("Managed…", "Built…").
    const verb = /^(?:[A-Z][a-z]+ed|Built|Led|Ran|Wrote|Drove|Made|Set up|Grew|Cut|Won|Taught|Brought|Kept|Built|Spearheaded|Own(?:ed)?)\b/.test(text);
    const startsNew = marked || !prev || (/[.!?]$/.test(prev) && /^[A-Z[(“"0-9]/.test(text)) || (verb && !/[,(&/-]$|\b(and|or|with|to|of|the|for|in)$/i.test(prev));
    if (prev === "") out[out.length - 1] = text;
    else if (startsNew) out.push(text);
    else out[out.length - 1] = `${prev} ${text}`;
  }
  return out.map(clean).filter((b) => b.length > 1);
}

function parseHeader(lines, all) {
  const r = { name: "", headline: "", contact: { email: "", phone: "", location: "", linkedin: "", github: "" } };
  const text = lines.join(" | ");
  const find = (re, src) => (src.match(re) || [""])[0];
  r.contact.email = find(EMAIL, text) || find(EMAIL, all);
  r.contact.linkedin = tidyUrl(find(LINKEDIN, text) || find(LINKEDIN, all));
  r.contact.github = tidyUrl(find(GITHUB, text) || find(GITHUB, all));
  const phone = find(/\[?\+?\d[\d\s().-]{8,}\d\]?/, text.replace(EMAIL, "").replace(LINKEDIN, "").replace(GITHUB, ""));
  r.contact.phone = phone.replace(/^\[|\]$/g, "").replace(/\s+/g, " ").trim();
  const isContact = (s) => EMAIL.test(s) || LINKEDIN.test(s) || GITHUB.test(s) || PHONE.test(s) || /https?:\/\//.test(s);
  const plain = lines.map(clean).filter(Boolean);
  r.name = plain.find((l) => !isContact(l) && l.length <= 50 && !/\d{3}/.test(l)) || "";
  const after = plain.slice(plain.indexOf(r.name) + 1);
  r.headline = after.find((l) => !isContact(l) && l.length <= 120) || "";
  // Location: a contact-line segment that is just words and commas (e.g. "Noida, Uttar Pradesh, India").
  for (const seg of text.split(/\s*[|•·]\s*/)) {
    const s = seg.trim();
    if (s && s !== r.name && s !== r.headline && !isContact(s) && /^[A-Za-z][A-Za-z .()-]*(,\s*[A-Za-z .()-]+)+$/.test(s) && s.length < 60) { r.contact.location = s; break; }
  }
  return r;
}

function parseSkills(lines) {
  const groups = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.replace(BULLET, "").trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z][^:,]{1,40}):\s*(.*)$/);
    if (m) { cur = { category: clean(m[1]), text: m[2] }; groups.push(cur); }
    else if (cur) cur.text += (/[,;|]$/.test(cur.text.trim()) ? " " : " ") + line;
    else { cur = { category: "Skills", text: line }; groups.push(cur); }
  }
  return groups.map((g) => ({ category: g.category, items: [...new Set(g.text.split(/\s*[,;|•·]\s*|\s{2,}/).map(clean).filter((s) => s && s.length < 50))] }))
    .filter((g) => g.items.length);
}

const TITLE_WORDS = /\b(engineer|developer|analyst|manager|consultant|intern|trainee|lead|architect|specialist|associate|administrator|admin|designer|scientist|officer|executive|director|head|programmer|tester|sre|devops|support|technician|coordinator|owner|founder)\b/i;

function splitRole(header) {
  const h = clean(header.replace(/[|,\-–—\s]+$/, ""));
  let m, a = h, b = "";
  if ((m = h.match(/^(.+?)\s+at\s+(.+)$/i))) return { title: m[1], company: m[2] };
  if ((m = h.match(/^(.+?)\s*[|–—]\s*(.+)$/)) || (m = h.match(/^(.+?),\s*(.+)$/)) || (m = h.match(/^(.+?)\s+-\s+(.+)$/))) [a, b] = [m[1], m[2]];
  // Usually "Title, Company", but some resumes write "Company, Title".
  if (b && !TITLE_WORDS.test(a) && TITLE_WORDS.test(b)) [a, b] = [b, a];
  return { title: clean(a), company: clean(b) };
}

function parseExperience(lines) {
  const jobs = [];
  let cur = null, body = [];
  const flush = () => { if (cur) { cur.bullets = toBullets(body); jobs.push(cur); } body = []; };
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const m = line.match(RANGE);
    if (m && !BULLET.test(line) && line.length < 140) {
      const head = clean(line.replace(m[0], " ").replace(/^[|,\-–—\s]+|[|,\-–—\s]+$/g, ""));
      // "Title | Company" on its own line, with the dates on the next line
      const above = !head && body.length && !BULLET.test(body.at(-1)) && body.at(-1).length < 90 ? body.pop() : "";
      flush();
      const role = splitRole(head || clean(above));
      cur = { company: role.company, title: role.title, location: "", start: clean(m[1]), end: clean(m[2]), bullets: [] };
      cur._fresh = 2; // the next one or two short lines may be the company or location
      return;
    }
    if (cur && cur._fresh > 0 && !/[.!?]$/.test(line) && !BULLET.test(line)) {
      cur._fresh--;
      const words = line.split(/\s+/), verb = /^[A-Za-z]+(ed|ing)$/i.test(words[0]);
      if (!cur.company && words.length <= 6 && !verb) { cur.company = clean(line); return; }
      const place = line.replace(/^[|,\-–—\s]+/, "");
      if (!cur.location && words.length <= 4 && /^[A-Za-z][A-Za-z .()-]*(,\s*[A-Za-z .()-]+)*$/.test(place)) { cur.location = clean(place); return; }
    }
    if (cur) cur._fresh = 0;
    body.push(line);
  });
  flush();
  if (!jobs.length && lines.some((l) => l.trim())) {
    jobs.push({ company: "[Company Name]", title: "[Job Title]", location: "", start: "[Start]", end: "[End]", bullets: toBullets(lines) });
  }
  return jobs.map(({ _fresh, ...j }) => j);
}

function parseProjects(lines) {
  const out = [];
  let cur = null, body = [];
  const flush = () => { if (cur) { cur.bullets = toBullets(body); out.push(cur); } body = []; };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const pipe = line.match(/^([^|]{2,80})\s+\|\s+(.+)$/);
    const isTitle = !BULLET.test(line) && (pipe || (line.length < 70 && !/[.!?]$/.test(line) && (!cur || body.length)));
    if (isTitle) {
      flush();
      cur = pipe ? { name: clean(pipe[1]), tech: clean(pipe[2]), bullets: [] } : { name: clean(line.replace(/[:\-–—]+$/, "")), tech: "", bullets: [] };
      const paren = !pipe && cur.name.match(/^(.+?)\s*\((.+)\)$/);
      if (paren) { cur.name = paren[1]; cur.tech = paren[2]; }
    } else {
      if (!cur) cur = { name: "[Project Name]", tech: "", bullets: [] };
      body.push(line);
    }
  }
  flush();
  return out;
}

const LEVEL = /associate|professional|practitioner|specialty|specialist|expert|fundamentals|foundation(al)?|level|administrator|developer|architect/i;

function parseCerts(lines) {
  return toBullets(lines.map((l) => (BULLET.test(l) ? l : `• ${l}`))).filter(Boolean).map((t) => {
    const year = (t.match(/\[?\b(19|20)\d{2}\b\]?/) || [""])[0];
    let rest = clean(t.replace(year, "").replace(/\(\s*\)/g, "").replace(/[\s,|\-–—]+$/, ""));
    let issuer = "";
    const parts = rest.split(/\s+[-–—|]\s+/);
    // The last part is the issuer only if it isn't part of the certificate's name (e.g. "– Associate").
    if (parts.length > 1 && parts.at(-1).length < 40 && !LEVEL.test(parts.at(-1))) { issuer = parts.pop(); rest = parts.join(" – "); }
    return { name: clean(rest), issuer: clean(issuer), year };
  }).filter((c) => c.name);
}

function parseEducation(lines) {
  const out = [];
  for (const raw of lines) {
    const line = clean(raw.replace(BULLET, ""));
    if (!line) continue;
    const year = (line.match(/\[?\b(19|20)\d{2}\b\]?(?:\s*[-–]\s*\[?\b(19|20)\d{2}\b\]?)?(?!.*\b(19|20)\d{2}\b)/) || [""])[0];
    const rest = clean(line.replace(year, "").replace(/[|,\-–—\s]+$/, ""));
    const isNew = !out.length || /\b(b\.?\s?tech|b\.?e\.?|m\.?\s?tech|b\.?sc|m\.?sc|bca|mca|mba|bachelor|master|diploma|ph\.?d|degree|class\s*(x|xii|10|12)|hsc|ssc|cbse|icse)\b/i.test(rest) || (year && out.at(-1)?.year);
    if (isNew && rest) {
      const parts = rest.split(/\s*,\s*|\s+[|–—]\s+|\s+-\s+/).filter(Boolean);
      const at = parts.findIndex((x, k) => k > 0 && /universit|college|institute|school|iit|nit\b|iiit|academy|vidyalaya|polytechnic/i.test(x));
      const instIdx = at > 0 ? at : parts.length > 1 ? parts.length - 1 : -1;
      const degree = instIdx > 0 ? parts.slice(0, instIdx).join(" in ").replace(/ in in /, " in ") : rest;
      const institution = instIdx > 0 ? parts.slice(instIdx).join(", ") : "";
      out.push({ degree, institution, year: year.replace(/\s+/g, ""), details: "" });
    } else if (out.length) {
      const e = out.at(-1);
      if (!e.year && year) e.year = year;
      e.details = clean(`${e.details} ${rest}`);
    }
  }
  return out;
}

/** Parse resume text into the Resume shape. Returns {resume, notes[]} (notes: what may need checking). */
export function parseResumeText(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  const sections = { header: [] };
  let cur = "header";
  const seen = [];
  for (const line of lines) {
    const h = headingOf(line);
    if (h) { cur = h; seen.push(h); sections[cur] = sections[cur] || []; continue; }
    // "Skills: AWS, Docker, …" written on one line
    const inline = line.match(/^\s*([A-Za-z][A-Za-z &]{2,30}):\s*(\S.*)$/);
    const ih = inline && headingOf(inline[1]);
    if (ih && ih !== cur && ["skills", "certifications", "other"].includes(ih)) {
      cur = ih; seen.push(ih); (sections[cur] = sections[cur] || []).push(inline[2]); continue;
    }
    (sections[cur] = sections[cur] || []).push(line);
  }
  const head = parseHeader(sections.header.slice(0, 8), text);
  // Lines after the name/headline/contact in the header block are usually an untitled summary.
  const leftover = sections.header.map(clean).filter((l) => l && l !== head.name && l !== head.headline && !EMAIL.test(l) && !PHONE.test(l) && !LINKEDIN.test(l)
    && l !== head.contact.location && !l.includes(" | "));
  const summary = clean((sections.summary || (leftover.join(" ").length > 80 ? leftover : [])).join(" "));
  const resume = {
    name: head.name, headline: head.headline, contact: head.contact, summary,
    skills: parseSkills(sections.skills || []),
    experience: parseExperience(sections.experience || []),
    projects: parseProjects(sections.projects || []),
    certifications: parseCerts(sections.certifications || []),
    education: parseEducation(sections.education || []),
  };
  const notes = [];
  if (!resume.name) notes.push("name");
  for (const k of ["skills", "experience", "education"]) if (!resume[k].length) notes.push(k);
  if (sections.other?.some((l) => l.trim())) notes.push("other sections (awards, languages…) were not imported");
  return { resume, notes, headingsFound: seen.length };
}
