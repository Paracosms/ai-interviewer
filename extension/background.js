(() => {
  "use strict";

  const DEFAULT_HOST_PORT = 8765;
  const HOST_PORT_KEY = "hostPort";
  const DEFAULT_GEMINI_VOICE = "Kore";
  const GEMINI_VOICE_KEY = "geminiVoice";
  const SUPPORTED_GEMINI_VOICES = new Set([
    "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede",
    "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina",
    "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar",
    "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia",
    "Sadaltager", "Sulafat",
  ]);
  const PROTOCOL_VERSION = 1;
  const REQUEST_TIMEOUT_MS = 2500;
  const START_INTERVIEW_TIMEOUT_MS = 30000;
  const STOP_INTERVIEW_TIMEOUT_MS = 7000;
  const CODE_SOURCE_ID = `background-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const editorStates = new Map();
  const codeUpdateQueues = new Map();

  function problemIdentity(pageUrl) {
    return pageUrl.match(/^https:\/\/(?:leetcode\.com|neetcode\.io)\/problems\/[^/?#]+/)?.[0] || pageUrl;
  }

  function canonicalCodePayload(payload, tabId) {
    const key = Number.isInteger(tabId) ? tabId : "unknown";
    const previous = editorStates.get(key);
    const problem = problemIdentity(payload.pageUrl);
    const sameProblem = previous?.problem === problem;
    const changed = !sameProblem
      || previous.code !== payload.code
      || previous.language !== payload.language;
    const revision = changed ? (sameProblem ? previous.revision + 1 : 1) : previous.revision;
    const next = {
      problem,
      language: payload.language,
      code: payload.code,
      revision,
    };
    editorStates.set(key, next);
    return {
      ...payload,
      codeVersion: revision,
      codeSourceId: CODE_SOURCE_ID,
    };
  }

  function queueCodeUpdate(tabId, payload) {
    const key = Number.isInteger(tabId) ? tabId : "unknown";
    const previous = codeUpdateQueues.get(key) || Promise.resolve();
    const queued = previous
      .catch(() => undefined)
      .then(() => requestHost("/session/code", { method: "POST", body: payload }));
    codeUpdateQueues.set(key, queued);
    const cleanup = () => {
      if (codeUpdateQueues.get(key) === queued) {
        codeUpdateQueues.delete(key);
      }
    };
    queued.then(cleanup, cleanup);
    return queued;
  }

  function parseHostPort(value) {
    const text = String(value ?? "").trim();
    if (!/^\d+$/.test(text)) {
      return null;
    }
    const port = Number(text);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  }

  async function getHostPort() {
    const stored = await browser.storage.local.get(HOST_PORT_KEY);
    return parseHostPort(stored[HOST_PORT_KEY]) ?? DEFAULT_HOST_PORT;
  }

  async function saveHostPort(value) {
    const port = parseHostPort(value);
    if (port === null) {
      return {
        ok: false,
        error: "Host port must be a number between 1 and 65535.",
      };
    }
    await browser.storage.local.set({ [HOST_PORT_KEY]: port });
    return { ok: true, port };
  }

  async function getGeminiVoice() {
    const stored = await browser.storage.local.get(GEMINI_VOICE_KEY);
    const voice = stored[GEMINI_VOICE_KEY];
    return {
      ok: true,
      voice: SUPPORTED_GEMINI_VOICES.has(voice) ? voice : DEFAULT_GEMINI_VOICE,
    };
  }

  async function saveGeminiVoice(value) {
    if (!SUPPORTED_GEMINI_VOICES.has(value)) {
      return { ok: false, error: "Choose a supported Gemini voice." };
    }
    await browser.storage.local.set({ [GEMINI_VOICE_KEY]: value });
    return { ok: true, voice: value };
  }

  function getBaseUrl(port) {
    return `http://127.0.0.1:${port}`;
  }

  function hostOfflineMessage(port) {
    return `Local interviewer host is not running on port ${port}.`;
  }

  async function requestHost(path, { method = "GET", body, timeoutMs = REQUEST_TIMEOUT_MS, port } = {}) {
    port ??= await getHostPort();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${getBaseUrl(port)}${path}`, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
      });
      let payload;
      try {
        payload = await response.json();
      } catch (_error) {
        payload = { ok: false, error: `Local host returned HTTP ${response.status}.` };
      }
      if (!response.ok) {
        return {
          ok: false,
          httpStatus: response.status,
          error: payload.error || `Local host returned HTTP ${response.status}.`,
          code: payload.code,
          port,
        };
      }
      if (path === "/health" && (!payload?.ok || payload.protocolVersion !== PROTOCOL_VERSION
          || !payload.hostVersion || payload.port !== port)) {
        return { ok: false, httpStatus: response.status, port, error: `Incompatible server on port ${port}.` };
      }
      return { ...payload, httpStatus: response.status, port };
    } catch (error) {
      const timedOut = error?.name === "AbortError";
      const message = timedOut
        ? `Local interviewer host request timed out on port ${port}.`
        : hostOfflineMessage(port);
      return { ok: false, error: message, port, timedOut };
    } finally {
      clearTimeout(timeout);
    }
  }

  let phase = "";
  let startError = "";
  let browsing = false;
  let location = null;

  async function native(action, options = {}) {
    try {
      return await browser.runtime.sendNativeMessage("local.ai_interviewer", { action, ...options });
    } catch {
      if (action === "save_practice") {
        return { ok: false, error: "Firefox helper unavailable. Run python -I native/install.py." };
      }
      return { ok: false, error: "Firefox launcher unavailable. Run setup.ps1 or start run.ps1 manually." };
    }
  }

  async function startInterview({ tabId, payload }) {
    const port = await getHostPort();
    let health = await requestHost("/health", { port });
    if (!health.ok && !health.httpStatus) {
      if ((await browser.storage.local.get("autoLaunch")).autoLaunch === false) {
        return { ok: false, error: health.error + " Enable automatic launch or run run.ps1." };
      }
      phase = "Starting server…";
      const launched = await native("launch", { port });
      if (!launched.ok) return launched;
      location = launched;
      phase = "Validating server…";
      health = await requestHost("/health", { port });
    }
    if (!health.ok) return { ok: false, error: health.httpStatus
      ? `Port ${port} is in use by an incompatible server. Check Advanced settings.`
      : health.error };
    if (!["stopped", "error"].includes(health.sessionStatus)) {
      return { ok: false, error: "An interview is already active or changing state." };
    }
    await coderpadSession.release(); // A binding left from an ended session.
    if ((await browser.storage.local.get("autoFocusEnabled")).autoFocusEnabled === false) {
      if (!health.hostVersion || health.hostVersion.localeCompare("0.1.8", undefined, { numeric: true }) < 0) {
        return { ok: false, error: "Restart the updated host to disable Automatic Focus." };
      }
      payload = { ...payload, autoFocusEnabled: false };
    }
    if (payload.site === "coderpad") return startSandboxInterview(tabId, payload, health);
    const { pageState } = await browser.tabs.sendMessage(tabId, { type: "REQUEST_PAGE_STATE" });
    if (!pageState?.detected || problemIdentity(pageState.pageUrl) !== problemIdentity(payload.pageUrl)) {
      return { ok: false, error: "The problem changed or the editor is unavailable. Try again." };
    }
    phase = "Starting interview…";
    const body = canonicalCodePayload({
      ...payload, code: pageState.code, language: pageState.language, problemText: pageState.problemText,
    }, tabId);
    const result = await requestHost("/session/start", {
      method: "POST", body, port, timeoutMs: START_INTERVIEW_TIMEOUT_MS,
    });
    if (result.ok) {
      await browser.tabs.sendMessage(tabId, { type: "RESUME_CODE_SYNC" }).catch(() => {});
    }
    return result;
  }

  // The candidate pastes the problem, and the selected sandbox tab supplies code.
  async function startSandboxInterview(tabId, { problemText, interviewInstructions, voice, autoFocusEnabled }, { port, hostVersion }) {
    const response = await browser.tabs.sendMessage(tabId, { type: "REQUEST_CODERPAD_STATE" }).catch(() => null);
    const page = response?.state;
    if (!page?.ready) return { ok: false, error: page?.error || "Reload the CoderPad sandbox tab and try again." };
    const problem = String(problemText || "").trim();
    if (problem.length < 20) return { ok: false, error: "Paste the problem statement first." };
    const instructions = String(interviewInstructions || "").trim();
    // An older host would accept the request and silently drop the instructions.
    if (instructions && hostVersion.localeCompare("0.1.4", undefined, { numeric: true }) < 0) {
      return { ok: false, error: "Restart the local host to use interview instructions." };
    }
    const heading = problem.split("\n", 1)[0].replace(/^[#*\s]+|[*\s]+$/g, "");
    phase = "Starting interview…";
    const result = await requestHost("/session/start", {
      method: "POST", port, timeoutMs: START_INTERVIEW_TIMEOUT_MS,
      body: {
        protocolVersion: PROTOCOL_VERSION, pageUrl: page.pageUrl, problemSlug: "coderpad-sandbox",
        problemTitle: heading.slice(0, 80) || "Pasted problem", problemText: problem,
        language: "python3", code: page.code, codeVersion: 1, codeSourceId: "coderpad", voice,
        ...(instructions && { interviewInstructions: instructions }),
        ...(autoFocusEnabled === false && { autoFocusEnabled }),
      },
    });
    if (result.ok) await coderpadSession.bind(tabId, result.sessionId, page.padId, port, page.code);
    return result;
  }

  async function canAutoStartLog() {
    if (phase || (await browser.storage.local.get("autoLog")).autoLog !== true) return false;
    const health = await requestHost("/health");
    return !phase && (health.ok ? ["stopped", "error"].includes(health.sessionStatus)
      : !health.httpStatus && !health.timedOut);
  }

  async function handleMessage(message, sender = {}) {
    const type = message?.type;
    if (["START_LOG", "STOP_LOG", "GET_LOG_STATUS", "START_INTERVIEW", "BROWSE_HOST", "GET_LOCATION",
        "SAVE_AUTO_LAUNCH", "SAVE_AUTO_LOG", "SAVE_AUTO_FOCUS", "SAVE_HOST_PORT", "GET_LAUNCH_STATE",
        "GET_CODERPAD_PROBLEM", "SAVE_CODERPAD_PROBLEM",
        "GET_CODERPAD_INSTRUCTIONS", "SAVE_CODERPAD_INSTRUCTIONS"].includes(type)
        && sender.url !== browser.runtime.getURL("popup/popup.html")) {
      return { ok: false, error: "Open the extension popup to use this control." };
    }
    if (type?.startsWith("CODERPAD_")) return coderpadSession.relay(message, sender, requestHost);
    // While a sandbox mock runs, other practice tabs stay out of the session.
    if ((type === "CODE_UPDATE" || type === "TYPING_ACTIVITY") && await coderpadSession.bound()) {
      return { ok: false, error: "A CoderPad mock is running." };
    }
    // A pasted problem must survive the popup closing.
    if (type === "SAVE_CODERPAD_PROBLEM") {
      await browser.storage.session.set({ coderpadProblem: String(message.text ?? "") });
      return { ok: true };
    }
    if (type === "GET_CODERPAD_PROBLEM") {
      const { coderpadProblem } = await browser.storage.session.get("coderpadProblem");
      return { ok: true, text: coderpadProblem || "" };
    }
    // Instructions stay in memory with the draft problem, until Stop or Firefox exits.
    if (type === "SAVE_CODERPAD_INSTRUCTIONS") {
      await browser.storage.session.set({ coderpadInstructions: String(message.text ?? "") });
      return { ok: true };
    }
    if (type === "GET_CODERPAD_INSTRUCTIONS") {
      const { coderpadInstructions } = await browser.storage.session.get("coderpadInstructions");
      return { ok: true, text: coderpadInstructions || "" };
    }
    if (type === "GET_LOG_STATUS") return { log: await practiceLog.status() };
    if (type === "GET_TAB_LOG") return { log: await practiceLog.tabLog(sender.tab?.id) };
    if (type === "START_LOG") {
      if (phase || browsing) return { ok: false, error: "Wait for the launcher to finish." };
      startError = "";
      return practiceLog.start(message.tabId);
    }
    if (type === "STOP_LOG") return practiceLog.stop(native);
    if (type === "LOG_ATTEMPT" || type === "LOG_RESULT") {
      return practiceLog.record(message, sender, native, canAutoStartLog);
    }
    if (type === "GET_LAUNCH_STATE") {
      const { autoLaunch, autoLog, autoFocusEnabled } = await browser.storage.local.get(["autoLaunch", "autoLog", "autoFocusEnabled"]);
      return { phase, startError, browsing, location, autoLaunch: autoLaunch !== false,
        autoLog: autoLog === true, autoFocusEnabled: autoFocusEnabled !== false };
    }
    if (type === "SAVE_AUTO_FOCUS") {
      const autoFocusEnabled = message.enabled === true;
      if (message.running) {
        const changed = await requestHost("/session/mode", {
          method: "POST", body: { protocolVersion: PROTOCOL_VERSION, autoFocusEnabled },
        });
        if (!changed.ok) return changed;
      }
      await browser.storage.local.set({ autoFocusEnabled });
      return { ok: true };
    }
    if (type === "SAVE_AUTO_LOG") {
      await browser.storage.local.set({ autoLog: message.enabled === true });
      return { ok: true };
    }
    if (await practiceLog.active()) {
      return { ok: false, error: "Stop the practice log before using the interviewer." };
    }
    if (type === "GET_LOCATION") {
      if (!browsing) location = await native("location");
      return location;
    }
    if (type === "SAVE_AUTO_LAUNCH") {
      await browser.storage.local.set({ autoLaunch: message.enabled === true });
      return { ok: true };
    }
    if (type === "BROWSE_HOST") {
      if (phase || browsing) return { ok: false, error: "Launcher busy." };
      browsing = true;
      try {
        location = await native("browse");
        return location;
      } finally {
        browsing = false;
      }
    }
    if (type === "GET_HOST_PORT") {
      return { ok: true, port: await getHostPort() };
    }
    if (type === "SAVE_HOST_PORT") {
      if (phase) return { ok: false, error: "Wait for startup to finish." };
      const saved = await saveHostPort(message.port);
      if (!saved.ok) {
        return saved;
      }
      const health = await requestHost("/health");
      return { ...saved, health };
    }
    if (type === "GET_GEMINI_VOICE") {
      return getGeminiVoice();
    }
    if (type === "SAVE_GEMINI_VOICE") {
      return saveGeminiVoice(message.voice);
    }
    if (type === "HOST_HEALTH") {
      return requestHost("/health");
    }
    if (type === "GET_HOST_STATUS") {
      return requestHost("/session/status");
    }
    if (type === "GET_DECISIONS") {
      if (sender.url !== browser.runtime.getURL("popup/decisions.html")) {
        return { ok: false, error: "Open Decision Classifications to view results." };
      }
      const waiting = Number.isSafeInteger(message.after);
      const query = waiting ? `?after=${message.after}` : "";
      // The host waits up to 15 seconds for a new decision.
      return requestHost(`/session/decisions${query}`, { timeoutMs: waiting ? 18000 : REQUEST_TIMEOUT_MS });
    }
    if (type === "GET_AUDIO_VOLUME") {
      return requestHost("/audio/volume");
    }
    if (type === "SET_AUDIO_VOLUME") {
      return requestHost("/audio/volume", { method: "POST", body: { volume: message.volume } });
    }
    if (type === "START_INTERVIEW") {
      if (phase || browsing) return { ok: false, error: "Launcher busy." };
      phase = "Checking server…";
      startError = "";
      try {
        const result = await startInterview(message);
        if (!result.ok) startError = result.error || "Could not start interview.";
        return result;
      } catch (error) {
        startError = error.message || "Could not start interview.";
        return { ok: false, error: startError };
      } finally {
        phase = "";
      }
    }
    if (type === "STOP_INTERVIEW") {
      await coderpadSession.release(); // Stop observing before the session ends.
      await browser.storage.session.set({ coderpadInstructions: "" });
      return requestHost("/session/stop", {
        method: "POST",
        body: {},
        timeoutMs: STOP_INTERVIEW_TIMEOUT_MS,
      });
    }
    if (type === "CODE_UPDATE") {
      const payload = canonicalCodePayload(message.payload, sender.tab?.id);
      return queueCodeUpdate(sender.tab?.id, payload);
    }
    if (type === "SET_INTERACTION_MODE") {
      return requestHost("/session/mode", {
        method: "POST",
        body: { protocolVersion: PROTOCOL_VERSION, mode: message.mode },
      });
    }
    if (type === "TYPING_ACTIVITY") {
      return requestHost("/session/activity", {
        method: "POST",
        body: { protocolVersion: PROTOCOL_VERSION, activity: "typing" },
      });
    }
    return { ok: false, error: "Unknown extension message." };
  }

  browser.runtime.onMessage.addListener((message, sender) => handleMessage(message, sender));
  browser.tabs?.onRemoved?.addListener((tabId) => coderpadSession.tabClosed(tabId, requestHost));
})();
