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
          return { [key]: storage[key] };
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
  const source = ["practice_log.js", "background.js"].map((name) =>
    fs.readFileSync(path.join(__dirname, "..", "extension", name), "utf8")).join("\n");
  vm.runInNewContext(source, {
    browser,
    fetch,
    AbortController,
    Blob,
    URL,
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

function practiceFixture(session = {}) {
  const background = loadBackground(null, session);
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
  resumed.browser.downloads = { async download({ url }) { report = await (await fetch(url)).text(); } };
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

test("failed log download preserves the session for another Stop", async () => {
  const { listener, browser } = practiceFixture();
  await listener({ type: "START_LOG", tabId: 7 });
  browser.downloads = { async download() { throw new Error("download blocked"); } };
  assert.equal((await listener({ type: "STOP_LOG" })).ok, false);
  assert.equal((await listener({ type: "GET_LOG_STATUS" })).log.title, "Two Sum");
  browser.downloads.download = async () => 1;
  assert.equal((await listener({ type: "STOP_LOG" })).ok, true);
});
