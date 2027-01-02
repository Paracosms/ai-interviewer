const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function practicePage(neet = false, { manual = true, sendMessage = () => {}, now = Date.now } = {}) {
  const origin = neet ? "https://neetcode.io" : "https://leetcode.com";
  const problem = origin + "/problems/two-sum";
  const messages = [];
  let code = "pass";
  let observe;
  let storageChanged;
  const listeners = new Map();
  const requests = [];
  const responses = new Map();
  class FakeXHR extends EventTarget {
    open(method, url) { this.url = url; }
    send() {
      requests.push(this.url);
      this.responseText = JSON.stringify(responses.get(this.url));
      this.dispatchEvent(new Event("load"));
    }
  }
  const model = {
    getValue: () => code,
    getLanguageId: () => "python",
    isAttachedToEditor: () => true,
  };
  const window = {
    location: { href: problem + "/question", origin, pathname: "/problems/two-sum/question" },
    XMLHttpRequest: FakeXHR,
    async fetch(url) {
      requests.push(url);
      return Response.json(responses.get(url));
    },
    monaco: { editor: { getModels: () => [model] } },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    dispatchEvent(event) { listeners.get(event.type)?.(event); },
    postMessage() {},
  };
  const context = vm.createContext({
    window, crypto, Event, CustomEvent, URL, Date: { now },
    browser: {
      runtime: { async sendMessage(message) { messages.push(message); return sendMessage(message); } },
      storage: { local: {
        async get() { return {}; },
        onChanged: { addListener(listener) { storageChanged = listener; } },
      } },
    },
    document: {
      body: {},
      createTreeWalker(element) {
        const nodes = [{ parentElement: element, nodeValue: element.textContent }];
        return { nextNode: () => nodes.shift() };
      },
    },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observe = this.callback; }
      disconnect() { observe = null; }
    },
    setInterval() {}, setTimeout() {}, clearTimeout() {},
  });
  for (const file of neet ? ["practice_capture.js"] : ["leetcode_results.js", "page_bridge.js", "practice_capture.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "extension", file), "utf8"), context);
  }
  const capture = vm.runInContext("practiceCapture", context);
  capture.setLog(manual ? { started: 123, problem } : null, () => ({ code, language: "python" }));
  return {
    messages, window, capture, requests, responses, problem,
    setAutoLog(enabled) { storageChanged({ autoLog: { newValue: enabled } }); },
    xhr(url, response, body) {
      responses.set(url, response);
      const request = new window.XMLHttpRequest();
      request.open(body ? "POST" : "GET", url);
      request.send(JSON.stringify(body));
    },
    edit(value) { code = value; },
    click(label, isTrusted = true) {
      const target = { closest() { return this; }, getAttribute: () => null, textContent: label };
      window.dispatchEvent({ type: "click", target, isTrusted });
    },
    result(status, count, markers = [], visible = "") {
      const panel = {
        nodeType: 1, isConnected: true,
        textContent: status + " " + count + markers.map((_, i) => i + 1).join(""),
        innerText: visible,
        closest: (selector) => selector === "app-output-tab" ? panel : null,
        querySelector: (selector) => neet && selector === ".test-case-count" ? { textContent: count } : null,
        querySelectorAll(selector) {
          if (selector.startsWith("span")) return [{ textContent: status }];
          if (selector.startsWith(".test-case-icon")) return markers.map((passed) => ({
            classList: { contains: () => passed },
          }));
          return markers.map((passed, index) => ({
            textContent: "Case " + (index + 1),
            querySelectorAll: () => [],
            getAttribute: () => passed ? "bg-green-s" : "bg-red-s",
          }));
        },
      };
      const anchor = {
        ...panel, parentElement: panel, textContent: status, innerText: status, querySelectorAll: () => [],
      };
      observe([{ addedNodes: [neet ? panel : anchor] }]);
    },
  };
}

test("Auto log remembers only the first edit until binding, navigation or disable", () => {
  let now = 10000;
  const page = practicePage(false, { manual: false, now: () => now });
  const edit = () => page.window.dispatchEvent(new Event("ai-interviewer-editor-change"));
  page.setAutoLog(true);
  edit();
  now += 5000;
  edit();
  assert.equal(page.messages.length, 0);
  page.click("Run");
  assert.equal(page.messages[0].firstEditAt, 10000);
  page.capture.setLog({ problem: page.problem, started: 10000, automatic: true });
  edit();
  page.capture.setLog(null);
  page.click("Submit");
  assert.equal(page.messages[1].firstEditAt, undefined);
  edit();
  page.window.location.href = "https://leetcode.com/problems/merge-intervals/";
  page.capture.resetEdits();
  page.window.location.href = page.problem;
  page.click("Run");
  assert.equal(page.messages[2].firstEditAt, undefined);
  edit();
  page.setAutoLog(false);
  page.setAutoLog(true);
  page.click("Run");
  assert.equal(page.messages[3].firstEditAt, undefined);
});

test("Auto log captures the first Run and buffers its judge result until the tab is bound", async () => {
  let approve;
  const approval = new Promise((resolve) => { approve = resolve; });
  const page = practicePage(false, {
    manual: false,
    sendMessage: (message) => message.type === "LOG_ATTEMPT" ? approval : undefined,
  });
  page.click("Run");
  assert.equal(page.messages.length, 0);
  page.setAutoLog(true);
  page.click("Run", false);
  assert.equal(page.messages.length, 0);

  page.edit("print(42)\n# full editor");
  page.click("Run");
  page.edit("next draft");
  const [attempt] = page.messages;
  assert.equal(attempt.type, "LOG_ATTEMPT");
  assert.equal(attempt.code, "print(42)\n# full editor");
  assert.equal(attempt.started, undefined);
  page.xhr("/problems/two-sum/interpret_solution/", { interpret_id: "first" }, {});
  page.xhr("/submissions/detail/first/check/", {
    status_msg: "Wrong Answer", total_correct: 0, total_testcases: 1,
  });
  assert.equal(page.messages.length, 1);

  const binding = { started: 456, problem: page.problem };
  page.capture.setLog(binding);
  approve({ ok: true, binding });
  await new Promise(setImmediate);
  assert.equal(page.messages[1].id, attempt.id);
  assert.equal(page.messages[1].started, binding.started);
  assert.match(page.messages[1].result, /Wrong Answer\nPassed 0 of 1 · Failed 1/);
  page.result("Wrong Answer", "", [false]);
  await new Promise(setImmediate);
  assert.match(page.messages.at(-1).result, /Failed cases  1/);

  page.setAutoLog(false);
  page.click("Run");
  assert.equal(page.messages.at(-1).started, binding.started);
  const count = page.messages.length;
  page.capture.setLog(null);
  page.click("Run");
  assert.equal(page.messages.length, count);
});

test("Auto log keeps the new NeetCode result observer while replacing the old problem binding", async () => {
  const problem = "https://neetcode.io/problems/merge-intervals";
  const binding = { started: 456, problem, automatic: true };
  const page = practicePage(true, { manual: false, sendMessage: () => ({ binding }) });
  page.setAutoLog(true);
  page.capture.setLog({ started: 123, problem: page.problem, automatic: true },
    () => ({ code: "def merge()", language: "python" }));
  page.window.location.href = problem + "/question";
  page.click("Run", false);
  assert.equal(page.messages.length, 0);
  page.click("Submit");
  const [attempt] = page.messages;
  assert.equal(attempt.problem, problem);
  assert.equal(attempt.started, undefined);
  assert.equal(attempt.code, "def merge()");
  page.capture.setLog(null);
  page.result("Wrong Answer", "Passed test cases: 1 / 2");
  page.capture.setLog(binding);
  await new Promise(setImmediate);
  assert.equal(page.messages[1].started, binding.started);
  assert.equal(page.messages[1].id, attempt.id);
  page.result("Wrong Answer", "Passed test cases: 2 / 3");
  await new Promise(setImmediate);
  assert.match(page.messages.at(-1).result, /Passed 2 of 3/);
});

test("LeetCode captures the exact editor before debounce, keeps repeated attempts and matches result IDs", () => {
  const page = practicePage();
  const code = "def answer():\n    return 42\n" + "# offscreen\n".repeat(5000);
  page.edit(code);
  page.click("Run");
  page.edit("new draft");
  page.result("Wrong Answer", "", [true, false, true]);
  page.click("Run");
  page.result("Wrong Answer", "", [true, false, true]);
  page.click("Submit");
  page.window.location.href += "/submissions/42";
  page.result("Accepted", "57 / 57 testcases passed");
  const [first, result, second, repeated, submission, accepted] = page.messages;
  assert.equal(first.code, code);
  assert.equal(second.code, "new draft");
  assert.equal(result.id, first.id);
  assert.notEqual(first.id, second.id);
  assert.equal(repeated.id, second.id);
  assert.match(result.result, /Passed 2 of 3 · Failed 1\nPassed cases  1, 3\nFailed cases  2/);
  assert.equal(submission.action, "Submission");
  assert.equal(accepted.id, submission.id);
  assert.equal(accepted.accepted, true);
  assert.match(accepted.result, /Passed 57 of 57 · Failed 0/);
});

test("LeetCode only signals auto-stop on a successful submission", () => {
  const page = practicePage();
  page.click("Run");
  page.xhr("/problems/two-sum/interpret_solution/", { interpret_id: "r1" }, {});
  page.xhr("/submissions/detail/r1/check/", {
    state: "SUCCESS", status_msg: "Accepted", total_correct: 3, total_testcases: 3,
  });
  assert.equal(page.messages.at(-1).accepted, false);
  page.click("Submit");
  page.xhr("/problems/two-sum/submit/", { submission_id: 42 }, {});
  page.xhr("/submissions/detail/42/check/", { state: "PENDING" });
  assert.equal(page.messages.at(-1).type, "LOG_ATTEMPT");
  page.xhr("/submissions/detail/42/check/", { state: "SUCCESS", status_msg: "Accepted" });
  assert.equal(page.messages.at(-1).accepted, true);
});

test("NeetCode keeps successful runs open and recognizes accepted and totals-only submissions", () => {
  const page = practicePage(true);
  page.click("Run");
  page.result("Accepted", "Passed test cases: 3 / 3", [true, true, true]);
  assert.equal(page.messages.at(-1).accepted, false);
  for (const [status, count, accepted] of [
    ["Wrong Answer", "1 / 2", false], ["Accepted", "1 / 2", false],
    ["Runtime Error", "0 / 0", false], ["", "130 / 130", true], ["Accepted", "2 / 2", true],
  ]) {
    page.click("Submit");
    page.result(status, "Passed test cases: " + count);
    assert.equal(page.messages.at(-1).accepted, accepted);
  }
});

test("judge comparisons preserve all three failing inputs even when LeetCode displays totals only", () => {
  const page = practicePage();
  const send = page.window.XMLHttpRequest.prototype.send;
  page.click("Run");
  page.xhr("/problems/two-sum/interpret_solution/", { interpret_id: "run_123" }, {
    data_input: '["tea","eat"]\n[""]\n["a"]\n',
  });
  page.xhr("/submissions/detail/another/check/", { status_msg: "Accepted" });
  page.xhr("/submissions/detail/run_123/check/", { state: "PENDING" });
  assert.equal(page.messages.length, 1);
  page.xhr("/submissions/detail/run_123/check/", {
    state: "SUCCESS", status_msg: "Wrong Answer", total_correct: 0, total_testcases: 3,
    compare_result: "000", code_answer: ["[0]", "[1]", "[2]"],
    expected_code_answer: ['[["tea","eat"]]', '[[""]]', '[["a"]]'],
  });
  page.result("Wrong Answer", "0 / 3 testcases passed");
  const { result } = page.messages.at(-1);
  assert.ok(result.includes("Passed 0 of 3 · Failed 3\nFailed cases  1, 2, 3"));
  assert.ok(result.includes('Case 2 · Failed\nInput  [""]\nOutput  [1]\nExpected  [[""]]'));
  assert.ok(result.includes('Case 3 · Failed\nInput  ["a"]'));
  assert.equal(page.window.XMLHttpRequest.prototype.send, send);
  assert.equal(page.requests.length, 4);
});

test("a failed submission captures the judge's counterexample and leaves the page response readable", async () => {
  const page = practicePage();
  const fetch = page.window.fetch;
  page.click("Submit");
  const start = "/problems/two-sum/submit/";
  const check = "/submissions/detail/193/check/";
  page.responses.set(start, { submission_id: 193 });
  page.responses.set(check, {
    state: "SUCCESS", status_msg: "Wrong Answer", total_correct: 9, total_testcases: 130,
    last_testcase: "[2,7]\n9", code_output: "[]", expected_output: "[0,1]",
  });
  assert.equal((await (await page.window.fetch(start)).json()).submission_id, 193);
  assert.equal((await (await page.window.fetch(check)).json()).code_output, "[]");
  assert.equal(page.messages.at(-1).accepted, false);
  assert.ok(page.messages.at(-1).result.includes("Last executed input  [2,7]\n9\nOutput  []\nExpected  [0,1]"));
  assert.equal(page.window.fetch, fetch);
  assert.deepEqual(page.requests, [start, check]);
});

test("runtime errors include the last executed input without assuming later cases were tested", () => {
  const page = practicePage();
  page.click("Run");
  page.xhr("/problems/two-sum/interpret_solution/", { interpret_id: "r1" }, { data_input: "1\n2\n3" });
  page.xhr("/submissions/detail/r1/check/", {
    status_msg: "Runtime Error", last_testcase: "1", runtime_error: "TypeError: unhashable type: 'list'",
  });
  const { result } = page.messages.at(-1);
  assert.ok(result.includes("Last executed input  1\nError  TypeError: unhashable type: 'list'"));
  assert.ok(!result.includes("Failed cases"));
});

test("visible failure details survive a second totals-only update", () => {
  const page = practicePage();
  page.click("Run");
  page.result("Wrong Answer", "", [], "Wrong Answer\nInput\n[4,3]\nOutput\n[]\nExpected\n[1,0]");
  page.result("Wrong Answer", "0 / 3 testcases passed");
  const { result } = page.messages.at(-1);
  assert.ok(result.includes("Passed 0 of 3 · 3 failed or not evaluated"));
  assert.ok(result.includes("Input\n[4,3]\nOutput\n[]\nExpected\n[1,0]"));
});

test("mixed run comparisons preserve multi-argument input boundaries and only detail failures", () => {
  const page = practicePage();
  page.click("Run");
  page.xhr("/problems/two-sum/interpret_solution/", { interpret_id: "mix" }, {
    data_input: "[1,2]\n3\n[9,7]\n16\n",
  });
  page.xhr("/submissions/detail/mix/check/", {
    status_msg: "Wrong Answer", compare_result: [true, false], code_answer: ["[1,0]", "[]"],
    expected_code_answer: ["[0,1]", "[0,1]"],
  });
  const { result } = page.messages.at(-1);
  assert.ok(result.includes("Passed cases  1\nFailed cases  2"));
  assert.ok(result.includes("Input  [9,7]\n16\nOutput  []\nExpected  [0,1]"));
  assert.ok(!result.includes("[1,2]"));
});

test("NeetCode reads run markers, aggregate totals and errors without guessing hidden failures", () => {
  const page = practicePage(true);
  page.click("Run");
  page.result("Accepted", "Passed test cases: 1 / 2", [true, false]);
  assert.match(page.messages.at(-1).result, /Passed 1 of 2 · Failed 1/);
  page.click("Submit");
  page.result("Wrong Answer", "Passed test cases: 4 / 20");
  assert.match(page.messages.at(-1).result, /Passed 4 of 20 · 16 failed or not evaluated/);
  page.click("Submit");
  page.result("Compilation Error", "");
  assert.match(page.messages.at(-1).result, /Compilation Error\nPassed and failed counts unavailable/);
});

test("shortcut-generated clicks, unrelated buttons, other problems and stopped sessions are ignored", () => {
  const page = practicePage();
  page.window.dispatchEvent({ type: "keydown", key: "Enter", ctrlKey: true, target: { closest: () => null } });
  page.click("Submit", false);
  page.click("Reset");
  page.window.location.href = "https://leetcode.com/problems/another/";
  page.click("Run");
  page.capture.setLog(null);
  page.window.location.href = "https://leetcode.com/problems/two-sum/";
  page.click("Submit");
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].action, "Submission");
});
