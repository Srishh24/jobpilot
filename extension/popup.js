const send = (m) => chrome.runtime.sendMessage(m);
const $ = (id) => document.getElementById(id);

async function render() {
  const st = await send({ type: "status" });
  $("ver").textContent = `version ${st.version}`;
  const ctl = $("ctl");
  ctl.textContent = "";
  const button = (text, type, go) => { const b = document.createElement("button"); b.textContent = text; if (go) b.className = "go"; b.onclick = async () => { await send({ type }); render(); }; ctl.appendChild(b); };
  if (!st.total) {
    $("state").textContent = "No jobs queued. In JobPilot, open Applications, tick jobs under “Ready to apply” and press “Apply with extension”.";
  } else if (st.index >= st.total) {
    $("state").textContent = `Finished all ${st.total} jobs. 🎉`;
    button("Clear", "stop");
  } else {
    $("state").textContent = `${st.running ? "Applying" : "Paused"} · job ${st.index + 1} of ${st.total}: ${st.current}`;
    if (st.running) button("Pause", "pause"); else button("Resume", "resume", true);
    button("Skip this job", "skip");
    button("Stop", "stop");
  }
  for (const k of ["autoSubmit", "autoConsent"]) $(k).checked = !!st.options[k];
  $("delaySeconds").value = st.options.delaySeconds;
}

for (const k of ["autoSubmit", "autoConsent"]) $(k).addEventListener("change", (e) => send({ type: "options", options: { [k]: e.target.checked } }));
$("delaySeconds").addEventListener("change", (e) => send({ type: "options", options: { delaySeconds: Math.max(2, Math.min(60, Number(e.target.value) || 5)) } }));
render();
