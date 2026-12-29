// Runs in the CoderPad sandbox page's world. Reads the candidate's editor and
// watches the page's own execution socket. It never sends, runs or changes
// anything, and forwards only code, console output, language and pad ID.
(() => {
  "use strict";
  if (window.location.origin !== "https://app.coderpad.io") return;

  const SOURCE = "ai-interviewer-coderpad-bridge";
  const EXECUTION_SOCKET = /^wss:\/\/(?:execute|interview-execute)\.coderpad\.io\/socket\.io\//;
  const OUTPUT_EDGE = 10000;
  const MISSING_RESULT_MS = 3000;
  const instance = Math.random().toString(36).slice(2, 10);
  const sockets = new WeakMap();
  const pad = { padId: null, environment: null };
  let socketCount = 0;
  let editor = null;
  let editorListeners = [];
  let published = {};
  let snapshotTimer = null;
  let lastTypingAt = 0;

  function publish(type, payload) {
    window.postMessage({ source: SOURCE, type, payload }, window.location.origin);
  }

  function publishTyping() {
    if (Date.now() - lastTypingAt < 500) return;
    lastTypingAt = Date.now();
    publish("TYPING", {});
  }

  // Keep the start and end of long output. Tracebacks are at the end.
  function consoleBuffer() {
    let head = "";
    let tail = "";
    let dropped = false;
    return {
      add(text) {
        const room = OUTPUT_EDGE - head.length;
        head += text.slice(0, room);
        tail += text.slice(room);
        if (tail.length > OUTPUT_EDGE) {
          tail = tail.slice(-OUTPUT_EDGE);
          dropped = true;
        }
      },
      text: () => head + (dropped ? "\n[... output truncated ...]\n" : "") + tail,
    };
  }

  function setPad(padId, environment) {
    if (padId) pad.padId = padId;
    if (environment) pad.environment = environment;
    publish("PAD", { ...pad });
  }

  // Engine.IO message (4) carrying a Socket.IO event (2) or acknowledgement (3).
  function parsePacket(data) {
    const match = typeof data === "string" && data.match(/^4([23])(\d*)(\[[\s\S]*\])$/);
    if (!match) return null;
    try {
      return { reply: match[1] === "3", id: match[2], args: JSON.parse(match[3]) };
    } catch {
      return null;
    }
  }

  function finishRun(state, run, status, output, note = "") {
    clearTimeout(run.timer);
    if (state.active === run) state.active = null;
    publish("RUN_END", { runId: run.id, status, output, note });
  }

  // Stopped and halted runs have no reply, so their output is what was streamed.
  // It can include another tab's run on the same pad.
  function interrupt(state, run, status, note) {
    finishRun(state, run, run.shared ? "uncertain" : status, run.output.text(), note);
  }

  function startRun(state, ack, request) {
    if (state.active) {
      interrupt(state, state.active, "uncertain", "Another run started before this one reported a result.");
    }
    const run = {
      id: `${instance}-${state.number}-${ack || `n${++state.unnumbered}`}`,
      output: consoleBuffer(), started: false, serverId: null, shared: false, timer: null,
    };
    state.active = run;
    if (ack) state.runs.set(ack, run);
    publishEditor(); // The revision in the editor goes ahead of the run that used it.
    publish("RUN_START", { runId: run.id, code: request.code });
  }

  function observeSend(state, data) {
    const packet = parsePacket(data);
    if (!packet || packet.reply) return;
    const [event, value] = packet.args;
    if (event === "env") {
      setPad(null, value?.language);
    } else if (event === "execute" && typeof value?.code === "string") {
      startRun(state, packet.id, value);
    } else if (event === "input" && typeof value === "string" && !/^\u001b\[\d+;\d+R$/.test(value)) {
      publishTyping(); // Typing into the console, not the terminal's own cursor reports.
    }
  }

  function observeMessage(state, data) {
    const packet = parsePacket(data);
    if (!packet) return;
    if (packet.reply) {
      // The reply to a Run request holds that run's complete output.
      const run = state.runs.get(packet.id);
      if (!run) return;
      state.runs.delete(packet.id);
      const output = consoleBuffer();
      output.add(String(packet.args[0] ?? ""));
      finishRun(state, run, "finished", output.text());
      return;
    }
    const [event, value] = packet.args;
    const run = state.active;
    if (event === "started") {
      if (run && !run.started) {
        run.started = true;
        run.serverId = value?.id;
      } else {
        // Another tab or window on this pad ran something. Its code is unknown.
        if (run) run.shared = true;
        publish("RUN_UNMATCHED", { runId: `${instance}-${state.number}-other-${value?.id}` });
      }
    } else if (run && event === "platformError") {
      // Ends a run even when CoderPad refuses it before reporting that it started.
      interrupt(state, run, "halted", String(value?.msg || "CoderPad halted the program.").slice(0, 200));
    } else if (!run?.started) {
      return;
    } else if (event === "stopped" || event === "reset") {
      interrupt(state, run, "stopped", event === "reset" ? "The console was reset." : "The run was stopped.");
    } else if (event === "output" && typeof value === "string") {
      run.output.add(value);
    } else if (event === "finished" && value?.id === run.serverId) {
      run.timer = setTimeout(() => interrupt(state, run, "uncertain",
        "CoderPad did not return this run's complete output."), MISSING_RESULT_MS);
    }
  }

  function watch(socket) {
    let state = sockets.get(socket);
    if (state) return state;
    state = { number: ++socketCount, runs: new Map(), active: null, unnumbered: 0 };
    sockets.set(socket, state);
    try {
      const query = new URL(socket.url).searchParams;
      // A reconnect reuses the first URL, so its language only fills a blank.
      const initial = JSON.parse(query.get("initialExecSettings") || "{}").language;
      setPad(query.get("pad"), pad.environment ? null : initial);
    } catch {} // The pad stays unknown and synchronization waits.
    socket.addEventListener("message", (event) => {
      try { observeMessage(state, event.data); } catch {} // Never disturb the page.
    });
    socket.addEventListener("close", () => {
      if (state.active) {
        interrupt(state, state.active, "uncertain", "The connection to CoderPad dropped before this run finished.");
      }
    });
    return state;
  }

  const send = window.WebSocket.prototype.send;
  window.WebSocket.prototype.send = function (data) {
    const result = send.apply(this, arguments);
    try {
      if (EXECUTION_SOCKET.test(this.url)) observeSend(watch(this), data);
    } catch {} // Never disturb the page.
    return result;
  };

  function candidateEditor() {
    const next = window.editor;
    const node = typeof next?.getModel === "function" && next.getDomNode?.();
    return node?.closest("[data-testid='monaco-code-editor']") ? next : null;
  }

  function readEditor() {
    try {
      const model = candidateEditor()?.getModel();
      if (model) return { code: model.getValue(), language: model.getLanguageId() };
    } catch {} // The editor is being replaced.
    return { code: null, language: null };
  }

  function publishEditor() {
    clearTimeout(snapshotTimer);
    const snapshot = readEditor();
    if (snapshot.code !== published.code || snapshot.language !== published.language) {
      published = snapshot;
      publish("EDITOR", snapshot);
    }
  }

  function scheduleSnapshot() {
    clearTimeout(snapshotTimer);
    snapshotTimer = setTimeout(publishEditor, 150);
  }

  function watchEditor() {
    const next = candidateEditor();
    if (next !== editor) {
      editorListeners.forEach((listener) => listener?.dispose?.());
      editor = next;
      editorListeners = editor ? [
        editor.onDidChangeModelContent?.((event) => {
          if (!event.isFlush) publishTyping();
          scheduleSnapshot();
        }),
        editor.onDidChangeModel?.(scheduleSnapshot),
      ] : [];
    }
    publishEditor();
  }

  // The content script reads synchronously when starting an interview.
  window.addEventListener("ai-interviewer-coderpad-read", () => {
    publishEditor(); // Also record it as published, so a later undo is not missed.
    window.dispatchEvent(new CustomEvent("ai-interviewer-coderpad-state", {
      detail: JSON.stringify({ ...published, ...pad }),
    }));
  });

  setInterval(watchEditor, 1000);
})();
