// Everything personal lives in this browser's localStorage. Nothing is sent anywhere
// except to the AI / job APIs you configure, using your own keys.

const P = "jobpilot.";

const DEFAULT_SETTINGS = {
  anthropicKey: "",
  analyzeModel: "claude-haiku-5-5",
  tailorModel: "claude-sonnet-5-5",
  rapidapiKey: "",
  regions: ["ncr", "remote"],
  targetRoles: ["CloudOps Engineer", "AWS Cloud Engineer", "DevOps Engineer", "Cloud Automation Engineer", "AI Automation Engineer", "AWS Data Engineer"],
  excludeTitle: ["director", "head of", "principal", "vice president", "vp", "intern", "sales"],
  minKeyword: 15,
  postedWithinDays: 30,
  autoTailorScore: 55,
};

function read(key, fallback) {
  try { const v = localStorage.getItem(P + key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}

function write(key, value) {
  try { localStorage.setItem(P + key, JSON.stringify(value)); }
  catch (e) {
    alert("Your browser storage is full. Export a backup in Settings, then delete old applications or skipped jobs.");
    throw e;
  }
}

export const store = {
  get settings() { return { ...DEFAULT_SETTINGS, ...read("settings", {}) }; },
  saveSettings(s) { write("settings", s); },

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
    return { version: 1, exported_at: new Date().toISOString(), settings: { ...this.settings, anthropicKey: "", rapidapiKey: "" },
      profile: this.profile, jobstate: this.jobState, extrajobs: this.extraJobs, apps: this.apps };
  },
  importAll(data) {
    if (!data || data.version !== 1) throw new Error("Not a JobPilot backup file.");
    const keep = this.settings;
    write("settings", { ...data.settings, anthropicKey: keep.anthropicKey, rapidapiKey: keep.rapidapiKey });
    if (data.profile) write("profile", data.profile);
    write("jobstate", data.jobstate || {});
    write("extrajobs", data.extrajobs || []);
    write("apps", data.apps || {});
  },
  clearAll() { Object.keys(localStorage).filter((k) => k.startsWith(P)).forEach((k) => localStorage.removeItem(k)); },
  usageKB() { return Math.round(Object.keys(localStorage).filter((k) => k.startsWith(P)).reduce((n, k) => n + localStorage.getItem(k).length, 0) / 1024); },
};
