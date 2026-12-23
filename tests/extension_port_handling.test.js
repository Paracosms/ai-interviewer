const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadBackground(fetchImpl = null) {
  const listeners = [];
  const storage = {};
  const requests = [];
  const browser = {
    storage: {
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
  const source = fs.readFileSync(
    path.join(__dirname, "..", "extension", "background.js"),
    "utf8",
  );
  vm.runInNewContext(source, {
    browser,
    fetch,
    AbortController,
    clearTimeout,
    setTimeout,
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
