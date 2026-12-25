// Runs in the isolated content-script world. Only observe results after
// a practice action in the tab and problem where logging was started.
const practiceCapture = (() => {
  "use strict";

  const neet = window.location.origin === "https://neetcode.io";
  const verdict = /^(Accepted|Wrong Answer|Time Limit Exceeded|Memory Limit Exceeded|Output Limit Exceeded|Runtime Error|Compile Error|Compilation Error|Syntax Error|Internal Error|Invalid Testcase|Error)$/i;
  const counts = /(?:Passed test cases:\s*(\d+)\s*\/\s*(\d+)|(\d+)\s*\/\s*(\d+)\s*test\s*cases?\s*passed)/i;
  let log = null;
  let getLatestSnapshot;
  let observer;
  let timeout;
  let shortcutAt = 0;

  function onProblem() {
    return log && window.location.href.match(/^https:\/\/[^/]+\/problems\/[^/?#]+/)?.[0] === log.problem;
  }

  function readEditor() {
    let snapshot;
    function receive(event) {
      try {
        const value = JSON.parse(event.detail);
        if (typeof value.code === "string" && typeof value.language === "string") snapshot = value;
      } catch {} // Ignore malformed page events.
    }
    window.addEventListener("ai-interviewer-editor", receive);
    window.dispatchEvent(new Event("ai-interviewer-read-editor"));
    window.removeEventListener("ai-interviewer-editor", receive);
    return snapshot;
  }

  function caseDetails(panel) {
    const cases = new Map();
    if (neet) {
      const icons = panel.querySelectorAll(".test-case-icon-pass, .test-case-icon-fail");
      icons.forEach((icon, i) => cases.set(i + 1, icon.classList.contains("test-case-icon-pass")));
    } else {
      const tabs = panel.querySelectorAll("button, [role=tab], [role=button], .cursor-pointer, [data-e2e-locator*='testcase']");
      for (const tab of tabs) {
        const match = tab.textContent.trim().match(/^Case\s*(\d+)$/i);
        if (!match) continue;
        const marker = [tab, ...tab.querySelectorAll("[class], [aria-label]")]
          .map((node) => [node.getAttribute("class"), node.getAttribute("aria-label")].join(" ")).join(" ");
        const passed = /green|success|passed/i.test(marker) ? true : /\bred\b|danger|failed/i.test(marker) ? false : null;
        if (passed !== null || !cases.has(+match[1])) cases.set(+match[1], passed);
      }
    }
    return cases;
  }

  function summarize(status, match, cases) {
    const passedCases = [];
    const failedCases = [];
    for (const [number, passed] of cases) {
      if (passed === true || (passed === null && /^accepted$/i.test(status))) passedCases.push(number);
      if (passed === false) failedCases.push(number);
    }
    let passed, total;
    if (match) {
      passed = Number(match[1] ?? match[3]);
      total = Number(match[2] ?? match[4]);
    } else if (cases.size && passedCases.length + failedCases.length === cases.size) {
      passed = passedCases.length;
      total = cases.size;
    }
    const lines = [];
    // NeetCode can show "Accepted" for just the currently selected run case.
    if (failedCases.length && /^accepted$/i.test(status)) status = "Some cases failed";
    if (status) lines.push(status);
    if (total > 0 && passed <= total) {
      const remaining = total - passed;
      const known = cases.size === total && passedCases.length === passed && failedCases.length === remaining;
      if (known || remaining <= 1) {
        lines.push(`Passed ${passed} of ${total} · Failed ${remaining}`);
      } else {
        lines.push(`Passed ${passed} of ${total} · ${remaining} failed or not evaluated`);
      }
    } else if (/^accepted$/i.test(status)) {
      lines.push("All cases passed · Failed 0 · Total unavailable");
    } else {
      lines.push("Passed and failed counts unavailable");
    }
    if (passedCases.length) lines.push("Passed cases  " + passedCases.join(", "));
    if (failedCases.length) lines.push("Failed cases  " + failedCases.join(", "));
    return lines.join("\n");
  }

  function readResult(anchor, action) {
    let panel = anchor;
    if (!panel) return null;
    let status = "";
    let match;
    let cases = new Map();
    // LeetCode puts verdicts, counts and case tabs in sibling elements.
    // Stop at the nearest result group, before reaching the rest of the page.
    for (let depth = 0; panel && depth < 8 && panel !== document.body; depth++) {
      // textContent on the entire output can concatenate the total with
      // the numeric labels of the following case buttons.
      const text = panel.querySelector(".test-case-count")?.textContent || panel.innerText || panel.textContent;
      if (!neet && (panel.querySelector(".monaco-editor") || text.length > 30000)) break;
      status ||= [panel, ...panel.querySelectorAll("span, div, h3, p, strong")]
        .find((node) => verdict.test(node.textContent.trim()))?.textContent.trim() || "";
      match ||= text.match(counts);
      if (action === "Run") cases = caseDetails(panel);
      if (neet || (action === "Run" ? cases.size : match && status)) break;
      panel = panel.parentElement;
    }
    return status || match || cases.size ? summarize(status, match, cases) : null;
  }

  function disconnect() {
    observer?.disconnect();
    clearTimeout(timeout);
  }

  function observeResult(id, action) {
    // Only newly rendered verdicts/counts qualify. Never use the previous
    // result still on screen while the next execution is pending.
    let anchor;
    let lastResult;
    function inspect(node) {
      const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      if (!element?.isConnected || element.nodeType !== Node.ELEMENT_NODE
          || element.closest(".monaco-editor, pre, code, [aria-hidden=true]")) return;
      if (neet) {
        const output = element.closest("app-output-tab") || element.querySelector("app-output-tab");
        if (output) anchor = output;
        return;
      }
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let text;
      while ((text = walker.nextNode())) {
        const label = text.nodeValue.trim();
        if ((verdict.test(label) || /test\s*cases?\s*passed/i.test(label))
            && !text.parentElement.closest(".monaco-editor, pre, code, [aria-hidden=true]")) {
          anchor = text.parentElement;
          break;
        }
      }
    }
    observer = new MutationObserver((changes) => {
      if (!onProblem()) return disconnect();
      for (const change of changes) {
        if (change.type === "characterData") inspect(change.target);
        else change.addedNodes.forEach(inspect);
      }
      if (!anchor?.isConnected) return;
      const result = readResult(anchor, action);
      if (!result || result === lastResult) return;
      lastResult = result;
      browser.runtime.sendMessage({ type: "LOG_RESULT", ...log, id, result }).catch(() => {});
      // Allow counts and case markers to render just after the verdict.
      clearTimeout(timeout);
      timeout = setTimeout(disconnect, 1500);
    });
    observer.observe(document.body, { childList: true, characterData: true, subtree: true });
    timeout = setTimeout(disconnect, 120000);
  }

  function record(action) {
    disconnect();
    const snapshot = readEditor() || getLatestSnapshot?.();
    const id = crypto.randomUUID();
    browser.runtime.sendMessage({
      type: "LOG_ATTEMPT", ...log, id, action,
      code: snapshot?.code ?? "[Editor unavailable at execution time]",
      language: snapshot?.language ?? "unknown",
    }).catch(() => {});
    observeResult(id, action);
  }

  function click(event) {
    if (!onProblem()) return;
    const button = event.target.closest("button, [role=button], [data-e2e-locator='console-run-button'], [data-e2e-locator='console-submit-button']");
    if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") return;
    // Sites may implement a keyboard shortcut by dispatching a click.
    if (!event.isTrusted && Date.now() - shortcutAt < 500) return;
    const labels = [button.getAttribute("data-e2e-locator"), button.getAttribute("aria-label"), button.textContent];
    const action = labels.map((label) => label?.trim().match(/^(?:console-)?(run|submit)(?:-button| code)?(?:\s*\(.*\))?$/i)?.[1])
      .find(Boolean);
    if (action) record(action.toLowerCase() === "run" ? "Run" : "Submission");
  }

  function keydown(event) {
    if (!onProblem() || event.repeat || event.isComposing || !(event.ctrlKey || event.metaKey)) return;
    if (event.key !== "'" && event.key !== "Enter") return;
    if (event.target.closest("input, textarea, [contenteditable=true]") && !event.target.closest(".monaco-editor")) return;
    shortcutAt = Date.now();
    record(event.key === "Enter" ? "Submission" : "Run");
  }

  function setLog(next, fallbackSnapshot) {
    disconnect();
    log = next;
    getLatestSnapshot = fallbackSnapshot;
    if (log) {
      window.addEventListener("click", click, true);
      window.addEventListener("keydown", keydown, true);
    } else {
      window.removeEventListener("click", click, true);
      window.removeEventListener("keydown", keydown, true);
    }
  }

  return { setLog, hasEditor: () => Boolean(readEditor()) };
})();
