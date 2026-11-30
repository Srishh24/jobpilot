// Read a resume file in the browser and return its text. Nothing is uploaded anywhere.
//   PDF  -> pdf.js (vendor/pdfjs, loaded only when needed)
//   DOCX -> unzip word/document.xml with the browser's DecompressionStream
//   TXT / MD -> as is

export const ACCEPT = ".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain";
const MAX_BYTES = 15 * 1024 * 1024;

export class ImportError extends Error {}

export async function fileToText(file) {
  if (!file) throw new ImportError("No file chosen.");
  if (file.size > MAX_BYTES) throw new ImportError("That file is over 15 MB. Export a smaller PDF, or paste the text instead.");
  const name = file.name.toLowerCase();
  let text;
  if (name.endsWith(".pdf") || file.type === "application/pdf") text = await pdfText(file);
  else if (name.endsWith(".docx")) text = await docxText(file);
  else if (name.endsWith(".doc")) throw new ImportError("Old .doc files can't be read. Open it in Word or Google Docs and save as PDF or .docx.");
  else if (name.endsWith(".txt") || name.endsWith(".md") || file.type.startsWith("text/")) text = await file.text();
  else throw new ImportError("Choose a PDF, Word (.docx) or text file.");
  text = text.replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (text.replace(/\s/g, "").length < 60) {
    throw new ImportError("Couldn't find text in this file. It may be a scanned image. Export it again as a text PDF, or copy-paste the text below.");
  }
  return text;
}

async function pdfText(file) {
  const pdfjs = await import("../vendor/pdfjs/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), useWasm: false, isEvalSupported: false });
  let doc;
  try {
    doc = await task.promise;
  } catch (e) {
    if (e?.name === "PasswordException") throw new ImportError("This PDF is password-protected. Remove the password and try again.");
    throw new ImportError("This PDF couldn't be opened. It may be damaged; try exporting it again.");
  }
  const pages = [];
  for (let i = 1; i <= Math.min(doc.numPages, 12); i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    let out = "", lastY = null;
    for (const it of content.items) {
      if (!("str" in it)) continue;
      const y = it.transform?.[5];
      if (lastY !== null && y !== undefined && Math.abs(y - lastY) > 2 && !out.endsWith("\n")) out += "\n";
      out += it.str;
      if (it.hasEOL) out += "\n";
      else if (it.str && !it.str.endsWith(" ")) out += " ";
      lastY = y ?? lastY;
    }
    pages.push(out);
  }
  await task.destroy?.();
  return pages.join("\n\n");
}

/** Minimal ZIP reader: find one entry and inflate it. */
async function unzipEntry(buf, wanted) {
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ImportError("This .docx file looks damaged. Save it again from Word, or export it as PDF.");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
    if (name === wanted) {
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const data = new Uint8Array(buf, start, size);
      if (method === 0) return dec.decode(data);
      if (method !== 8) throw new ImportError("This .docx uses an unusual format. Export it as PDF instead.");
      if (typeof DecompressionStream === "undefined") throw new ImportError("Your browser is too old to read .docx files. Upload a PDF instead.");
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return new Response(stream).text();
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new ImportError("This doesn't look like a Word document (word/document.xml missing).");
}

async function docxText(file) {
  const xml = await unzipEntry(await file.arrayBuffer(), "word/document.xml");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const lines = [];
  for (const para of doc.getElementsByTagNameNS(W, "p")) {
    let line = "";
    const walk = (node) => {
      for (const c of node.childNodes) {
        if (c.namespaceURI === W && c.localName === "t") line += c.textContent;
        else if (c.namespaceURI === W && c.localName === "tab") line += "\t";
        else if (c.namespaceURI === W && (c.localName === "br" || c.localName === "cr")) line += "\n";
        else if (c.namespaceURI === W && c.localName === "p") continue; // nested paragraphs are visited on their own
        else if (c.childNodes?.length) walk(c);
      }
    };
    walk(para);
    const isBullet = para.getElementsByTagNameNS(W, "numPr").length > 0;
    lines.push((isBullet && line.trim() ? "• " : "") + line);
  }
  return lines.join("\n");
}
