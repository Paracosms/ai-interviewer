const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function practicePage(neet = false) {
  const origin = neet ? "https://neetcode.io" : "https://leetcode.com";
  const problem = origin + "/problems/two-sum";
  const messages = [];
  let code = "pass";
  let observe;
  const listeners = new Map();
  const model = {
    getValue: () => code,
    getLanguageId: () => "python",
    isAttachedToEditor: () => true,
  };
  const window = {
    location: { href: problem + "/question", origin },
    monaco: { editor: { getModels: () => [model] } },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    dispatchEvent(event) { listeners.get(event.type)?.(event); },
    postMessage() {},
  };
  const context = vm.createContext({
    window, crypto, Event, CustomEvent,
    browser: { runtime: { async sendMessage(m) { messages.push(m); } } },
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
  for (const file of neet ? ["practice_capture.js"] : ["page_bridge.js", "practice_capture.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "extension", file), "utf8"), context);
  }
  const capture = vm.runInContext("practiceCapture", context);
  capture.setLog({ started: 123, problem }, () => ({ code, language: "python" }));
  return {
    messages, window, capture,
    edit(value) { code = value; },
    click(label, isTrusted = true) {
      const target = { closest() { return this; }, getAttribute: () => null, textContent: label };
      window.dispatchEvent({ type: "click", target, isTrusted });
    },
    result(status, count, markers = []) {
      const panel = {
        nodeType: 1, isConnected: true,
        textContent: status + " " + count + markers.map((_, i) => i + 1).join(""),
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
        ...panel, parentElement: panel, textContent: status, querySelectorAll: () => [],
      };
      observe([{ addedNodes: [neet ? panel : anchor] }]);
    },
  };
}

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
  assert.match(accepted.result, /Passed 57 of 57 · Failed 0/);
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
