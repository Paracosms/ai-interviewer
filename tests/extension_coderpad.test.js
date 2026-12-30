// CoderPad bridge, content script and background binding. The socket frames
// below follow what the CoderPad sandbox sends for a Python 3 Run.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = (name) => fs.readFileSync(path.join(__dirname, "..", "extension", name), "utf8");
const SANDBOX = "https://app.coderpad.io/sandbox";
const tick = () => new Promise((resolve) => setImmediate(resolve));
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadBridge() {
  const messages = [];
  const listeners = {};
  const timeouts = new Map();
  let poll;
  let code = "print(1)\n";
  let languageId = "python";
  let onContent;
  let nextTimer = 1;

  class FakeWebSocket {
    constructor(url) { this.url = url; this.sent = []; this.handlers = {}; }
    send(data) { this.sent.push(data); }
    addEventListener(type, handler) { this.handlers[type] = handler; }
    receive(data) { this.handlers.message?.({ data }); }
    close() { this.handlers.close?.(); }
  }
  const node = { closest: () => ({}) };
  const window = {
    location: { origin: "https://app.coderpad.io" },
    WebSocket: FakeWebSocket,
    postMessage(message, origin) {
      assert.equal(origin, "https://app.coderpad.io");
      messages.push(plain(message));
    },
    addEventListener(type, handler) { listeners[type] = handler; },
    dispatchEvent(event) { listeners[event.type]?.(event); },
    editor: {
      getDomNode: () => node,
      getModel: () => ({ getValue: () => code, getLanguageId: () => languageId }),
      onDidChangeModelContent(handler) { onContent = handler; return { dispose() {} }; },
      onDidChangeModel: () => ({ dispose() {} }),
    },
  };
  vm.runInNewContext(source("coderpad_bridge.js"), {
    window, URL, Math, Date, JSON,
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    setInterval(handler) { poll = handler; },
    setTimeout(handler) { timeouts.set(nextTimer, handler); return nextTimer++; },
    clearTimeout(id) { timeouts.delete(id); },
  });
  const socket = new FakeWebSocket("wss://execute.coderpad.io/socket.io/?pad=ABC123&initialExecSettings="
    + encodeURIComponent(JSON.stringify({ language: "java" })) + "&EIO=4&transport=websocket");
  socket.send("40{\"token\":\"secret-token\"}");
  socket.send("42[\"env\",{\"language\":\"python3\",\"token\":\"secret-token\"}]");
  return {
    window, socket, messages, listeners, FakeWebSocket,
    poll: () => poll(),
    edit(next) { code = next; onContent({ isFlush: false }); },
    setLanguage(next) { languageId = next; },
    runTimers() { for (const [id, handler] of [...timeouts]) { timeouts.delete(id); handler(); } },
    run(ack, text = code) {
      socket.send(`42${ack}["execute",{"code":${JSON.stringify(text)},"language":"python3","token":"secret-token"}]`);
    },
    of: (type) => messages.filter((message) => message.type === type).map((message) => message.payload),
    lastEnd() { return this.of("RUN_END").at(-1); },
  };
}

const started = (id) => `42["started",{"id":"${id}","msg":"Guest ran 2 lines of Python 3:"}]`;
const output = (text) => `42["output",${JSON.stringify(text)}]`;
const finished = (id) => `42["finished",{"id":"${id}","elapsed":12}]`;

test("bridge ties a run's reply to the exact code that was sent", () => {
  const bridge = loadBridge();
  bridge.poll();
  bridge.run(0, "print('sent')\n");
  bridge.edit("print('edited while running')\n");
  bridge.socket.receive(started("s1"));
  bridge.socket.receive(output("sent\r\n"));
  bridge.socket.receive(finished("s1"));
  bridge.socket.receive("430[\"sent\\r\\n\"]");

  const [run] = bridge.of("RUN_START");
  assert.equal(run.code, "print('sent')\n");
  assert.deepEqual(bridge.lastEnd(), { runId: run.runId, status: "finished", output: "sent\r\n", note: "" });
  assert.equal(bridge.of("RUN_END").length, 1);
  const types = bridge.messages.map((message) => message.type);
  assert.ok(types.indexOf("EDITOR") < types.indexOf("RUN_START"));
});

test("bridge never forwards tokens and reports the pad and environment", () => {
  const bridge = loadBridge();
  bridge.run(0);
  bridge.socket.receive(started("s1"));
  bridge.socket.receive("430[\"ok\"]");
  assert.doesNotMatch(JSON.stringify(bridge.messages), /secret-token/);
  assert.deepEqual(bridge.of("PAD").at(-1), { padId: "ABC123", environment: "python3" });
  // A reconnect reuses the page's first URL and must not revert the environment.
  const again = new bridge.FakeWebSocket(bridge.socket.url);
  again.send("40{}");
  assert.equal(bridge.of("PAD").at(-1).environment, "python3");
});

test("bridge reports stopped, halted, disconnected and missing results", () => {
  const bridge = loadBridge();
  const cases = [
    ["stopped", "42[\"stopped\",null]", /was stopped/],
    ["stopped", "42[\"reset\",null]", /reset/],
    ["halted", "42[\"platformError\",{\"msg\":\"Stopped: CPU usage beyond threshold!\",\"reason\":\"CPU\"}]", /CPU/],
  ];
  cases.forEach(([status, frame, note], index) => {
    bridge.run(index);
    bridge.socket.receive(started("s" + index));
    bridge.socket.receive(output("partial\r\n"));
    bridge.socket.receive(frame);
    const end = bridge.lastEnd();
    assert.equal(end.status, status);
    assert.equal(end.output, "partial\r\n");
    assert.match(end.note, note);
  });

  bridge.run(3);
  bridge.socket.receive(started("s3"));
  bridge.socket.receive(finished("s3"));
  bridge.runTimers(); // The reply never came.
  assert.equal(bridge.lastEnd().status, "uncertain");
  bridge.socket.receive("433[\"late but complete\"]");
  assert.deepEqual([bridge.lastEnd().status, bridge.lastEnd().output], ["finished", "late but complete"]);

  bridge.run(5);
  bridge.socket.receive("42[\"platformError\",{\"msg\":\"Too many executions.\"}]"); // Never started.
  assert.deepEqual([bridge.lastEnd().status, bridge.lastEnd().note], ["halted", "Too many executions."]);

  bridge.run(4);
  bridge.socket.receive(started("s4"));
  bridge.socket.close();
  assert.equal(bridge.lastEnd().status, "uncertain");
  assert.match(bridge.lastEnd().note, /connection/i);
});

test("bridge flags runs from another tab on the same pad and keeps them apart", () => {
  const bridge = loadBridge();
  bridge.socket.receive(started("elsewhere"));
  assert.equal(bridge.of("RUN_UNMATCHED").length, 1);
  assert.equal(bridge.of("RUN_END").length, 0);

  bridge.run(0);
  bridge.socket.receive(started("mine"));
  bridge.socket.receive(started("theirs"));
  bridge.socket.receive(output("mixed"));
  bridge.socket.receive(finished("theirs"));
  assert.equal(bridge.of("RUN_END").length, 0);
  bridge.socket.receive("430[\"mine only\"]"); // The reply holds this run's output alone.
  assert.deepEqual([bridge.lastEnd().status, bridge.lastEnd().output], ["finished", "mine only"]);

  bridge.run(1);
  bridge.socket.receive(started("mine2"));
  bridge.socket.receive(started("theirs2"));
  bridge.socket.receive("42[\"stopped\",null]"); // Streamed output can't be trusted now.
  assert.equal(bridge.lastEnd().status, "uncertain");
});

test("bridge keeps the start and end of very long output", () => {
  const bridge = loadBridge();
  bridge.run(0);
  bridge.socket.receive(started("s"));
  bridge.socket.receive(output("A".repeat(15000)));
  bridge.socket.receive(output("B".repeat(15000) + "END"));
  bridge.socket.receive("42[\"platformError\",{\"msg\":\"Stopped: Program halted for excessive output!\"}]");
  const { output: text } = bridge.lastEnd();
  assert.ok(text.length < 20100 && text.startsWith("AAA") && text.endsWith("END"));
  assert.match(text, /truncated/);
});

test("bridge streams the whole editor and reports typing, not terminal reports", () => {
  const bridge = loadBridge();
  bridge.poll();
  const long = "x = 1\n".repeat(2000);
  bridge.edit(long);
  bridge.runTimers();
  assert.equal(bridge.of("EDITOR").at(-1).code, long);
  assert.equal(bridge.of("TYPING").length, 1);
  const count = bridge.of("TYPING").length;
  bridge.socket.send("42[\"input\",\"\\u001b[11;1R\"]");
  assert.equal(bridge.of("TYPING").length, count);

  let state;
  bridge.listeners["ai-interviewer-coderpad-state"] = (event) => { state = JSON.parse(event.detail); };
  bridge.window.dispatchEvent({ type: "ai-interviewer-coderpad-read" });
  assert.deepEqual(state, { code: long, language: "python", padId: "ABC123", environment: "python3" });
});

function loadContent({ href = SANDBOX, respond = () => ({ ok: true }) } = {}) {
  const sent = [];
  const listeners = {};
  const intervals = [];
  let runtimeListener;
  let timers = [];
  let bridgeState = { code: "print(1)\n", language: "python", padId: "ABC123", environment: "python3" };
  const window = {
    location: { href, origin: "https://app.coderpad.io" },
    addEventListener(type, handler) { listeners[type] = handler; },
    removeEventListener(type) { delete listeners[type]; },
    dispatchEvent(event) {
      if (event.type === "ai-interviewer-coderpad-read" && bridgeState) {
        listeners["ai-interviewer-coderpad-state"]?.({ detail: JSON.stringify(bridgeState) });
      }
    },
  };
  const browser = {
    runtime: {
      sendMessage(message) { sent.push(plain(message)); return Promise.resolve(respond(message)); },
      onMessage: { addListener(handler) { runtimeListener = handler; } },
    },
  };
  vm.runInNewContext(source("coderpad_content.js"), {
    browser, window, Date, JSON,
    Event: class { constructor(type) { this.type = type; } },
    setInterval(handler) { intervals.push(handler); },
    setTimeout(handler) { timers.push(handler); return timers.length; },
    clearTimeout(id) { if (id) timers[id - 1] = null; },
  });
  const emit = (type, payload) => listeners.message({
    source: window, data: { source: "ai-interviewer-coderpad-bridge", type, payload },
  });
  return {
    window, sent, emit, listeners,
    of: (type) => sent.filter((message) => message.type === type),
    message: (message) => runtimeListener(message),
    check: () => intervals.forEach((handler) => handler()),
    flush() { const due = timers; timers = []; due.forEach((handler) => handler?.()); },
    setBridge(next) { bridgeState = next; },
    async start(binding = { sessionId: "s1", padId: "ABC123", revision: 1 }) {
      await this.message({ type: "REQUEST_CODERPAD_STATE" });
      await this.message({ type: "SET_CODERPAD_BINDING", binding, code: "print(1)\n" });
      sent.length = 0;
    },
  };
}

test("content script sends nothing until this tab is bound", async () => {
  const content = loadContent();
  await tick();
  content.emit("PAD", { padId: "ABC123", environment: "python3" });
  content.emit("EDITOR", { code: "private = 1", language: "python" });
  content.emit("TYPING", {});
  content.emit("RUN_START", { runId: "r", code: "private = 1" });
  content.emit("RUN_END", { runId: "r", status: "finished", output: "1" });
  content.flush();
  content.check();
  assert.deepEqual(content.sent.map((message) => message.type), ["CODERPAD_HELLO"]);
});

test("content script numbers every revision and sends the run's code first", async () => {
  const content = loadContent();
  await content.start();
  content.emit("EDITOR", { code: "a = 1", language: "python" });
  content.emit("EDITOR", { code: "a = 12", language: "python" });
  content.emit("EDITOR", { code: "a = 123", language: "python" });
  content.flush(); // Rapid edits coalesce into the latest editor state.
  content.emit("EDITOR", { code: "a = 123", language: "python" });
  content.flush();
  content.emit("EDITOR", { code: "a = 1234", language: "python" });
  content.emit("RUN_START", { runId: "r1", code: "a = 1234" });
  content.emit("EDITOR", { code: "a = 5", language: "python" });
  content.flush();
  content.emit("RUN_END", { runId: "r1", status: "finished", output: "ok", note: "" });
  content.emit("RUN_END", { runId: "earlier", status: "finished", output: "not ours" });

  assert.deepEqual(content.sent.map((m) => [m.type, m.revision ?? m.phase, m.code ?? m.output]), [
    ["CODERPAD_CODE", 2, "a = 123"],
    ["CODERPAD_CODE", 3, "a = 1234"],
    ["CODERPAD_RUN", 3, "a = 1234"],
    ["CODERPAD_CODE", 4, "a = 5"],
    ["CODERPAD_RUN", "finished", "ok"],
  ]);
});

test("edits made while the interview starts are not lost", async () => {
  const content = loadContent();
  await content.message({ type: "REQUEST_CODERPAD_STATE" }); // Code sent with Start.
  content.emit("EDITOR", { code: "typed during startup", language: "python" });
  content.flush();
  content.setBridge({ code: "typed during startup", language: "python", padId: "ABC123", environment: "python3" });
  await content.message({ type: "REQUEST_CODERPAD_STATE" }); // The open popup refreshing.
  await content.message({ type: "SET_CODERPAD_BINDING", code: "print(1)\n",
    binding: { sessionId: "s1", padId: "ABC123", revision: 1 } });
  const [update] = content.of("CODERPAD_CODE");
  assert.deepEqual([update.code, update.revision], ["typed during startup", 2]);
});

test("content script pauses away from the selected pad and resumes on it", async () => {
  const content = loadContent();
  await content.start();
  const paused = () => content.of("CODERPAD_SYNC").at(-1);
  const assertSilent = () => {
    content.sent.length = 0;
    content.emit("EDITOR", { code: "elsewhere", language: "python" });
    content.emit("TYPING", {});
    content.emit("RUN_START", { runId: "x", code: "elsewhere" });
    content.flush();
    assert.deepEqual(content.sent, []);
  };

  content.window.location.href = "https://app.coderpad.io/MRYN9FD3"; // An interview pad.
  content.check();
  assert.deepEqual([paused().paused, paused().left], [true, true]);
  assertSilent();
  content.window.location.href = SANDBOX;
  content.check();
  assert.equal(paused().paused, false);
  assert.equal(content.of("CODERPAD_CODE").at(-1).code, "elsewhere");

  content.emit("PAD", { padId: "OTHER999", environment: "python3" });
  assert.match(paused().reason, /different sandbox/);
  assertSilent();
  content.emit("PAD", { padId: "ABC123", environment: "java" });
  assert.match(paused().reason, /Python 3/);
  assertSilent();
  content.emit("PAD", { padId: "ABC123", environment: "python3" });
  assert.equal(paused().paused, false);
});

test("content script keeps a run's result while the pad is paused", async () => {
  const content = loadContent();
  await content.start();
  content.emit("RUN_START", { runId: "r1", code: "print(1)\n" });
  content.emit("PAD", { padId: "ABC123", environment: "java" });
  content.emit("RUN_END", { runId: "r1", status: "finished", output: "1" });
  assert.equal(content.of("CODERPAD_RUN").at(-1).output, "1");
});

test("content script reports a reload and restores the binding afterwards", async () => {
  const content = loadContent();
  await content.start();
  content.listeners.pagehide();
  assert.deepEqual([content.sent.at(-1).type, content.sent.at(-1).left], ["CODERPAD_SYNC", true]);

  const reloaded = loadContent({
    respond: (message) => (message.type === "CODERPAD_HELLO"
      ? { ok: true, binding: { sessionId: "s1", padId: "ABC123", revision: 7 } } : { ok: true }),
  });
  await tick();
  assert.match(reloaded.of("CODERPAD_SYNC")[0].reason, /reconnect/); // Pad not confirmed yet.
  assert.equal(reloaded.of("CODERPAD_CODE").length, 0);
  reloaded.emit("EDITOR", { code: "after reload", language: "python" });
  reloaded.flush();
  assert.equal(reloaded.of("CODERPAD_CODE").length, 0);
  reloaded.emit("PAD", { padId: "ABC123", environment: "python3" });
  assert.equal(reloaded.of("CODERPAD_SYNC").at(-1).paused, false);
  assert.equal(reloaded.of("CODERPAD_CODE").at(-1).revision, 8);
});

test("content script stops when the session ends", async () => {
  const content = loadContent({ respond: () => ({ ok: false, unbound: true }) });
  await content.start();
  content.emit("EDITOR", { code: "one", language: "python" });
  content.flush();
  await tick();
  content.sent.length = 0;
  content.emit("EDITOR", { code: "two", language: "python" });
  content.emit("TYPING", {});
  content.flush();
  content.check();
  assert.deepEqual(content.sent, []);
});

test("content script refuses to start outside a ready Python 3 sandbox", async () => {
  const state = async (content) => (await content.message({ type: "REQUEST_CODERPAD_STATE" })).state;
  const ready = await state(loadContent());
  assert.deepEqual([ready.ready, ready.padId, ready.code], [true, "ABC123", "print(1)\n"]);
  const java = loadContent();
  java.setBridge({ code: "class A {}", language: "java", padId: "ABC123", environment: "java" });
  assert.match((await state(java)).error, /Python 3/);
  assert.match((await state(loadContent({ href: "https://app.coderpad.io/MRYN9FD3" }))).error, /sandbox/);
  const stale = loadContent();
  stale.setBridge(null);
  assert.match((await state(stale)).error, /Reload/);
});

function loadBackground({ session = {}, respond = () => ({ ok: true }), hostVersion = "1" } = {}) {
  const requests = [];
  const tabMessages = [];
  const badges = [];
  let listener;
  let onRemoved;
  const browser = {
    storage: {
      session: {
        async get(key) { return { [key]: session[key] }; },
        async set(values) { Object.assign(session, plain(values)); },
      },
      local: { async get() { return {}; }, async set() {} },
    },
    action: { setBadgeText: ({ text }) => badges.push(text) },
    runtime: {
      getURL: (name) => "moz-extension://test/" + name,
      onMessage: { addListener(handler) { listener = handler; } },
    },
    tabs: {
      onRemoved: { addListener(handler) { onRemoved = handler; } },
      async sendMessage(tabId, message) {
        tabMessages.push({ tabId, ...plain(message) });
        if (message.type === "REQUEST_CODERPAD_STATE") {
          return { state: { ready: true, pageUrl: SANDBOX, padId: "ABC123", code: "start" } };
        }
        return { ok: true };
      },
    },
  };
  const fetch = async (url, options) => {
    const request = { path: url.replace("http://127.0.0.1:8765", ""), body: options.body && JSON.parse(options.body) };
    requests.push(request);
    const reply = respond(request);
    if (reply === "offline") throw new Error("refused");
    const body = request.path === "/health"
      ? { ok: true, protocolVersion: 1, hostVersion, port: 8765, sessionStatus: "stopped" }
      : { sessionId: "session-1", ...reply };
    return { ok: !reply.httpStatus, status: reply.httpStatus || 200, json: async () => body };
  };
  vm.runInNewContext(["practice_log.js", "coderpad_session.js", "background.js"].map(source).join("\n"), {
    browser, fetch, AbortController, clearTimeout, console,
    setTimeout: (...args) => setTimeout(...args).unref(),
  });
  const popup = { url: "moz-extension://test/popup/popup.html" };
  const bound = { tab: { id: 7 }, url: SANDBOX };
  return {
    requests, tabMessages, badges, session, popup, bound,
    send: (message, sender = bound) => listener(message, sender),
    remove: async (tabId) => { await onRemoved(tabId); },
    start: (extra = {}) => listener({ type: "START_INTERVIEW", tabId: 7,
      payload: { site: "coderpad", problemText: "## Two Sum\nReturn indices of two numbers.", voice: "Kore",
        ...extra } }, popup),
    paths: () => requests.map((request) => request.path),
  };
}

test("starting binds only the selected sandbox tab to the new session", async () => {
  const background = loadBackground();
  assert.equal((await background.start()).ok, true);
  const start = background.requests.find((request) => request.path === "/session/start").body;
  assert.equal(start.problemTitle, "Two Sum");
  assert.equal(start.language, "python3");
  assert.equal(start.pageUrl, SANDBOX);
  assert.deepEqual(background.tabMessages.at(-1), {
    tabId: 7, type: "SET_CODERPAD_BINDING", binding: { sessionId: "session-1", padId: "ABC123", revision: 1 },
    code: "start",
  });
  assert.equal(background.session.coderpadBinding.tabId, 7);

  background.requests.length = 0;
  const other = { tab: { id: 8 }, url: SANDBOX };
  for (const message of [
    { type: "CODERPAD_CODE", code: "other tab", revision: 2, pageUrl: SANDBOX },
    { type: "CODERPAD_RUN", phase: "started", runId: "r", code: "x", revision: 2 },
    { type: "CODERPAD_TYPING" }, { type: "CODERPAD_SYNC", paused: true },
  ]) assert.equal((await background.send(message, other)).unbound, true);
  assert.equal((await background.send({ type: "CODERPAD_HELLO" }, other)).binding, null);
  // LeetCode and NeetCode tabs stay out of a sandbox session too.
  const leetcode = { tab: { id: 9 }, url: "https://leetcode.com/problems/two-sum/" };
  await background.send({ type: "CODE_UPDATE", payload: { pageUrl: leetcode.url, code: "x", language: "python" } }, leetcode);
  await background.send({ type: "TYPING_ACTIVITY" }, leetcode);
  assert.deepEqual(background.requests, []);
});

test("the binding survives background suspension and relays events in order", async () => {
  const first = loadBackground();
  await first.start();
  await first.send({ type: "CODERPAD_CODE", code: "a", revision: 2, pageUrl: SANDBOX });
  const resumed = loadBackground({ session: first.session });
  const hello = await resumed.send({ type: "CODERPAD_HELLO" });
  assert.deepEqual(plain(hello.binding), { sessionId: "session-1", padId: "ABC123", revision: 2 });
  await Promise.all([
    resumed.send({ type: "CODERPAD_CODE", code: "b", revision: 3, pageUrl: SANDBOX }),
    resumed.send({ type: "CODERPAD_RUN", phase: "started", runId: "r", code: "b", revision: 3 }),
    resumed.send({ type: "CODERPAD_RUN", phase: "finished", runId: "r", status: "finished", output: "1", note: "" }),
    resumed.send({ type: "CODERPAD_TYPING" }),
  ]);
  assert.deepEqual(resumed.paths(), ["/session/code", "/session/run", "/session/run", "/session/activity"]);
  assert.ok(resumed.requests.every((request) => request.body.sessionId === "session-1"));
  assert.equal(resumed.requests[0].body.codeSourceId, "coderpad");
});

test("the badge flags pauses and unmatched runs", async () => {
  const background = loadBackground({
    respond: (request) => (request.path === "/session/run"
      ? { ok: true, result: "applied", status: request.body.status } : { ok: true }),
  });
  await background.start();
  await background.send({ type: "CODERPAD_SYNC", paused: true, reason: "x" });
  assert.equal(background.badges.at(-1), "!");
  await background.send({ type: "CODERPAD_SYNC", paused: false });
  assert.equal(background.badges.at(-1), "");
  await background.send({ type: "CODERPAD_RUN", phase: "finished", runId: "r", status: "uncertain", output: "" });
  assert.equal(background.badges.at(-1), "!");
  await background.send({ type: "CODERPAD_SYNC", paused: false });
  assert.equal(background.badges.at(-1), "!"); // Still unmatched after sync resumes.
  await background.send({ type: "CODERPAD_RUN", phase: "finished", runId: "s", status: "finished", output: "" });
  assert.equal(background.badges.at(-1), "");
});

for (const [name, reply] of [
  ["the host reports the session ended", { httpStatus: 409, code: "session_ended" }],
  ["the host is gone", "offline"],
]) {
  test(`observation stops when ${name}`, async () => {
    let over = false;
    const background = loadBackground({ respond: () => (over ? reply : { ok: true }) });
    await background.start();
    over = true;
    assert.equal((await background.send({ type: "CODERPAD_CODE", code: "a", revision: 2, pageUrl: SANDBOX })).unbound, true);
    assert.equal(background.session.coderpadBinding, null);
    assert.deepEqual(background.tabMessages.at(-1), { tabId: 7, type: "SET_CODERPAD_BINDING", binding: null });
  });
}

test("a heartbeat stops observing a finished session and Stop unbinds first", async () => {
  let status = { ok: true, running: true, sessionId: "session-1" };
  const background = loadBackground({
    respond: (request) => (request.path === "/session/status" ? status : { ok: true }),
  });
  await background.start();
  assert.equal((await background.send({ type: "CODERPAD_HEARTBEAT" })).ok, true);
  status = { ok: true, running: false, sessionId: null };
  assert.equal((await background.send({ type: "CODERPAD_HEARTBEAT" })).unbound, true);

  const again = loadBackground();
  await again.start();
  again.requests.length = 0;
  await again.send({ type: "STOP_INTERVIEW" }, again.popup);
  assert.equal(again.session.coderpadBinding, null);
  assert.deepEqual(again.paths(), ["/session/stop"]);
  assert.equal((await again.send({ type: "CODERPAD_CODE", code: "late", revision: 3 })).unbound, true);
});

test("closing the selected tab pauses the session for good", async () => {
  const background = loadBackground();
  await background.start();
  background.requests.length = 0;
  await background.remove(8);
  assert.deepEqual(background.requests, []);
  await background.remove(7);
  const [sync] = background.requests;
  assert.deepEqual([sync.path, sync.body.paused, sync.body.left], ["/session/sync", true, true]);
  assert.equal(background.session.coderpadBinding, null);
  assert.equal(background.badges.at(-1), "!");
});

test("the pasted problem survives closing the popup and only the popup may use it", async () => {
  const background = loadBackground();
  await background.send({ type: "SAVE_CODERPAD_PROBLEM", text: "Reverse a list." }, background.popup);
  assert.equal((await background.send({ type: "GET_CODERPAD_PROBLEM" }, background.popup)).text, "Reverse a list.");
  assert.equal((await background.send({ type: "GET_CODERPAD_PROBLEM" }, background.bound)).ok, false);
});

const startBody = (background) => background.requests.find((request) => request.path === "/session/start")?.body;

test("instructions go to the host as their own field and a blank box adds nothing", async () => {
  const briefed = loadBackground({ hostVersion: "0.1.4" });
  assert.equal((await briefed.start({ interviewInstructions: "  Ask a follow-up.\n" })).ok, true);
  assert.equal(startBody(briefed).interviewInstructions, "Ask a follow-up.");
  assert.equal(startBody(briefed).problemText, "## Two Sum\nReturn indices of two numbers.");

  const blank = loadBackground();
  await blank.start();
  const spaces = loadBackground({ hostVersion: "0.1.3" }); // Older hosts still serve blank mocks.
  assert.equal((await spaces.start({ interviewInstructions: " \n " })).ok, true);
  assert.deepEqual(startBody(spaces), startBody(blank));
  assert.equal("interviewInstructions" in startBody(blank), false);
});

test("an older host is not allowed to drop instructions silently", async () => {
  const background = loadBackground({ hostVersion: "0.1.3" });
  const response = await background.start({ interviewInstructions: "Ask a follow-up." });
  assert.equal(response.ok, false);
  assert.match(response.error, /Restart the local host/);
  assert.deepEqual(background.paths(), ["/health"]);
});

test("the instructions draft outlives the popup, is popup-only and is cleared by Stop", async () => {
  const background = loadBackground();
  const save = { type: "SAVE_CODERPAD_INSTRUCTIONS", text: "Private follow-up." };
  const read = async () => (await background.send({ type: "GET_CODERPAD_INSTRUCTIONS" }, background.popup)).text;
  await background.send({ type: "SAVE_CODERPAD_PROBLEM", text: "Reverse a list." }, background.popup);
  await background.send(save, background.popup);
  assert.equal(await read(), "Private follow-up.");
  assert.equal((await background.send(save, background.bound)).ok, false);
  assert.equal((await background.send({ type: "GET_CODERPAD_INSTRUCTIONS" }, background.bound)).ok, false);

  await background.start();
  assert.equal(await read(), "Private follow-up."); // Kept while the interview runs.
  await background.send({ type: "STOP_INTERVIEW" }, background.popup);
  assert.equal(await read(), "");
  assert.equal(background.session.coderpadProblem, "Reverse a list.");
});
