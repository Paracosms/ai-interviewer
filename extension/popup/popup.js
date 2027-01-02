(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const TIMER_TICK_INTERVAL_MS = 250;
  const STATUS_REFRESH_INTERVAL_MS = 5000;
  const CODERPAD_ORIGINS = { origins: ["https://app.coderpad.io/sandbox*"] };
  const isSandbox = (url) => /^https:\/\/app\.coderpad\.io\/sandbox\/?(?:[?#]|$)/.test(url || "");
  const elements = {
    coderpad: $("coderpad-settings"),
    problemInput: $("problem-input"),
    instructionsInput: $("instructions-input"),
    allowCoderpad: $("allow-coderpad"),
    coderpadStatus: $("coderpad-status"),
    decisions: $("show-decisions"),
    autoLaunch: $("auto-launch"),
    autoLog: $("auto-log"),
    autoFocus: $("auto-focus"),
    folder: $("host-folder"),
    browse: $("browse-host"),
    launcherMessage: $("launcher-message"),
    port: $("host-port"),
    savePort: $("save-port"),
    portMessage: $("port-message"),
    volume: $("volume"),
    volumeValue: $("volume-value"),
    volumeMessage: $("volume-message"),
    voice: $("voice"),
    voiceMessage: $("voice-message"),
    hostStatus: $("host-status"),
    problemStatus: $("problem-status"),
    problemTitle: $("problem-title"),
    language: $("language"),
    codeLength: $("code-length"),
    interviewStatus: $("interview-status"),
    interactionMode: $("interaction-mode"),
    elapsed: $("elapsed"),
    hintStatus: $("hint-status"),
    lastError: $("last-error"),
    start: $("start-interview"),
    startLog: $("start-log"),
    logStatus: $("log-status"),
    stop: $("stop-interview"),
    toggleFocus: $("toggle-focus"),
    refresh: $("refresh-status"),
    actionMessage: $("action-message"),
  };

  let activeTabId = null;
  let sandboxTab = false;
  let phase = "";
  let starting = false;
  let log = null;
  let changingLog = false;
  let ready = false;
  let browsing = false;
  let lastStartError = "";
  let hostHealth = { ok: false };
  let hostStatus = { ok: false, status: "stopped" };
  let pageState = null;
  let elapsedBaseSeconds = null;
  let elapsedSyncedAt = null;
  let statusRefreshPromise = null;
  let volumeEditing = false;
  let volumeRequestTimer = null;
  let voiceEditing = false;

  function showMessage(element, text = "") {
    element.textContent = text;
  }

  function formatElapsed(seconds) {
    if (!Number.isFinite(seconds)) {
      return "—";
    }
    const total = Math.max(0, Math.floor(seconds));
    const minutes = Math.floor(total / 60);
    const remainder = String(total % 60).padStart(2, "0");
    return `${minutes}:${remainder}`;
  }

  function monotonicNow() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function updateHostStatus(nextStatus) {
    hostStatus = nextStatus || { ok: false, status: "stopped" };
    if (hostStatus.running && Number.isFinite(hostStatus.elapsedSeconds)) {
      elapsedBaseSeconds = hostStatus.elapsedSeconds;
      elapsedSyncedAt = monotonicNow();
    } else {
      elapsedBaseSeconds = null;
      elapsedSyncedAt = null;
    }
  }

  function displayedElapsedSeconds() {
    if (elapsedBaseSeconds === null || elapsedSyncedAt === null) {
      return hostStatus.elapsedSeconds;
    }
    return elapsedBaseSeconds + Math.max(0, monotonicNow() - elapsedSyncedAt) / 1000;
  }

  function problemDetected() {
    return pageState?.detected === true;
  }

  function describeSandbox() {
    if (log || !hostStatus.running || hostStatus.site !== "coderpad") return "";
    if (hostStatus.codeSyncStatus === "disconnected") {
      return `CoderPad sync paused. ${hostStatus.syncNote || ""}`;
    }
    const run = hostStatus.lastRun;
    const result = !run ? "no runs yet" : run.status === "uncertain"
      ? `run ${run.number} could not be matched, press Run again`
      : `run ${run.number} ${run.status}`;
    return `CoderPad mock · revision ${hostStatus.codeVersion} · ${result}`;
  }

  function render() {
    const port = elements.port.value || "configured port";
    elements.hostStatus.textContent = log ? "Offline practice" : hostHealth.ok
      ? `Connected on ${hostHealth.port ?? port}`
      : (hostHealth.error || `Not running on ${port}`);
    elements.coderpad.hidden = !sandboxTab;
    elements.coderpadStatus.textContent = describeSandbox();
    elements.problemStatus.textContent = problemDetected()
      ? (sandboxTab ? "CoderPad sandbox ready" : "Detected")
      : (pageState?.error || "Not detected");
    elements.problemTitle.textContent = pageState?.problemTitle || "—";
    elements.language.textContent = pageState?.language || "—";
    elements.codeLength.textContent = typeof pageState?.code === "string"
      ? `${pageState.code.length} chars`
      : "—";
    elements.interviewStatus.textContent = log ? "Stopped" : hostStatus.status || "Unknown";
    const interactionMode = hostStatus.interactionMode || "conversation";
    elements.interactionMode.textContent = log ? "Practice log" : interactionMode === "focus" ? "Focus" : "Conversation";
    elements.elapsed.textContent = log ? formatElapsed((Date.now() - log.started) / 1000) : hostStatus.running
      ? formatElapsed(displayedElapsedSeconds())
      : "—";
    elements.hintStatus.textContent = log ? "—" : hostStatus.problemAnalysisStatus === "pending"
      ? "Preparing interviewer hints"
      : (hostStatus.problemAnalysisStatus === "error"
        ? "Interviewer hints unavailable"
        : (hostStatus.hintsEligible ? (hostStatus.site === "coderpad" ? "Only when you ask" : "Eligible") : "Locked"));
    elements.lastError.textContent = log ? "—" : hostStatus.lastError || hostStatus.problemAnalysisError || "—";
    elements.volumeValue.textContent = `${elements.volume.value}%`;
    const busy = !ready || changingLog || starting || Boolean(phase);
    const active = Boolean(log) || hostStatus.running || (hostStatus.ok && !["stopped", "error"].includes(hostStatus.status));
    elements.volume.disabled = Boolean(log);
    elements.voice.disabled = busy || active;
    elements.start.disabled = busy || active || browsing;
    elements.startLog.disabled = elements.start.disabled || sandboxTab; // Logs are LeetCode and NeetCode only.
    elements.problemInput.disabled = active;
    elements.instructionsInput.disabled = active;
    const status = log
      ? log.error || `Logging ${log.title} · ${log.count} attempt${log.count === 1 ? "" : "s"}${log.pending ? " · Waiting for result" : ""}`
      : phase || (starting ? "Checking server…" : hostStatus.reviewStatus === "unavailable"
        ? "Review unavailable. Say “try again” to repeat the request." : "");
    if (elements.logStatus.textContent !== status) showMessage(elements.logStatus, status);
    elements.browse.disabled = busy || browsing || active;
    elements.decisions.disabled = !ready || changingLog || Boolean(log);
    elements.autoLaunch.disabled = busy || Boolean(log);
    elements.autoLog.disabled = busy;
    elements.autoFocus.disabled = busy || Boolean(log);
    elements.port.disabled = Boolean(log);
    elements.savePort.disabled = busy || active;
    elements.stop.disabled = changingLog || (!log && !hostStatus.running && hostStatus.status !== "starting" && hostStatus.status !== "reconnecting");
    elements.toggleFocus.disabled = Boolean(log) || !hostStatus.running || hostStatus.status !== "running";
    elements.toggleFocus.textContent = interactionMode === "focus" ? "Resume Conversation" : "Enter Focus";
  }

  function applyVolumeResponse(response) {
    if (!response?.ok || !Number.isFinite(response.volume)) {
      return;
    }
    elements.volume.value = String(Math.round(Math.max(0, Math.min(1, response.volume)) * 100));
    elements.volumeValue.textContent = `${elements.volume.value}%`;
  }

  function applyVoiceResponse(response) {
    if (!response?.ok || typeof response.voice !== "string") {
      return;
    }
    elements.voice.value = response.voice;
  }

  async function findActiveTab() {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    return tabs[0] || null;
  }

  async function refreshPageState() {
    if (!Number.isInteger(activeTabId)) {
      pageState = null;
      return;
    }
    let response = null;
    try {
      response = await browser.tabs.sendMessage(activeTabId, {
        type: sandboxTab ? "REQUEST_CODERPAD_STATE" : "REQUEST_PAGE_STATE",
      });
    } catch (_error) {
      // The active tab may be outside the supported problem pages.
    }
    if (!sandboxTab) {
      pageState = response?.pageState || null;
      return;
    }
    const state = response?.state;
    pageState = {
      detected: state?.ready === true,
      error: state ? state.error : "Reload the CoderPad sandbox tab.",
      problemTitle: "Pasted problem",
      language: "python3",
      code: state?.code,
    };
  }

  async function refreshStatus({ clearActionMessage = true } = {}) {
    if (statusRefreshPromise) {
      return statusRefreshPromise;
    }
    statusRefreshPromise = (async () => {
      if (clearActionMessage) {
        showMessage(elements.actionMessage, "");
      }
      log = (await browser.runtime.sendMessage({ type: "GET_LOG_STATUS" })).log;
      if (log) {
        await refreshPageState();
        render();
        return;
      }
      const results = await Promise.all([
        browser.runtime.sendMessage({ type: "GET_HOST_PORT" }),
        browser.runtime.sendMessage({ type: "HOST_HEALTH" }),
        browser.runtime.sendMessage({ type: "GET_HOST_STATUS" }),
        browser.runtime.sendMessage({ type: "GET_AUDIO_VOLUME" }),
        browser.runtime.sendMessage({ type: "GET_GEMINI_VOICE" }),
        refreshPageState(),
      ]);
      const portResult = results[0];
      if (portResult?.ok) {
        elements.port.value = String(portResult.port);
      }
      hostHealth = results[1] || { ok: false, error: "Host health check failed." };
      updateHostStatus(results[2] || { ok: false, status: "stopped", lastError: hostHealth.error });
      if (!volumeEditing && volumeRequestTimer === null) {
        applyVolumeResponse(results[3]);
      }
      if (!voiceEditing) {
        applyVoiceResponse(results[4]);
      }
      render();
    })();
    try {
      return await statusRefreshPromise;
    } finally {
      statusRefreshPromise = null;
    }
  }

  async function saveVoice() {
    showMessage(elements.voiceMessage, "");
    const response = await browser.runtime.sendMessage({
      type: "SAVE_GEMINI_VOICE",
      voice: elements.voice.value,
    });
    if (!response?.ok) {
      showMessage(elements.voiceMessage, response?.error || "Could not save interviewer voice.");
      return;
    }
    showMessage(elements.voiceMessage, "Saved. Applies to the next interview.");
  }

  function scheduleVolumeUpdate() {
    elements.volumeValue.textContent = `${elements.volume.value}%`;
    showMessage(elements.volumeMessage, "");
    if (volumeRequestTimer !== null) {
      clearTimeout(volumeRequestTimer);
    }
    volumeRequestTimer = setTimeout(async () => {
      volumeRequestTimer = null;
      const response = await browser.runtime.sendMessage({
        type: "SET_AUDIO_VOLUME",
        volume: Number(elements.volume.value) / 100,
      });
      if (!response?.ok) {
        showMessage(elements.volumeMessage, response?.error || "Could not set speaker volume.");
      }
    }, 100);
  }

  async function savePort() {
    showMessage(elements.portMessage, "");
    const raw = elements.port.value.trim();
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
      showMessage(elements.portMessage, "Host port must be a number between 1 and 65535.");
      return;
    }
    const response = await browser.runtime.sendMessage({ type: "SAVE_HOST_PORT", port: raw });
    if (!response?.ok) {
      showMessage(elements.portMessage, response?.error || "Could not save the host port.");
      return;
    }
    showMessage(elements.portMessage, response.health?.ok ? "Saved. Local host is reachable." : (response.health?.error || "Saved."));
    await refreshStatus();
  }

  async function showDecisions() {
    try {
      const url = browser.runtime.getURL("popup/decisions.html");
      const viewer = browser.extension.getViews().find((view) => view.location.href === url);
      if (viewer) {
        const { id } = await viewer.browser.windows.getCurrent();
        await browser.windows.update(id, { focused: true });
      } else {
        await browser.windows.create({ url, type: "popup", width: 432, height: 610 });
      }
    } catch (error) {
      showMessage(elements.launcherMessage, error.message || "Could not open Decision Classifications.");
    }
  }

  function showLocation(result) {
    elements.folder.value = elements.folder.title = result?.folder || "";
    elements.folder.scrollLeft = elements.folder.scrollWidth;
    elements.folder.placeholder = "Folder unavailable";
    showMessage(elements.launcherMessage, result?.error || "Choose a trusted host folder. Changes apply on the next server launch.");
  }

  async function refreshLauncher() {
    const state = await browser.runtime.sendMessage({ type: "GET_LAUNCH_STATE" });
    phase = state.phase;
    browsing = Boolean(state.browsing);
    elements.autoLaunch.checked = state.autoLaunch;
    elements.autoLog.checked = state.autoLog;
    elements.autoFocus.checked = state.autoFocusEnabled !== false;
    if (state.location) showLocation(state.location);
    if (!log && state.startError && state.startError !== lastStartError) {
      showMessage(elements.actionMessage, state.startError);
    }
    lastStartError = state.startError;
    render();
  }

  async function startInterview() {
    starting = true;
    showMessage(elements.actionMessage, "");
    render();
    try {
      await refreshPageState();
      await requestInterview();
    } catch (error) {
      showMessage(elements.actionMessage, error.message);
    } finally {
      starting = false;
      phase = "";
      render();
      await refreshStatus({ clearActionMessage: false });
    }
  }

  async function requestInterview() {
    if (!problemDetected()) {
      showMessage(elements.actionMessage, sandboxTab
        ? (pageState?.error || "The CoderPad sandbox is not ready.")
        : "The problem and editor must be detected before starting.");
      return;
    }
    if (sandboxTab && elements.problemInput.value.trim().length < 20) {
      showMessage(elements.actionMessage, "Paste the problem statement first.");
      return;
    }
    elements.start.disabled = true;
    const tabId = activeTabId;
    const response = await browser.runtime.sendMessage({
      type: "START_INTERVIEW",
      tabId,
      payload: sandboxTab
        ? { site: "coderpad", problemText: elements.problemInput.value,
            interviewInstructions: elements.instructionsInput.value, voice: elements.voice.value }
        : {
          protocolVersion: 1,
          pageUrl: pageState.pageUrl,
          problemSlug: pageState.problemSlug,
          problemTitle: pageState.problemTitle,
          problemText: pageState.problemText,
          language: pageState.language,
          code: pageState.code,
          codeVersion: pageState.codeVersion,
          voice: elements.voice.value,
        },
    });
    if (!response?.ok) {
      showMessage(elements.actionMessage, response?.error || "The interview could not be started.");
    }
  }

  async function changeLog(type) {
    changingLog = true;
    render();
    showMessage(elements.actionMessage);
    try {
      const response = await browser.runtime.sendMessage({ type, tabId: activeTabId });
      if (!response?.ok) throw new Error(response?.error || "Could not update the practice log.");
      log = response.log;
      if (response.filename) showMessage(elements.actionMessage, `Saved to host/logs/no-mic/${response.filename}`);
    } catch (error) {
      showMessage(elements.actionMessage, error.message);
    } finally {
      changingLog = false;
      render();
    }
  }

  async function stopInterview() {
    if (log) return changeLog("STOP_LOG");
    elements.stop.disabled = true;
    const response = await browser.runtime.sendMessage({ type: "STOP_INTERVIEW" });
    elements.instructionsInput.value = ""; // The instructions belong to the stopped interview.
    if (!response?.ok) {
      showMessage(elements.actionMessage, response?.error || "The interview could not be stopped cleanly.");
    }
    await refreshStatus({ clearActionMessage: false });
  }

  async function toggleFocus() {
    const nextMode = hostStatus.interactionMode === "focus" ? "conversation" : "focus";
    elements.toggleFocus.disabled = true;
    const response = await browser.runtime.sendMessage({
      type: "SET_INTERACTION_MODE",
      mode: nextMode,
    });
    if (!response?.ok) {
      showMessage(elements.actionMessage, response?.error || "Could not change interaction mode.");
    }
    await refreshStatus({ clearActionMessage: false });
  }

  elements.folder.closest("details").addEventListener("toggle", async (event) => {
    if (!log && event.target.open && !elements.folder.value && !elements.launcherMessage.textContent) {
      showLocation(await browser.runtime.sendMessage({ type: "GET_LOCATION" }));
    }
  });
  elements.decisions.addEventListener("click", showDecisions);
  elements.browse.addEventListener("click", async () => {
    browsing = true;
    render();
    showLocation(await browser.runtime.sendMessage({ type: "BROWSE_HOST" }));
    await refreshLauncher();
  });
  elements.autoLaunch.addEventListener("change", () => browser.runtime.sendMessage({
    type: "SAVE_AUTO_LAUNCH", enabled: elements.autoLaunch.checked,
  }));
  elements.autoLog.addEventListener("change", () => browser.runtime.sendMessage({
    type: "SAVE_AUTO_LOG", enabled: elements.autoLog.checked,
  }));
  elements.autoFocus.addEventListener("change", async () => {
    const enabled = elements.autoFocus.checked;
    const result = await browser.runtime.sendMessage({
      type: "SAVE_AUTO_FOCUS", enabled, running: Boolean(hostStatus.running),
    });
    if (!result?.ok) {
      elements.autoFocus.checked = !enabled;
      showMessage(elements.actionMessage, result?.error || "Could not update Automatic Focus.");
    }
    await refreshStatus({ clearActionMessage: false });
  });
  elements.savePort.addEventListener("click", () => savePort());
  elements.volume.addEventListener("focus", () => { volumeEditing = true; });
  elements.volume.addEventListener("blur", () => { volumeEditing = false; });
  elements.volume.addEventListener("input", () => scheduleVolumeUpdate());
  elements.voice.addEventListener("focus", () => { voiceEditing = true; });
  elements.voice.addEventListener("blur", () => { voiceEditing = false; });
  elements.voice.addEventListener("change", () => saveVoice());
  elements.problemInput.addEventListener("input", () => browser.runtime.sendMessage({
    type: "SAVE_CODERPAD_PROBLEM", text: elements.problemInput.value,
  }));
  elements.instructionsInput.addEventListener("input", () => browser.runtime.sendMessage({
    type: "SAVE_CODERPAD_INSTRUCTIONS", text: elements.instructionsInput.value,
  }));
  // Firefox does not grant a site added by an update until the user allows it.
  elements.allowCoderpad.addEventListener("click", async () => {
    if (!await browser.permissions.request(CODERPAD_ORIGINS)) return;
    elements.allowCoderpad.hidden = true;
    showMessage(elements.actionMessage, "Access allowed. Reload your CoderPad sandbox tab.");
  });
  elements.refresh.addEventListener("click", () => refreshStatus());
  elements.start.addEventListener("click", () => startInterview());
  elements.startLog.addEventListener("click", () => changeLog("START_LOG"));
  elements.stop.addEventListener("click", () => stopInterview());
  elements.toggleFocus.addEventListener("click", () => toggleFocus());

  setInterval(() => {
    if (starting || phase || browsing) refreshLauncher().catch(() => {});
    if (hostStatus.running || log) {
      render();
    }
  }, TIMER_TICK_INTERVAL_MS);
  setInterval(() => {
    if (changingLog) return;
    refreshStatus({ clearActionMessage: false }).catch(() => {
      // Keep the current display until the next refresh if the host is temporarily unavailable.
    });
  }, STATUS_REFRESH_INTERVAL_MS);

  (async () => {
    const activeTab = await findActiveTab();
    activeTabId = activeTab?.id ?? null;
    sandboxTab = isSandbox(activeTab?.url);
    if (browser.permissions?.contains) {
      elements.allowCoderpad.hidden = await browser.permissions.contains(CODERPAD_ORIGINS);
    }
    if (sandboxTab) {
      const draft = await browser.runtime.sendMessage({ type: "GET_CODERPAD_PROBLEM" });
      elements.problemInput.value = draft?.text || "";
      const brief = await browser.runtime.sendMessage({ type: "GET_CODERPAD_INSTRUCTIONS" });
      elements.instructionsInput.value = brief?.text || "";
    }
    await Promise.all([refreshLauncher(), refreshStatus()]);
    ready = true;
    render();
  })().catch((error) => {
    showMessage(elements.actionMessage, error?.message || "Could not load extension status.");
    render();
  });
})();
