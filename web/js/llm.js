// One interface over the AI providers, called straight from the browser with the user's own key.
//   Gemini (free tier):  Interactions API, streamed, with live thought summaries.
//   Claude (paid):       Messages API, streamed.

export const PROVIDERS = {
  gemini: {
    name: "Google Gemini", free: true, fast: "gemini-3.5-flash-lite", smart: "gemini-4-hydrogen",
    keyUrl: "https://aistudio.google.com/apikey",
    note: "Free tier: no card needed. Google may use free-tier prompts to improve its products.",
  },
  claude: {
    name: "Anthropic Claude", free: false, fast: "claude-haiku-5-5", smart: "claude-sonnet-5-5",
    keyUrl: "https://platform.claude.com/settings/keys",
    note: "Paid: about ₹0.1 to score a job and ₹4 to tailor a resume. Prompts are not used for training.",
  },
};

export class AIError extends Error {
  constructor(message, kind = "other") { super(message); this.kind = kind; } // kind: key | quota | rate | network | other
}

/** Which provider is active: the chosen one if it has a key, else whichever has a key. */
export function aiStatus(s) {
  const has = { gemini: !!s.geminiKey, claude: !!s.anthropicKey };
  let id = s.provider && s.provider !== "none" && has[s.provider] ? s.provider : null;
  if (!id && s.provider !== "none") id = has.gemini ? "gemini" : has.claude ? "claude" : null;
  if (!id) return { on: false, id: "none", name: "AI off", free: true };
  const p = PROVIDERS[id];
  return { on: true, id, name: p.name, free: p.free, fast: s[`${id}Fast`] || p.fast, smart: s[`${id}Smart`] || p.smart };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "Model overloaded / high demand" errors: worth a few slow retries, then the user can switch to the ChatGPT option.
const isBusy = (status, msg) => [500, 502, 503, 504, 529].includes(status) || /overload|unavailable|high demand|capacity|try again later/i.test(msg || "");
const BUSY_MSG = (who) => `${who} is overloaded right now (high demand). Try again in a few minutes, or use the ChatGPT option.`;

// ---- limit concurrent calls (the Gemini free tier allows only a few requests a minute) ----
let active = 0;
const waiting = [];
async function slot(max) {
  if (active >= max) await new Promise((r) => waiting.push(r));
  active++;
  return () => { active--; waiting.shift()?.(); };
}

/** Read a text/event-stream body and call onEvent(eventName, dataObject) for each event. */
async function readSSE(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const flush = (chunk) => {
    let ev = "message"; const data = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith("event:")) ev = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
    if (!data.length) return;
    const raw = data.join("\n");
    if (raw === "[DONE]") return;
    try { onEvent(ev, JSON.parse(raw)); } catch (e) { if (e instanceof AIError) throw e; }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
      flush(chunk);
    }
  }
  if (buf.trim()) flush(buf);
}

/** Inline $ref/$defs and drop keywords Gemini's schema subset doesn't need. */
export function geminiSchema(schema) {
  const defs = schema.$defs || {};
  const walk = (n) => {
    if (Array.isArray(n)) return n.map(walk);
    if (!n || typeof n !== "object") return n;
    if (n.$ref) return walk(defs[n.$ref.split("/").pop()] || {});
    const out = {};
    for (const [k, v] of Object.entries(n)) {
      if (["$defs", "title", "additionalProperties", "default"].includes(k)) continue;
      // Inside "properties" the keys are field names (e.g. a field called "title"), so keep them all.
      out[k] = k === "properties" && v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).map(([name, sub]) => [name, walk(sub)])) : walk(v);
    }
    return out;
  };
  return walk(schema);
}

function retryDelay(err) {
  const d = (err?.details || []).find((x) => String(x["@type"] || "").includes("RetryInfo"))?.retryDelay;
  const s = parseFloat(String(d || "").replace("s", ""));
  return Number.isFinite(s) ? s : 20;
}

async function gemini(s, st, opt) {
  const model = opt.tier === "fast" ? st.fast : st.smart;
  const body = {
    model, input: opt.input, store: false, stream: true,
    ...(opt.system ? { system_instruction: opt.system } : {}),
    generation_config: {
      thinking_level: opt.tier === "fast" ? "low" : "medium",
      thinking_summaries: opt.onThought ? "auto" : "none",
      ...(opt.maxTokens ? { max_output_tokens: opt.maxTokens } : {}),
    },
    ...(opt.schema ? { response_format: { type: "text", mime_type: "application/json", schema: geminiSchema(opt.schema) } } : {}),
  };
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse", {
        method: "POST", signal: opt.signal, body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-goog-api-key": s.geminiKey },
      });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      throw new AIError("Couldn't reach Google Gemini. Check your internet connection.", "network");
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))).error || {};
      const msg = err.message || res.statusText;
      if (res.status === 400 && /api key/i.test(msg)) throw new AIError("Your Gemini API key was rejected. Check it in Settings.", "key");
      if (res.status === 401 || res.status === 403) throw new AIError("Your Gemini API key isn't allowed to use this model. Check it in Settings.", "key");
      if (res.status === 429) {
        if (/per ?day|PerDay|daily/i.test(msg)) {
          throw new AIError("You've used today's free Gemini allowance. It resets at about 1:30 PM IST, or add a Claude key in Settings.", "quota");
        }
        if (attempt < 3) {
          const wait = Math.min(retryDelay(err), 65);
          opt.onStatus?.(`Free tier is busy, retrying in ${Math.round(wait)} s…`);
          await sleep(wait * 1000);
          continue;
        }
        throw new AIError("Gemini's free tier is rate-limited right now. Try again in a minute.", "rate");
      }
      if (isBusy(res.status, msg)) {
        if (attempt < 3) {
          const wait = [5, 10, 20][attempt];
          opt.onStatus?.(`Gemini is busy, retrying in ${wait} s…`);
          await sleep(wait * 1000);
          continue;
        }
        throw new AIError(BUSY_MSG("Gemini"), "busy");
      }
      throw new AIError(`Gemini error ${res.status}: ${msg}`);
    }
    let text = "";
    if ((res.headers.get("content-type") || "").includes("json")) {
      const d = await res.json();
      const out = (d.steps || []).filter((x) => x.type === "model_output").flatMap((x) => x.content || []);
      text = out.filter((c) => c.type === "text").map((c) => c.text).join("");
    } else {
      await readSSE(res, (_ev, d) => {
        const t = d.event_type;
        if (t === "step.delta" && d.delta) {
          if (d.delta.type === "text") { text += d.delta.text || ""; opt.onText?.(d.delta.text || "", text); }
          else if (d.delta.type === "thought_summary") opt.onThought?.(d.delta.content?.text || "");
        } else if (t === "interaction.completed" && d.interaction?.status === "failed") {
          const m = d.interaction?.error?.message || "unknown error";
          throw new AIError(isBusy(0, m) ? BUSY_MSG("Gemini") : `Gemini couldn't finish: ${m}`, isBusy(0, m) ? "busy" : "other");
        } else if (t === "error") {
          const m = d.error?.message || "unknown";
          throw new AIError(isBusy(0, m) ? BUSY_MSG("Gemini") : `Gemini error: ${m}`, isBusy(0, m) ? "busy" : "other");
        }
      });
    }
    return text;
  }
}

async function claude(s, st, opt) {
  const model = opt.tier === "fast" ? st.fast : st.smart;
  const body = {
    model, max_tokens: opt.maxTokens || 8000, stream: true, messages: [{ role: "user", content: opt.input }],
    ...(opt.system ? { system: opt.system } : {}),
    output_config: { effort: opt.tier === "fast" ? "low" : "medium",
      ...(opt.schema ? { format: { type: "json_schema", schema: opt.schema } } : {}) },
  };
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", signal: opt.signal, body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-api-key": s.anthropicKey, "anthropic-version": "2026-10-21",
          "anthropic-dangerous-direct-browser-access": "true" },
      });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      throw new AIError("Couldn't reach Claude. Check your internet connection.", "network");
    }
    if (!res.ok) {
      const msg = (await res.json().catch(() => ({})))?.error?.message || res.statusText;
      if (res.status === 401 || res.status === 403) throw new AIError("Your Claude API key was rejected. Check it in Settings.", "key");
      if (res.status === 400 && /credit|balance/i.test(msg)) throw new AIError("Your Claude account is out of credit. Add credit at platform.claude.com.", "quota");
      if ([429, 500, 502, 503, 529].includes(res.status) && attempt < 3) {
        const wait = Number(res.headers.get("retry-after")) || 3 * 2 ** attempt;
        opt.onStatus?.(`Claude is busy, retrying in ${wait} s…`);
        await sleep(wait * 1000);
        continue;
      }
      if (isBusy(res.status, msg)) throw new AIError(BUSY_MSG("Claude"), "busy");
      throw new AIError(`Claude error ${res.status}: ${msg}`);
    }
    let text = "";
    await readSSE(res, (ev, d) => {
      if (d.type === "content_block_delta" && d.delta?.type === "text_delta") { text += d.delta.text; opt.onText?.(d.delta.text, text); }
      else if (d.type === "content_block_delta" && d.delta?.type === "thinking_delta") opt.onThought?.(d.delta.thinking || "");
      else if (d.type === "error") {
        const m = d.error?.message || "unknown";
        throw new AIError(isBusy(0, m) ? BUSY_MSG("Claude") : `Claude error: ${m}`, isBusy(0, m) ? "busy" : "other");
      }
    });
    return text;
  }
}

/**
 * generate(settings, {tier: "fast"|"smart", system, input, schema?, onText?, onThought?, onStatus?, signal?, maxTokens?})
 * Returns the text, or the parsed object when a schema is given.
 */
export async function generate(settings, opt) {
  const st = aiStatus(settings);
  if (!st.on) throw new AIError("No AI connected. Add a free Gemini key in Settings.", "key");
  const release = await slot(st.id === "gemini" ? 2 : 4);
  try {
    const call = (o) => (st.id === "gemini" ? gemini(settings, st, o) : claude(settings, st, o));
    let text;
    try { text = await call(opt); }
    catch (e) {
      // The bigger model is overloaded more often; the faster one usually still answers.
      if (e.kind !== "busy" || opt.tier !== "smart" || st.fast === st.smart) throw e;
      opt.onStatus?.(`${st.name}'s main model is busy, trying the faster model…`);
      text = await call({ ...opt, tier: "fast" });
    }
    if (!opt.schema) return text;
    const a = text.indexOf("{"), b = text.lastIndexOf("}");
    try { return JSON.parse(a >= 0 ? text.slice(a, b + 1) : text); }
    catch { throw new AIError("The AI's answer was cut off or malformed. Please try again."); }
  } finally { release(); }
}
