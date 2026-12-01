// JobPilot web app: shell, navigation and routing. All state lives in localStorage (store.js).

import { onChange } from "./actions.js";
import { aiStatus } from "./llm.js";
import { store } from "./store.js";
import { busyTasks } from "./ui.js";
import { html } from "./util.js";
import "./ext.js";
import { extensionView, pipeline, workspace } from "./views-apps.js";
import { addView, discover, home } from "./views-jobs.js";
import { helpView, resumeView, settingsView } from "./views-profile.js";

const root = document.getElementById("app");

const routes = [
  [/^#?\/?$/, home], [/^#\/discover$/, discover], [/^#\/add$/, addView], [/^#\/apps$/, pipeline],
  [/^#\/app\/([\w-]+)$/, workspace], [/^#\/resume$/, resumeView], [/^#\/settings$/, settingsView], [/^#\/help$/, helpView], [/^#\/extension$/, extensionView],
];

// Links from the previous version keep working.
const REDIRECTS = [
  [/^#\/jobs$/, () => "#/discover"], [/^#\/job\/([\w-]+)$/, (id) => `#/discover?job=${id}&show=all`],
  [/^#\/(queue|tracker)$/, () => "#/apps"], [/^#\/(?:review|tracked)\/([\w-]+)$/, (id) => `#/app/${id}`],
];

function updateNav() {
  const apps = Object.values(store.apps);
  const drafts = apps.filter((a) => a.status === "draft").length;
  document.getElementById("n-apps").textContent = drafts ? `${drafts}` : apps.length || "";
  document.getElementById("n-apps").classList.toggle("hot", drafts > 0);
  const page = (location.hash.split("?")[0].match(/^#\/(\w+)/) || [])[1] || "";
  const group = { add: "discover", app: "apps" }[page] || page || "home";
  document.querySelectorAll("#side nav a").forEach((a) => a.classList.toggle("on", a.dataset.nav === group));
  const st = aiStatus(store.settings), pill = document.getElementById("ai-state");
  pill.className = `ai-state ${st.on ? "on" : ""}`;
  pill.innerHTML = st.on ? html`<span class="dot"></span><span><b>AI on</b><br><small>${st.name}${st.free ? " · free" : ""}</small></span>`.s
    : html`<span class="dot"></span><span><b>AI off</b><br><small>Connect free AI →</small></span>`.s;
  const name = store.profile?.name;
  document.getElementById("who").textContent = name && !name.startsWith("[") ? name : "";
}

let seq = 0, cleanup = null;
async function route() {
  const my = ++seq;
  const [path, query] = (location.hash || "#/").split("?");
  for (const [re, to] of REDIRECTS) {
    const m = path.match(re);
    if (m) { location.replace(to(...m.slice(1)) + (query && !to(...m.slice(1)).includes("?") ? `?${query}` : "")); return; }
  }
  const params = new URLSearchParams(query || "");
  document.body.classList.remove("menu-open");
  for (const [re, view] of routes) {
    const m = path.match(re);
    if (!m) continue;
    try {
      const out = await view(...m.slice(1), params);
      if (my !== seq || !out) return;
      cleanup?.(); cleanup = null;
      root.innerHTML = out.html.s;
      updateNav();
      const c = await out.mount?.(root);
      if (typeof c === "function") cleanup = c;
    } catch (e) {
      console.error(e);
      root.innerHTML = html`<div class="callout warn">Something went wrong: ${e.message}. <a href="#/">Go home</a></div>`.s;
    }
    if (!params.has("limit")) window.scrollTo(0, 0);
    return;
  }
  root.innerHTML = html`<div class="callout warn">Page not found. <a href="#/">Go home</a></div>`.s;
}

window.addEventListener("hashchange", route);
window.addEventListener("beforeunload", (ev) => { if (busyTasks()) { ev.preventDefault(); ev.returnValue = ""; } });
document.getElementById("menu").addEventListener("click", () => document.body.classList.toggle("menu-open"));
onChange(updateNav);
document.addEventListener("jobpilot:ai", updateNav);
route();
