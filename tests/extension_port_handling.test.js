const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadBackground(fetchImpl = null, session = {}) {
  const listeners = [];
  const storage = {};
  const requests = [];
  const browser = {
    storage: {
      session: {
        async get(key) { return { [key]: session[key] }; },
        async set(values) { Object.assign(session, values); },
      },
      local: {
        async get(key) {
          return Object.fromEntries([key].flat().map((name) => [name, storage[name]]));
        },
        async set(values) {
          Object.assign(storage, values);
        },
      },
    },
    runtime: {
      getURL: (name) => "moz-extension://test/" + name,
      onMessage: {
        addListener(listener) {
          listeners.push(listener);
        },
      },
    },
    tabs: {
      onRemoved: {
        addListener() {},
      },
    },
  };
  const fetch = fetchImpl || (async (url) => {
    requests.push(url);
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, sessionStatus: "stopped" };
      },
    };
  });
  const source = ["practice_log.js", "coderpad_session.js", "background.js"].map((name) =>
    fs.readFileSync(path.join(__dirname, "..", "extension", name), "utf8")).join("\n");
  vm.runInNewContext(source, {
    browser,
    fetch,
    AbortController,
    clearTimeout,
    setTimeout: (...args) => setTimeout(...args).unref(),
    console,
  });
  const popup = { url: browser.runtime.getURL("popup/popup.html") };
  const listener = (message, sender = {}) => listeners[0](message, { ...popup, ...sender });
  return { listener, storage, requests, browser };
}

test("defaults to 8765 and persists a valid saved port", async () => {
  const background = loadBackground();
  assert.equal((await background.listener({ type: "GET_HOST_PORT" }, {})).port, 8765);
  const response = await background.listener({ type: "SAVE_HOST_PORT", port: "8766" }, {});
  assert.equal(response.ok, true);
  assert.equal(background.storage.hostPort, 8766);
  assert.match(background.requests[0], /^http:\/\/127\.0\.0\.1:8766\/health$/);
});

test("rejects invalid ports without making a request", async () => {
  const background = loadBackground();
  const response = await background.listener({ type: "SAVE_HOST_PORT", port: "70000" }, {});
  assert.equal(response.ok, false);
  assert.equal(response.error, "Host port must be a number between 1 and 65535.");
  assert.equal(background.requests.length, 0);
});

test("persists a supported Gemini voice selection", async () => {
  const background = loadBackground();
  assert.equal((await background.listener({ type: "GET_GEMINI_VOICE" }, {})).voice, "Kore");
  const response = await background.listener(
    { type: "SAVE_GEMINI_VOICE", voice: "Aoede" },
    {},
  );
  assert.equal(response.ok, true);
  assert.equal(response.voice, "Aoede");
  assert.equal(background.storage.geminiVoice, "Aoede");
  assert.equal(
    (await background.listener({ type: "GET_GEMINI_VOICE" }, {})).voice,
    "Aoede",
  );
});

test("rejects an unsupported Gemini voice", async () => {
  const background = loadBackground();
  const response = await background.listener(
    { type: "SAVE_GEMINI_VOICE", voice: "NotARealVoice" },
    {},
  );
  assert.equal(response.ok, false);
  assert.equal(background.storage.geminiVoice, undefined);
});

test("all host requests use the currently stored port", async () => {
  const background = loadBackground();
  await background.listener({ type: "SAVE_HOST_PORT", port: 8766 }, {});
  await background.listener({ type: "HOST_HEALTH" }, {});
  assert.ok(background.requests.every((url) => url.startsWith("http://127.0.0.1:8766/")));
});

test("only the decision window can follow results on the configured host port", async () => {
  const { listener, storage, requests } = loadBackground();
  const viewer = { url: "moz-extension://test/popup/decisions.html" };
  const message = { type: "GET_DECISIONS" };
  storage.hostPort = 8766;
  assert.equal((await listener(message, { url: start.payload.pageUrl })).ok, false);
  await listener(message, viewer);
  await listener({ ...message, after: 0 }, viewer);
  assert.deepEqual(requests, [
    "http://127.0.0.1:8766/session/decisions",
    "http://127.0.0.1:8766/session/decisions?after=0",
  ]);
});

test("host-offline errors identify the configured port", async () => {
  const background = loadBackground(async () => {
    throw new Error("connection refused");
  });
  await background.listener({ type: "SAVE_HOST_PORT", port: 8766 }, {});
  const response = await background.listener({ type: "HOST_HEALTH" }, {});
  assert.equal(response.ok, false);
  assert.equal(response.port, 8766);
  assert.match(response.error, /not running on port 8766/);
});

test("HTTP status does not overwrite the interview status", async () => {
  const background = loadBackground(async () => ({
    ok: true,
    status: 200,
    async json() {
      return { ok: true, status: "stopped", running: false };
    },
  }));

  const response = await background.listener({ type: "GET_HOST_STATUS" }, {});
  assert.equal(response.status, "stopped");
  assert.equal(response.httpStatus, 200);
  assert.equal(response.running, false);
});

test("background maintains the code revision when switching tabs within one problem", async () => {
  const bodies = [];
  const background = loadBackground(async (_url, options = {}) => {
    if (options.body) {
      bodies.push(JSON.parse(options.body));
    }
    return {
      ok: true,
      status: 200,
      async json() { return { ok: true }; },
    };
  });
  const base = {
    protocolVersion: 1,
    pageUrl: "https://neetcode.io/problems/two-integer-sum/question?list=neetcode150",
    language: "python3",
  };

  await background.listener(
    { type: "CODE_UPDATE", payload: { ...base, code: "pass", codeVersion: 700 } },
    { tab: { id: 42 } },
  );
  await background.listener(
    { type: "CODE_UPDATE", payload: {
      ...base,
      pageUrl: "https://neetcode.io/problems/two-integer-sum/history",
      code: "return 42",
      codeVersion: 1,
    } },
    { tab: { id: 42 } },
  );

  assert.deepEqual(bodies.map((body) => body.codeVersion), [1, 2]);
  assert.equal(bodies[0].codeSourceId, bodies[1].codeSourceId);
  assert.match(bodies[0].codeSourceId, /^background-/);
});

const start = { type: "START_INTERVIEW", tabId: 7, payload: {
  pageUrl: "https://leetcode.com/problems/two-sum/", code: "old",
} };

function launcherFixture(online = false, overrides = {}) {
  const events = [];
  const background = loadBackground(async (url, options) => {
    events.push(url.split("/").pop());
    if (!online) throw new Error("offline");
    if (options.body) assert.equal(JSON.parse(options.body).code, "fresh");
    return { ok: true, status: 200, async json() {
      return { ok: true, protocolVersion: 1, hostVersion: "1", port: 8765, sessionStatus: "stopped", ...overrides };
    } };
  });
  background.browser.runtime.sendNativeMessage = async (name, request) => {
    assert.equal(name, "local.ai_interviewer");
    events.push(request.action);
    online = true;
    return { ok: true, folder: "host" };
  };
  background.browser.tabs.sendMessage = async (id, { type }) => {
    events.push(type);
    return { pageState: { ...start.payload, detected: true, code: "fresh" } };
  };
  return { ...background, events };
}

test("Automatic Focus persists and reaches the active host and next session", async () => {
  const bodies = [];
  const { listener, browser, storage } = loadBackground(async (url, options) => {
    if (options.body) bodies.push(JSON.parse(options.body));
    return { ok: true, status: 200, async json() {
      return { ok: true, protocolVersion: 1, hostVersion: "0.1.8", port: 8765, sessionStatus: "stopped" };
    } };
  });
  browser.tabs.sendMessage = async () => ({ pageState: { ...start.payload, detected: true, code: "x" } });
  assert.equal((await listener({ type: "GET_LAUNCH_STATE" })).autoFocusEnabled, true);
  const change = { type: "SAVE_AUTO_FOCUS", enabled: false, running: true };
  assert.equal((await listener(change, { url: start.payload.pageUrl })).ok, false);
  assert.equal((await listener(change)).ok, true);
  assert.deepEqual(bodies[0], { protocolVersion: 1, autoFocusEnabled: false });
  assert.equal(storage.autoFocusEnabled, false);
  assert.equal((await listener(start)).ok, true);
  assert.equal(bodies[1].autoFocusEnabled, false);
  const old = launcherFixture(true, { hostVersion: "0.1.7" });
  old.storage.autoFocusEnabled = false;
  assert.equal((await old.listener(start)).ok, false);
});

test("cold start launches once, verifies health, refreshes code and resumes sync", async () => {
  const { listener, events } = launcherFixture();
  const pending = listener(start);
  assert.equal((await listener(start)).ok, false);
  assert.equal((await pending).ok, true);
  assert.deepEqual(events, ["health", "launch", "health", "REQUEST_PAGE_STATE", "start", "RESUME_CODE_SYNC"]);
});

test("warm start skips launch and rejects incompatible or active servers", async () => {
  const warm = launcherFixture(true);
  assert.equal((await warm.listener(start)).ok, true);
  assert.ok(!warm.events.includes("launch"));
  for (const override of [{ port: 12 }, { protocolVersion: 2 }, { sessionStatus: "running" }]) {
    const { listener, events } = launcherFixture(true, override);
    assert.equal((await listener(start)).ok, false);
    assert.deepEqual(events, ["health"]);
  }
});

test("only popup can launch or browse and manual mode stays offline", async () => {
  const { listener, events, storage } = launcherFixture();
  const page = { url: start.payload.pageUrl };
  assert.equal((await listener(start, page)).ok, false);
  assert.equal((await listener({ type: "BROWSE_HOST" }, page)).ok, false);
  await listener({ type: "SAVE_AUTO_LAUNCH", enabled: false });
  assert.equal(storage.autoLaunch, false);
  assert.equal((await listener(start)).ok, false);
  assert.deepEqual(events, ["health"]);
});

function practiceFixture(session = {}, fetchImpl = null) {
  const background = loadBackground(fetchImpl, session);
  const tab = { tab: { id: 7 }, url: start.payload.pageUrl };
  const messages = [];
  background.browser.tabs.sendMessage = async (id, message) => {
    assert.equal(id, 7);
    messages.push(message);
    if (message.type === "REQUEST_PAGE_STATE") {
      return { pageState: { ...start.payload, problemTitle: "Two Sum", editorDetected: true } };
    }
    return { ok: true };
  };
  background.browser.runtime.sendNativeMessage = async () => messages.push("native");
  return { ...background, tab, messages };
}

const openingRun = {
  type: "LOG_ATTEMPT", action: "Run", id: "first", code: "return 42", language: "python",
  problem: "https://leetcode.com/problems/two-sum",
};

test("Auto log is opt-in and starts offline with the first attempt and its result", async () => {
  const checks = [];
  const { listener, browser, tab, messages } = practiceFixture({}, async (url) => {
    checks.push(url);
    throw new Error("offline");
  });
  assert.equal((await listener({ type: "GET_LAUNCH_STATE" })).autoLog, false);
  assert.equal((await listener(openingRun, tab)).ok, false);
  assert.deepEqual(checks, []);
  assert.equal((await listener({ type: "SAVE_AUTO_LOG", enabled: true }, tab)).ok, false);
  assert.equal((await listener({ type: "SAVE_AUTO_LOG", enabled: true })).ok, true);
  assert.equal((await listener({ type: "GET_LAUNCH_STATE" })).autoLog, true);
  assert.equal((await listener(openingRun, { ...tab, url: "https://neetcode.io/practice" })).ok, false);

  const [first, submit] = await Promise.all([
    listener(openingRun, tab),
    listener({ ...openingRun, action: "Submission", id: "second", code: "return 43" }, tab),
  ]);
  assert.equal(first.log.count, 1);
  assert.deepEqual(submit.binding, first.binding);
  assert.equal((await listener({ type: "GET_LOG_STATUS" })).log.count, 2);
  assert.deepEqual(checks, ["http://127.0.0.1:8765/health"]);
  assert.deepEqual(messages.map((message) => message.type), ["REQUEST_PAGE_STATE", "SET_TAB_LOG"]);
  await listener({ ...first.binding, type: "LOG_RESULT", id: "first", result: "Wrong Answer" }, tab);
  browser.runtime.sendNativeMessage = async (_, { action, report, filename }) => {
    assert.equal(action, "save_practice");
    assert.match(report, /1\. Run[^\n]*\nWrong Answer[\s\S]*return 42/);
    assert.match(report, /2\. Submission[^\n]*\nAccepted[\s\S]*return 43/);
    return { ok: true, filename };
  };
  const saved = await listener({ ...submit.binding, type: "LOG_RESULT", id: "second", result: "Accepted", accepted: true }, tab);
  assert.match(saved.filename, /^Practice-two-sum-.*\.txt$/);
  assert.equal((await listener({ type: "GET_LOG_STATUS" })).log, null);
});

function problemSwitchFixture() {
  const { listener, browser, storage } = practiceFixture({}, async () => { throw new Error("offline"); });
  storage.autoLog = true;
  const meeting = "https://neetcode.io/problems/meeting-schedule";
  const merge = "https://neetcode.io/problems/merge-intervals";
  const tab = { tab: { id: 7 }, url: meeting + "/question" };
  const page = { pageUrl: tab.url, problemTitle: "Meeting Rooms", editorDetected: true };
  const reports = [];
  browser.tabs.sendMessage = async (_, message) =>
    message.type === "REQUEST_PAGE_STATE" ? { pageState: { ...page } } : { ok: true };
  browser.runtime.sendNativeMessage = async (_, request) => {
    reports.push(request);
    return { ok: true, filename: request.filename };
  };
  const run = { ...openingRun, problem: meeting, code: "def canAttendMeetings()" };
  const submit = { ...openingRun, problem: merge, code: "def merge()", action: "Submission", id: "merge" };
  function navigate() {
    page.pageUrl = merge + "/question";
    page.problemTitle = "Merge Intervals";
  }
  return { listener, browser, storage, tab, run, submit, reports, navigate };
}

for (const id of [7, 8]) {
  test(`Auto log saves unfinished Meeting Rooms and starts Merge Intervals in tab ${id}`, async () => {
    const { listener, tab, run, submit, reports, navigate } = problemSwitchFixture();
    const first = await listener(run, tab);
    const wrong = { ...first.binding, type: "LOG_RESULT", id: run.id, result: "Wrong Answer" };
    await listener(wrong, tab);
    navigate();
    const next = { tab: { id }, url: submit.problem + "/question" };
    const second = await listener(submit, next);
    assert.equal(second.ok, true);
    assert.equal(second.log.title, "Merge Intervals");
    assert.equal(second.log.count, 1);
    assert.equal(reports.length, 1);
    assert.match(reports[0].filename, /^Practice-meeting-schedule-/);
    assert.match(reports[0].report, /Wrong Answer[\s\S]*canAttendMeetings/);
    assert.doesNotMatch(reports[0].report, /def merge/);
    assert.equal((await listener(wrong, tab)).ok, false);
    await listener({ ...second.binding, type: "LOG_RESULT", id: submit.id, result: "Accepted", accepted: true }, next);
    assert.equal(reports.length, 1);
    assert.equal((await listener({ type: "GET_LOG_STATUS" })).log, null);

    const retry = await listener(submit, next);
    await listener({ ...retry.binding, type: "LOG_RESULT", id: submit.id, result: "Wrong Answer" }, next);
    await listener({ ...submit, ...retry.binding, id: "retry" }, next);
    await listener({ ...retry.binding, type: "LOG_RESULT", id: "retry", result: "Accepted", accepted: true }, next);
    assert.equal(reports.length, 2);
    assert.match(reports[1].filename, /^Practice-merge-intervals-/);
    assert.match(reports[1].report, /^Merge Intervals\n[\s\S]*1\. Submission[^\n]*\nWrong Answer[\s\S]*def merge[\s\S]*2\. Submission[^\n]*\nAccepted/);
    assert.doesNotMatch(reports[1].report, /canAttendMeetings/);
  });
}

test("Auto log backdates only the start and discards a passing cleanup submission", async () => {
  const { listener, browser, storage, tab, messages } = practiceFixture({}, async () => { throw new Error("offline"); });
  storage.autoLog = true;
  const reports = [];
  browser.runtime.sendNativeMessage = async (_, request) => {
    reports.push(request);
    return { ok: true, filename: request.filename };
  };
  const firstEditAt = Date.parse("2026-12-01T12:00:00Z");
  const { binding } = await listener({ ...openingRun, firstEditAt }, tab);
  assert.equal(binding.started, firstEditAt);
  const submit = { ...openingRun, action: "Submission", id: "pass" };
  const accepted = { type: "LOG_RESULT", id: "pass", result: "Accepted", accepted: true };
  await listener({ ...submit, ...binding }, tab);
  await listener({ ...accepted, ...binding }, tab);
  assert.match(reports[0].report, /Started  2026-12-01T12:00:00.000Z/);
  assert.doesNotMatch(reports[0].report, /1\. Run.*2026-12-01T12:00:00.000Z/);
  const cleanup = await listener({ ...submit, firstEditAt: Date.now() - 1000 }, tab);
  await listener({ ...accepted, ...cleanup.binding }, tab);
  assert.equal(reports.length, 1);
  assert.equal(messages.at(-1).log, null);
  assert.equal((await listener({ type: "GET_LOG_STATUS" })).log, null);

  await listener({ type: "START_LOG", tabId: 7 });
  const manual = messages.at(-1).log;
  await listener({ ...submit, ...manual }, tab);
  await listener({ ...accepted, ...manual }, tab);
  assert.equal(reports.length, 2);
});

test("switching requires a verified page, enabled Auto log and a successful save", async () => {
  const { listener, browser, storage, tab, run, submit, reports, navigate } = problemSwitchFixture();
  await listener(run, tab);
  assert.equal((await listener(submit, tab)).ok, false);
  navigate();
  storage.autoLog = false;
  assert.equal((await listener(submit, tab)).ok, false);
  assert.equal(reports.length, 0);
  storage.autoLog = true;
  browser.runtime.sendNativeMessage = async () => ({ ok: false, error: "Disk full." });
  assert.equal((await listener(submit, tab)).ok, false);
  const { log } = await listener({ type: "GET_LOG_STATUS" });
  assert.equal(log.title, "Meeting Rooms");
  assert.equal(log.count, 1);
  assert.match(log.error, /Disk full/);
});

test("Auto log cannot replace a manually started log", async () => {
  const { listener, tab, submit, reports, navigate } = problemSwitchFixture();
  await listener({ type: "START_LOG", tabId: tab.tab.id });
  navigate();
  assert.equal((await listener(submit, tab)).ok, false);
  assert.equal(reports.length, 0);
  assert.equal((await listener({ type: "GET_LOG_STATUS" })).log.title, "Meeting Rooms");
});

test("Auto log checks the configured host and skips running or transitioning interviews", async () => {
  let sessionStatus;
  const { listener, storage, tab, messages } = practiceFixture({}, async (url) => {
    assert.equal(url, "http://127.0.0.1:8766/health");
    return { ok: true, status: 200, async json() {
      return { ok: true, protocolVersion: 1, hostVersion: "1", port: 8766, sessionStatus };
    } };
  });
  storage.hostPort = 8766;
  await listener({ type: "SAVE_AUTO_LOG", enabled: true });
  for (sessionStatus of ["running", "starting", "reconnecting", "stopping"]) {
    assert.equal((await listener(openingRun, tab)).ok, false);
  }
  assert.deepEqual(messages, []);
  sessionStatus = "stopped";
  assert.equal((await listener(openingRun, tab)).ok, true);
});

test("practice remains local across background suspension and exports ordered full snapshots", async () => {
  const session = {};
  const { listener, requests, messages, tab } = practiceFixture(session);
  const begin = { type: "START_LOG", tabId: 7 };
  assert.equal((await listener(begin, tab)).ok, false);
  assert.equal((await listener(begin)).ok, true);
  assert.equal((await listener(begin)).ok, false);
  assert.equal((await listener(start)).ok, false);
  await listener({ type: "GET_DECISIONS" }, { url: "moz-extension://test/popup/decisions.html" });
  await listener({ type: "CODE_UPDATE", payload: start.payload }, tab);
  await listener({ type: "TYPING_ACTIVITY" }, tab);
  assert.deepEqual(requests, []);
  assert.deepEqual(messages.map((m) => m.type), ["REQUEST_PAGE_STATE", "SET_TAB_LOG"]);
  const binding = messages[1].log;
  const run = {
    ...binding, id: "one", type: "LOG_ATTEMPT", action: "Run",
    language: "python", code: "# offscreen\n".repeat(150) + "return 0\n",
  };
  assert.equal((await listener(run, { tab: { id: 8 } })).ok, false);
  assert.equal((await listener({ ...run, problem: "elsewhere" }, tab)).ok, false);
  await Promise.all([
    listener(run, tab),
    listener({ ...run, id: "two", action: "Submission", code: "return 42" }, tab),
    listener({ ...binding, type: "LOG_RESULT", id: "one", result: "Passed 1 of 2 · Failed 1" }, tab),
  ]);
  const resumed = practiceFixture(session);
  assert.equal((await resumed.listener({ type: "GET_LOG_STATUS" })).log.count, 2);
  assert.equal((await resumed.listener({ type: "GET_TAB_LOG" }, tab)).log.started, binding.started);
  let report;
  resumed.browser.runtime.sendNativeMessage = async (name, request) => {
    assert.equal(name, "local.ai_interviewer");
    assert.equal(request.action, "save_practice");
    report = request.report;
    return { ok: true, filename: request.filename };
  };
  assert.equal((await resumed.listener({ type: "STOP_LOG" }, tab)).ok, false);
  const response = await resumed.listener({ type: "STOP_LOG" });
  assert.match(response.filename, /^Practice-two-sum-.*\.txt$/);
  assert.match(report, /^Two Sum\n/);
  assert.match(report, /1\. Run.*Passed 1 of 2 · Failed 1/s);
  assert.ok(report.includes(run.code));
  assert.match(report, /2\. Submission.*pending.*return 42/s);
  assert.equal(session.practiceLog, null);
  assert.equal((await resumed.listener(run, tab)).ok, false);
  assert.deepEqual(resumed.requests, []);
});

test("only an accepted submission saves once and includes the final result without an open popup", async () => {
  const session = {};
  const { listener, browser, tab, messages, requests } = practiceFixture(session);
  const reports = [];
  browser.runtime.sendNativeMessage = async (_, request) => {
    assert.equal(request.action, "save_practice");
    reports.push(request.report);
    return { ok: true, filename: request.filename };
  };
  await listener({ type: "START_LOG", tabId: 7 });
  const binding = messages[1].log;
  const attempt = (id, action) => listener({
    ...binding, type: "LOG_ATTEMPT", id, action, language: "python", code: "draft " + id,
  }, tab);
  const result = (id, accepted) => listener({
    ...binding, type: "LOG_RESULT", id, accepted, result: accepted ? "Accepted" : "Wrong Answer",
  }, tab);
  await attempt("first", "Run");
  await result("first", true); // Even a mislabelled result cannot stop a Run.
  await attempt("second", "Submission");
  await result("second", false);
  await attempt("final", "Submission");
  await result("second", true); // A stale result must not close the latest attempt.
  assert.equal(reports.length, 0);
  await Promise.all([result("final", true), result("final", true)]);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /3\. Submission[^\n]*\nAccepted[\s\S]*draft final/);
  assert.equal(session.practiceLog, null);
  assert.equal(messages.at(-1).type, "SET_TAB_LOG");
  assert.equal(messages.at(-1).log, null);
  assert.deepEqual(requests, []);
});

test("failed auto-save keeps the accepted submission and shows a manual retry", async () => {
  const { listener, browser, tab, messages } = practiceFixture();
  await listener({ type: "START_LOG", tabId: 7 });
  const binding = messages[1].log;
  await listener({ ...binding, type: "LOG_ATTEMPT", id: "final", action: "Submission",
    language: "python", code: "return 42" }, tab);
  browser.runtime.sendNativeMessage = async () => ({ ok: false, error: "Disk full." });
  await listener({ ...binding, type: "LOG_RESULT", id: "final", result: "Accepted", accepted: true }, tab);
  const { log } = await listener({ type: "GET_LOG_STATUS" });
  assert.match(log.error, /Disk full.*Stop to retry/);
  browser.runtime.sendNativeMessage = async (_, { report, filename }) => {
    assert.match(report, /Accepted[\s\S]*return 42/);
    assert.doesNotMatch(report, /Incomplete log/);
    return { ok: true, filename };
  };
  assert.equal((await listener({ type: "STOP_LOG" })).ok, true);
});

test("a missing or outdated native helper preserves the session for another Stop", async () => {
  const { listener, browser } = practiceFixture();
  await listener({ type: "START_LOG", tabId: 7 });
  browser.runtime.sendNativeMessage = async () => { throw new Error("missing helper"); };
  assert.equal((await listener({ type: "STOP_LOG" })).ok, false);
  browser.runtime.sendNativeMessage = async () => ({ ok: false, error: "Unknown launcher action." });
  assert.match((await listener({ type: "STOP_LOG" })).error, /native\/install.py/);
  assert.equal((await listener({ type: "GET_LOG_STATUS" })).log.title, "Two Sum");
  browser.runtime.sendNativeMessage = async (_, { filename }) => ({ ok: true, filename });
  assert.equal((await listener({ type: "STOP_LOG" })).ok, true);
});
