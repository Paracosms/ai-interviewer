// Isolated world of the CoderPad sandbox. Sends nothing unless this tab is the
// one bound to a running interview, and pauses when it stops showing that pad.
(() => {
  "use strict";

  const BRIDGE = "ai-interviewer-coderpad-bridge";
  const MAX_CODE_LENGTH = 50000;
  const CODE_INTERVAL_MS = 800;
  const HEARTBEAT_MS = 10000;
  const LEFT = "The tab left the CoderPad sandbox.";
  let binding = null; // { sessionId, padId, revision }
  let editor = { code: null, language: null };
  let pad = { padId: null, environment: null };
  let sentCode = null;
  let paused; // undefined until reported, then a reason or null
  let codeTimer = null;
  let typingSentAt = 0;
  let heartbeatAt = 0;
  const openRuns = new Set();

  const onSandbox = () => /^https:\/\/app\.coderpad\.io\/sandbox\/?(?:[?#]|$)/.test(window.location.href);

  function pauseReason() {
    if (!onSandbox()) return LEFT;
    if (binding?.padId && pad.padId !== binding.padId) {
      return pad.padId ? "This tab now shows a different sandbox." : "Waiting for the sandbox to reconnect.";
    }
    if (pad.environment && pad.environment !== "python3") return "The sandbox is not set to Python 3.";
    if (editor.code === null || editor.language !== "python") return "The Python editor is not available.";
    if (editor.code.length > MAX_CODE_LENGTH) return "The editor holds more than 50,000 characters.";
    return null;
  }

  function release() {
    binding = null;
    openRuns.clear();
    clearTimeout(codeTimer);
    codeTimer = null;
  }

  function send(message) {
    return browser.runtime.sendMessage(message).then((response) => {
      if (response?.unbound) release();
    }).catch(() => {});
  }

  // Number each distinct editor state. A forced resend keeps the current number.
  function flushCode(force = false) {
    clearTimeout(codeTimer);
    codeTimer = null;
    if (!binding || paused || editor.code === null || (!force && editor.code === sentCode)) return;
    if (editor.code !== sentCode) binding.revision += 1;
    sentCode = editor.code;
    send({ type: "CODERPAD_CODE", pageUrl: window.location.href, code: sentCode, revision: binding.revision });
  }

  function evaluate() {
    if (!binding) return;
    const reason = pauseReason();
    if (reason === paused) return;
    const resumed = Boolean(paused) && !reason;
    paused = reason;
    send({ type: "CODERPAD_SYNC", paused: Boolean(reason), left: reason === LEFT, reason: reason || "" });
    if (resumed) flushCode(true);
  }

  // A fresh binding follows Start and names the code the host already has.
  // A restored one follows a reload.
  function adopt(next, hostCode) {
    release();
    if (!next) return;
    binding = { ...next };
    sentCode = hostCode ?? null;
    paused = hostCode === undefined ? undefined : null;
    evaluate();
    flushCode();
  }

  function onRunStart({ runId, code }) {
    if (!binding || paused || typeof code !== "string" || code.length > MAX_CODE_LENGTH) return;
    flushCode();
    openRuns.add(runId);
    send({ type: "CODERPAD_RUN", phase: "started", runId, code, revision: binding.revision });
  }

  function onRunEnd({ runId, status, output, note }) {
    // Runs that began before this session or during a pause are not part of it.
    if (!binding || !openRuns.has(runId)) return;
    send({ type: "CODERPAD_RUN", phase: "finished", runId, status, output, note });
  }

  const handlers = {
    EDITOR(payload) {
      editor = payload;
      evaluate();
      codeTimer ??= setTimeout(() => flushCode(), CODE_INTERVAL_MS);
    },
    PAD(payload) {
      pad = payload;
      evaluate();
    },
    TYPING() {
      if (!binding || paused || Date.now() - typingSentAt < 500) return;
      typingSentAt = Date.now();
      send({ type: "CODERPAD_TYPING" });
    },
    RUN_START: onRunStart,
    RUN_END: onRunEnd,
    RUN_UNMATCHED({ runId }) {
      if (!binding || paused) return;
      send({ type: "CODERPAD_RUN", phase: "finished", runId, status: "uncertain", output: "",
        note: "A run started outside this tab, so its code version is unknown." });
    },
  };

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== window || message?.source !== BRIDGE || !message.payload
        || !Object.hasOwn(handlers, message.type)) return;
    handlers[message.type](message.payload);
  });

  function readBridge() {
    let state = null;
    const receive = (event) => {
      try { state = JSON.parse(event.detail); } catch {} // Ignore malformed page events.
    };
    window.addEventListener("ai-interviewer-coderpad-state", receive);
    window.dispatchEvent(new Event("ai-interviewer-coderpad-read"));
    window.removeEventListener("ai-interviewer-coderpad-state", receive);
    return state;
  }

  browser.runtime.onMessage.addListener(async (message) => {
    if (message?.type === "SET_CODERPAD_BINDING") {
      adopt(message.binding, message.code);
      return { ok: true };
    }
    if (message?.type !== "REQUEST_CODERPAD_STATE") return undefined;
    const current = readBridge();
    if (current) {
      editor = { code: current.code, language: current.language };
      pad = { padId: current.padId, environment: current.environment };
    }
    let error = null;
    if (!current) error = "Reload the CoderPad sandbox tab and try again.";
    else if (!onSandbox()) error = "Open your personal CoderPad sandbox at app.coderpad.io/sandbox.";
    else if (pad.environment !== "python3") error = "Choose Python 3 in the CoderPad sandbox.";
    else if (!pad.padId) error = "Wait for the sandbox to finish connecting.";
    else error = pauseReason();
    return { ok: true, state: {
      ready: !error, error, pageUrl: window.location.href, padId: pad.padId, code: editor.code ?? "",
    } };
  });

  function restore() {
    browser.runtime.sendMessage({ type: "CODERPAD_HELLO" }).then((response) => {
      if (response?.binding) adopt(response.binding);
    }).catch(() => {});
  }

  window.addEventListener("pagehide", () => {
    if (!binding) return;
    paused = "The sandbox page was closed, reloaded or replaced.";
    send({ type: "CODERPAD_SYNC", paused: true, left: true, reason: paused });
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) restore();
  });
  setInterval(() => {
    evaluate();
    if (binding && Date.now() - heartbeatAt >= HEARTBEAT_MS) {
      heartbeatAt = Date.now();
      send({ type: "CODERPAD_HEARTBEAT" });
    }
  }, 1000);
  restore();
})();
