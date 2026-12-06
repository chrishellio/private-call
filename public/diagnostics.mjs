export function createDiagnostics(downloadButton) {
  const diagnosticsKey = "private-call-diagnostics-v1";
  function record(event, details = {}) {
    try {
      const entries = JSON.parse(localStorage.getItem(diagnosticsKey) || "[]");
      entries.push({ at: new Date().toISOString(), event, ...details });
      localStorage.setItem(diagnosticsKey, JSON.stringify(entries.slice(-1000)));
      downloadButton.hidden = false;
    } catch {}
  }
  try { downloadButton.hidden = !localStorage.getItem(diagnosticsKey); } catch {}
  downloadButton.onclick = () => {
    let data;
    try { data = localStorage.getItem(diagnosticsKey); } catch { return; }
    if (!data) return;
    const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "video-call-diagnostics.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return record;
}
