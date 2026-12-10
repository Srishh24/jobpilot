// Everything personal lives in this browser's localStorage. Nothing is sent anywhere
// except to the AI / job APIs you configure, using your own keys.

const P = "jobpilot.";

const DEFAULT_SETTINGS = {
  provider: "auto",          // auto | gemini | claude | none
  geminiKey: "",
  anthropicKey: "",
  geminiFast: "", geminiSmart: "", claudeFast: "", claudeSmart: "",   // blank = provider default
  rapidapiKey: "",
  regions: ["ncr", "remote"],
  targetRoles: ["AI Engineer", "Generative AI Engineer", "Machine Learning Engineer", "Python Developer", "LLM Engineer", "Data Scientist", "AI Research Associate"],
  excludeTitle: ["director", "head of", "principal", "vice president", "vp", "intern", "sales"],
  minKeyword: 15,
  minAiScore: 55,             // with AI on, Discover lists only jobs the AI rated at least this high
  postedWithinDays: 30,
  autoPicks: true,            // let the AI score your best keyword matches automatically
  answers: {                  // used by the JobPilot Apply extension to fill application forms
    noticePeriod: "", currentCtc: "", expectedCtc: "", totalExperience: "", location: "", earliestStart: "",
    authorizedIndia: "Yes", needSponsorship: "No", willingToRelocate: "Yes", willingOffice: "Yes",
    howHeard: "Company website", gender: "Prefer not to say",
  },
};

function read(key, fallback) {
  try { const v = localStorage.getItem(P + key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}

function write(key, value) {
  try { localStorage.setItem(P + key, JSON.stringify(value)); }
  catch (e) {
    alert("Your browser storage is full. Export a backup in Settings, then delete old applications.");
    throw e;
  }
}

function migrateSettings(s) {
  // v1 stored Claude model names as analyzeModel / tailorModel
  if (s.analyzeModel && !s.claudeFast) s.claudeFast = s.analyzeModel === "claude-haiku-5-5" ? "" : s.analyzeModel;
  if (s.tailorModel && !s.claudeSmart) s.claudeSmart = s.tailorModel === "claude-sonnet-5-5" ? "" : s.tailorModel;
  delete s.analyzeModel; delete s.tailorModel; delete s.autoTailorScore;
  return s;
}

// The previous visit time, captured once per page load ("new since your last visit").
const PREV_VISIT = read("lastvisit", null);
write("lastvisit", new Date().toISOString());

export const store = {
  prevVisit: PREV_VISIT,

  get settings() {
    const s = { ...DEFAULT_SETTINGS, ...migrateSettings(read("settings", {})) };
    s.answers = { ...DEFAULT_SETTINGS.answers, ...(s.answers || {}) };
    return s;
  },
  saveSettings(s) { write("settings", s); },
  patchSettings(p) { this.saveSettings({ ...this.settings, ...p }); },

  get profile() { return read("profile", null); },          // master resume (schema: Resume)
  saveProfile(p) { write("profile", p); },

  get jobState() { return read("jobstate", {}); },           // {jobId: {status, analysis, ai_score, error}}
  setJobState(id, patch) { const all = this.jobState; all[id] = { ...(all[id] || {}), ...patch }; write("jobstate", all); },
  patchJobStates(patches) { const all = this.jobState; for (const [id, p] of Object.entries(patches)) all[id] = { ...(all[id] || {}), ...p }; write("jobstate", all); },

  get extraJobs() { return read("extrajobs", []); },         // jobs you added by hand or from live search
  saveExtraJobs(list) { write("extrajobs", list); },

  get apps() { return read("apps", {}); },                   // {appId: application}
  saveApp(a) { const all = this.apps; all[a.id] = a; write("apps", all); },
  deleteApp(id) { const all = this.apps; delete all[id]; write("apps", all); },

  exportAll() {
    return { version: 1, exported_at: new Date().toISOString(),
      settings: { ...this.settings, anthropicKey: "", geminiKey: "", rapidapiKey: "" },
      profile: this.profile, jobstate: this.jobState, extrajobs: this.extraJobs, apps: this.apps };
  },
  importAll(data) {
    if (!data || data.version !== 1) throw new Error("Not a JobPilot backup file.");
    const keep = this.settings;
    write("settings", { ...migrateSettings({ ...(data.settings || {}) }), anthropicKey: keep.anthropicKey, geminiKey: keep.geminiKey, rapidapiKey: keep.rapidapiKey });
    if (data.profile) write("profile", data.profile);
    write("jobstate", data.jobstate || {});
    write("extrajobs", data.extrajobs || []);
    write("apps", data.apps || {});
  },
  clearAll() { Object.keys(localStorage).filter((k) => k.startsWith(P)).forEach((k) => localStorage.removeItem(k)); },
  usageKB() { return Math.round(Object.keys(localStorage).filter((k) => k.startsWith(P)).reduce((n, k) => n + localStorage.getItem(k).length, 0) / 1024); },
};
