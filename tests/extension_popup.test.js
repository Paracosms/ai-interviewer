const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function makeElement() {
  return {
    value: "",
    textContent: "",
    disabled: false,
    closest() { return this; },
    listeners: {},
    addEventListener(type, listener) {
      this.listeners[type] = listener;
    },
  };
}

async function loadPopup(offline = false, log = null, autoLog = false, sandbox = null) {
  const elementIds = [
    "coderpad-settings", "problem-input", "instructions-input", "allow-coderpad", "coderpad-status",
    "show-decisions", "auto-focus",
    "host-folder", "auto-launch", "auto-log", "browse-host", "launcher-message",
    "host-port",
    "save-port",
    "port-message",
    "volume",
    "volume-value",
    "volume-message",
    "voice",
    "voice-message",
    "host-status",
    "problem-status",
    "problem-title",
    "language",
    "code-length",
    "interview-status",
    "interaction-mode",
    "elapsed",
    "hint-status",
    "last-error",
    "start-interview",
    "start-log",
    "log-status",
    "stop-interview",
    "toggle-focus",
    "refresh-status",
    "action-message",
  ];
  const elements = Object.fromEntries(elementIds.map((id) => [id, makeElement()]));
  const intervals = [];
  const runtimeMessages = [];
  const windows = [];
  const views = [];
  let interactionMode = "conversation";
  let now = 0;
  const browser = {
    extension: { getViews: () => views },
    windows: {
      async create(options) {
        windows.push(options);
        views.push({
          location: { href: options.url },
          browser: { windows: { getCurrent: async () => ({ id: 15 }) } },
        });
      },
      async update(id, options) { windows.push({ id, ...options }); },
    },
    tabs: {
      async query() {
        return [{ id: 42, url: sandbox?.url }];
      },
      async sendMessage() {
        if (sandbox) return { state: { ready: true, code: "pass" } };
        return {
          pageState: {
            detected: true,
            pageUrl: "https://leetcode.com/problems/two-sum/",
            problemSlug: "two-sum",
            problemTitle: "Two Sum",
            problemText: "Find two numbers.",
            language: "python",
            code: "pass",
            codeVersion: 1,
          },
        };
      },
    },
    runtime: {
      getURL: (name) => "moz-extension://test/" + name,
      async sendMessage(message) {
        runtimeMessages.push(message);
        if (message.type === "GET_LOG_STATUS") return { log };
        if (message.type === "GET_CODERPAD_PROBLEM") return { ok: true, text: sandbox.problem };
        if (message.type === "GET_CODERPAD_INSTRUCTIONS") return { ok: true, text: sandbox.instructions };
        if (message.type.startsWith("SAVE_CODERPAD_") || message.type === "STOP_INTERVIEW") return { ok: true };
        if (message.type === "START_LOG") {
          log = { title: "Two Sum", count: 0, started: now };
          return { ok: true, log };
        }
        if (message.type === "STOP_LOG") {
          log = null;
          return { ok: true, log, filename: "Practice-two-sum.txt" };
        }
        if (message.type === "GET_LAUNCH_STATE") return { autoLaunch: true, autoLog };
        if (["SAVE_AUTO_LOG", "SAVE_AUTO_FOCUS"].includes(message.type)) return { ok: true };
        if (message.type === "START_INTERVIEW") return { ok: false, error: "Run setup.ps1" };
        if (offline && ["HOST_HEALTH", "GET_HOST_STATUS"].includes(message.type)) return { ok: false };
        if (message.type === "GET_HOST_PORT") {
          return { ok: true, port: 8765 };
        }
        if (message.type === "HOST_HEALTH") {
          return { ok: true, port: 8765 };
        }
        if (message.type === "GET_HOST_STATUS") {
          return {
            ok: true,
            running: true,
            status: "running",
            elapsedSeconds: 10,
            hintsEligible: false,
            lastError: null,
            problemAnalysisStatus: "pending",
            problemAnalysisError: null,
            interactionMode,
          };
        }
        if (message.type === "GET_AUDIO_VOLUME") {
          return { ok: true, volume: 1 };
        }
        if (message.type === "GET_GEMINI_VOICE") {
          return { ok: true, voice: "Kore" };
        }
        if (message.type === "SAVE_GEMINI_VOICE") {
          return { ok: true, voice: message.voice };
        }
        if (message.type === "SET_AUDIO_VOLUME") {
          return { ok: true, volume: message.volume };
        }
        if (message.type === "SET_INTERACTION_MODE") {
          interactionMode = message.mode;
          return { ok: true, interactionMode: message.mode };
        }
        throw new Error(`Unexpected message: ${message.type}`);
      },
    },
  };
  const source = fs.readFileSync(
    path.join(__dirname, "..", "extension", "popup", "popup.js"),
    "utf8",
  );
  vm.runInNewContext(source, {
    browser,
    console,
    Date: { now: () => now },
    document: { getElementById: (id) => elements[id] },
    performance: undefined,
    setInterval(callback, delay) {
      intervals.push({ callback, delay });
      return intervals.length;
    },
  });

  await new Promise((resolve) => setImmediate(resolve));
  return {
    elements,
    intervals,
    windows,
    runtimeMessages,
    advance(milliseconds) {
      now += milliseconds;
    },
  };
}

test("Decision Classifications opens a popup window and reuses it", async () => {
  const { elements, windows } = await loadPopup();
  const button = elements["show-decisions"];
  assert.equal(button.disabled, false);
  await button.listeners.click();
  assert.equal(windows[0].type, "popup");
  assert.equal(windows[0].url, "moz-extension://test/popup/decisions.html");
  await button.listeners.click();
  assert.deepEqual(windows[1], { id: 15, focused: true });
});

test("offline start remains enabled and keeps launcher errors after refresh", async () => {
  const { elements } = await loadPopup(true);
  assert.equal(elements["start-interview"].disabled, false);
  await elements["start-interview"].listeners.click();
  assert.equal(elements["action-message"].textContent, "Run setup.ps1");
  assert.equal(elements["start-interview"].disabled, false);
});

test("offline practice uses Start Log and the shared Stop without any interview calls", async () => {
  const { elements, runtimeMessages } = await loadPopup(true);
  runtimeMessages.length = 0;
  assert.equal(elements["start-log"].disabled, false);
  await elements["start-log"].listeners.click();
  assert.equal(elements["show-decisions"].disabled, true);
  assert.equal(elements["start-interview"].disabled, true);
  assert.equal(elements["start-log"].disabled, true);
  assert.equal(elements["stop-interview"].disabled, false);
  assert.match(elements["log-status"].textContent, /Logging Two Sum/);
  await elements["stop-interview"].listeners.click();
  assert.deepEqual(runtimeMessages.map((m) => m.type), ["START_LOG", "STOP_LOG"]);
  assert.equal(runtimeMessages[0].tabId, 42);
  assert.match(elements["action-message"].textContent, /host\/logs\/no-mic\/Practice-two-sum.txt/);
  assert.equal(elements["start-interview"].disabled, false);
});

test("Auto log loads the saved preference and saves checkbox changes", async () => {
  assert.equal((await loadPopup(true)).elements["auto-log"].checked, false);
  const { elements, runtimeMessages } = await loadPopup(true, null, true);
  assert.equal(elements["auto-log"].checked, true);
  elements["auto-log"].checked = false;
  await elements["auto-log"].listeners.change();
  assert.equal(runtimeMessages.at(-1).type, "SAVE_AUTO_LOG");
  assert.equal(runtimeMessages.at(-1).enabled, false);
});

test("a reopened practice popup shows progress without polling the host", async () => {
  const { elements, runtimeMessages } = await loadPopup(true, { title: "Two Sum", count: 2, started: 0, pending: true });
  assert.match(elements["log-status"].textContent, /2 attempts.*Waiting for result/);
  assert.equal(elements["stop-interview"].disabled, false);
  assert.ok(runtimeMessages.every(({ type }) => ["GET_LOG_STATUS", "GET_LAUNCH_STATE"].includes(type)));
  assert.equal((await loadPopup()).elements["start-log"].disabled, true);
});

test("popup timer advances while the popup remains open", async () => {
  const popup = await loadPopup();

  assert.equal(popup.elements.elapsed.textContent, "0:10");
  assert.equal(popup.elements["hint-status"].textContent, "Preparing interviewer hints");
  const timer = popup.intervals.find(({ delay }) => delay === 250);
  assert.ok(timer, "expected a live timer interval");

  popup.advance(1500);
  timer.callback();

  assert.equal(popup.elements.elapsed.textContent, "0:11");
});

test("popup exposes a focus-mode toggle", async () => {
  const popup = await loadPopup();
  assert.equal(popup.elements["interaction-mode"].textContent, "Conversation");
  assert.equal(popup.elements["toggle-focus"].textContent, "Enter Focus");
  popup.elements["toggle-focus"].listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(popup.runtimeMessages.some(
    (message) => message.type === "SET_INTERACTION_MODE" && message.mode === "focus",
  ));
});

test("Automatic Focus changes during the interview without toggling manual Focus", async () => {
  const popup = await loadPopup();
  const control = popup.elements["auto-focus"];
  assert.equal(control.checked, true);
  control.checked = false;
  await control.listeners.change();
  assert.ok(popup.runtimeMessages.some((m) => m.type === "SAVE_AUTO_FOCUS" && m.running && !m.enabled));
  assert.ok(!popup.runtimeMessages.some((m) => m.type === "SET_INTERACTION_MODE"));
});

test("popup saves the selected interviewer voice", async () => {
  const popup = await loadPopup();
  popup.elements.voice.value = "Aoede";
  popup.elements.voice.listeners.change();
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(popup.runtimeMessages.some(
    (message) => message.type === "SAVE_GEMINI_VOICE" && message.voice === "Aoede",
  ));
});

test("popup keeps diagnostics behind a closed Advanced disclosure", () => {
  const popupHtml = fs.readFileSync(
    path.join(__dirname, "..", "extension", "popup", "popup.html"),
    "utf8",
  );
  const advancedStart = popupHtml.indexOf('<details class="advanced">');
  const advancedEnd = popupHtml.indexOf("</details>", advancedStart);

  assert.ok(advancedStart >= 0, "expected an Advanced disclosure");
  assert.ok(advancedEnd > advancedStart, "expected Advanced content to close");
  assert.equal(
    popupHtml.slice(advancedStart, advancedEnd).includes(" open"),
    false,
    "Advanced should be collapsed on first open",
  );

  const advancedMarkup = popupHtml.slice(advancedStart, advancedEnd);
  for (const id of ["host-port", "host-status", "last-error", "refresh-status", "show-decisions"]) {
    assert.ok(advancedMarkup.includes(`id="${id}"`), `${id} should be in Advanced`);
  }
  for (const id of ["volume", "voice", "start-interview", "start-log", "stop-interview", "toggle-focus"]) {
    assert.ok(
      popupHtml.indexOf(`id="${id}"`) < advancedStart,
      `${id} should remain visible outside Advanced`,
    );
  }
});

const SANDBOX_TAB = {
  url: "https://app.coderpad.io/sandbox",
  problem: "Return indices of two numbers that add up to target.",
  instructions: "Follow up with a stream.",
};

test("the CoderPad popup offers optional instructions below the problem", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "extension", "popup", "popup.html"), "utf8");
  const start = html.indexOf('id="coderpad-settings"');
  const section = html.slice(start, html.indexOf("</section>", start));
  assert.match(section, /id="problem-input"[\s\S]*Interview instructions \(optional\)[\s\S]*<textarea id="instructions-input"/);
});

test("instructions are restored, saved, sent apart from the problem and cleared by Stop", async () => {
  const { elements, runtimeMessages } = await loadPopup(true, null, false, SANDBOX_TAB);
  assert.equal(elements["instructions-input"].value, "Follow up with a stream.");
  assert.equal(elements["instructions-input"].disabled, false);
  elements["instructions-input"].value = "Then debrief.";
  elements["instructions-input"].listeners.input();
  assert.deepEqual({ ...runtimeMessages.at(-1) }, { type: "SAVE_CODERPAD_INSTRUCTIONS", text: "Then debrief." });

  await elements["start-interview"].listeners.click();
  const { payload } = runtimeMessages.find((message) => message.type === "START_INTERVIEW");
  assert.equal(payload.problemText, SANDBOX_TAB.problem);
  assert.equal(payload.interviewInstructions, "Then debrief.");

  await elements["stop-interview"].listeners.click();
  assert.equal(elements["instructions-input"].value, "");
  assert.equal(elements["problem-input"].value, SANDBOX_TAB.problem);
});

test("instructions are locked while an interview runs and stay out of other sites", async () => {
  const running = await loadPopup(false, null, false, SANDBOX_TAB);
  assert.equal(running.elements["instructions-input"].disabled, true);

  const leetcode = await loadPopup(true);
  await leetcode.elements["start-interview"].listeners.click();
  const { payload } = leetcode.runtimeMessages.find((message) => message.type === "START_INTERVIEW");
  assert.equal("interviewInstructions" in payload, false);
  assert.ok(leetcode.runtimeMessages.every(({ type }) => !type.includes("CODERPAD")));
});
