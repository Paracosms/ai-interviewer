// Runs in the isolated content-script world. Only observe results after
// a practice action in the bound problem or while trying to start Auto log.
const practiceCapture = (() => {
  "use strict";

  const neet = window.location.origin === "https://neetcode.io";
  const verdict = /^(Accepted|Wrong Answer|Time Limit Exceeded|Memory Limit Exceeded|Output Limit Exceeded|Runtime Error|Compile Error|Compilation Error|Syntax Error|Internal Error|Invalid Testcase|Error)$/i;
  const counts = /(?:Passed test cases:\s*(\d+)\s*\/\s*(\d+)|(\d+)\s*\/\s*(\d+)\s*test\s*cases?\s*passed)/i;
  let log = null;
  let getLatestSnapshot;
  let observer;
  let timeout;
  let judgeListener;
  let observedAttempt;
  let shortcutAt = 0;
  let autoLog;
  let firstEdit;

  function noteEdit() {
    const problem = currentProblem();
    if (autoLog && problem && log?.problem !== problem && firstEdit?.problem !== problem) {
      firstEdit = { problem, at: Date.now() };
    }
  }

  function currentProblem() {
    return window.location.href.match(/^https:\/\/(?:leetcode\.com|neetcode\.io)\/problems\/[^/?#]+/)?.[0];
  }

  function canCapture(event) {
    const problem = currentProblem();
    if (!problem) return false;
    if (log?.problem === problem) return true;
    return (!log || log.automatic) && autoLog && event.isTrusted;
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
      const tabs = panel.querySelectorAll("button, [role=tab], [role=button], .cursor-pointer, [data-state], [data-e2e-locator*='testcase']");
      for (const tab of tabs) {
        const match = tab.textContent.trim().match(/^Case\s*(\d+)$/i);
        if (!match) continue;
        const marker = [tab, ...tab.querySelectorAll("[class], [aria-label], [data-status]")]
          .map((node) => ["class", "aria-label", "data-status"].map((attr) => node.getAttribute(attr)).join(" ")).join(" ");
        const passed = /green|success|\bpass(ed)?\b/i.test(marker) ? true : /\bred\b|danger|\bfail(ed)?\b/i.test(marker) ? false : null;
        if (passed !== null || !cases.has(+match[1])) cases.set(+match[1], passed);
      }
    }
    return cases;
  }

  function summarize({ status, passed, total, cases, details }) {
    const passedCases = [];
    const failedCases = [];
    for (const [number, passed] of cases) {
      if (passed === true || (passed === null && /^accepted$/i.test(status))) passedCases.push(number);
      if (passed === false) failedCases.push(number);
    }
    if (total == null && cases.size && passedCases.length + failedCases.length === cases.size) {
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
    if (details) lines.push(details);
    return lines.join("\n");
  }

  function judgeResult(data, action, displayed) {
    const status = data.status_msg || displayed.status || "";
    const cases = new Map(displayed.cases);
    const details = [];
    const add = (name, value) => {
      if (value != null && value !== "") {
        details.push(name + "  " + (typeof value === "string" ? value : JSON.stringify(value)));
      }
    };
    const flags = data.compare_result;
    const passed = data.total_correct ?? displayed.passed;
    const total = data.total_testcases ?? displayed.total;
    const outputs = Array.isArray(data.code_answer) ? data.code_answer : [];
    const expected = Array.isArray(data.expected_code_answer) ? data.expected_code_answer : [];
    // Some problems allow several orderings of the same correct answer.
    if (action === "Run") {
      const comparisons = typeof flags === "string" ? [...flags] : flags;
      if (Array.isArray(comparisons) && comparisons.length) {
        comparisons.forEach((flag, index) => {
          if ([0, 1, "0", "1", true, false].includes(flag)) cases.set(index + 1, Boolean(Number(flag)));
        });
      } else if (total > 0 && outputs.length === total && (passed === 0 || passed === total)) {
        // Every case produced an answer and the aggregate settles each verdict.
        outputs.forEach((_, index) => cases.set(index + 1, passed === total));
      }
    }
    const size = total || outputs.length || cases.size;
    const inputs = typeof data.input === "string" ? data.input.trimEnd().split(/\r?\n/) : [];
    const width = inputs.length / size;
    const grouped = Number.isInteger(width) && width > 0;
    for (const [number, ok] of cases) {
      if (ok !== false) continue;
      const index = number - 1;
      details.push("Case " + number + " · Failed");
      if (grouped) {
        add("Input", inputs.slice(index * width, number * width).join("\n"));
      }
      add("Output", outputs[index]);
      add("Expected", expected[index]);
    }
    const hasFailures = details.length > 0;
    if (!/^accepted$/i.test(status) || hasFailures) {
      if (!hasFailures || !grouped) {
        add(data.last_testcase ? "Last executed input" : "Run inputs", data.last_testcase || data.input);
      }
      if (!hasFailures || !outputs.length) add("Output", data.code_output ?? data.code_answer);
      if (!hasFailures || !expected.length) add("Expected", data.expected_output ?? data.expected_code_answer);
      if (displayed.details && !data.last_testcase && !data.input) add("Displayed result", displayed.details);
    }
    add("Error", data.full_runtime_error || data.runtime_error || data.compile_error);
    return { status, passed, total, cases, details: details.join("\n") || displayed.details };
  }

  function visibleFailure(panel) {
    // Keep the currently displayed counterexample even when the judge
    // response was unavailable. Never click through or change case tabs.
    const text = panel.innerText || "";
    const section = text.match(/(?:^|\n)(?:Last Executed Input|Input|Last executed test case)\s*\n[\s\S]+/i);
    if (!section) return "";
    return section[0].trim().split(/\n(?:Use Test Case|More Details|View Editorial|Related Topics)\b/i)[0];
  }

  function readResult(anchor, action) {
    let panel = anchor;
    if (!panel) return null;
    let status = "";
    let match;
    let cases = new Map();
    let details = "";
    // LeetCode puts verdicts, counts and case tabs in sibling elements.
    // Stop at the nearest result group, before reaching the rest of the page.
    for (let depth = 0; panel && depth < 8 && panel !== document.body; depth++) {
      // textContent on the entire output can concatenate the total with
      // the numeric labels of the following case buttons.
      const text = panel.querySelector(".test-case-count")?.textContent || panel.innerText || panel.textContent;
      if (!neet && (panel.querySelector(".monaco-editor, [data-track-load='description_content']") || text.length > 30000)) break;
      status ||= [panel, ...panel.querySelectorAll("span, div, h3, p, strong")]
        .find((node) => verdict.test(node.textContent.trim()))?.textContent.trim() || "";
      match ||= text.match(counts);
      if (action === "Run") cases = caseDetails(panel);
      if (status && !/^accepted$/i.test(status)) details = visibleFailure(panel);
      if (neet || ((details || /^accepted$/i.test(status)) && (action === "Run" ? cases.size : match))) break;
      panel = panel.parentElement;
    }
    if (!status && !match && !cases.size) return null;
    const result = { status, cases, details };
    if (match) {
      result.passed = Number(match[1] ?? match[3]);
      result.total = Number(match[2] ?? match[4]);
    }
    return result;
  }

  function disconnect() {
    observedAttempt = null;
    observer?.disconnect();
    clearTimeout(timeout);
    if (judgeListener) {
      window.removeEventListener("ai-interviewer-judge-result", judgeListener);
      window.dispatchEvent(new Event("ai-interviewer-judge"));
      judgeListener = null;
    }
  }

  function observeResult(id, action, problem, sendResult) {
    observedAttempt = { id, problem };
    // Only newly rendered verdicts/counts qualify. Never use the previous
    // result still on screen while the next execution is pending.
    let anchor;
    let lastResult;
    const displayed = { cases: new Map() };
    let judge;
    function publish() {
      const outcome = judge ? judgeResult(judge, action, displayed) : displayed;
      const result = summarize(outcome);
      if (result === lastResult) return;
      lastResult = result;
      // A completed judge request can still be a wrong answer. Some result
      // panels show only the passed count, without a separate verdict.
      const { status, passed, total } = outcome;
      const allPassed = total > 0 && passed === total;
      const accepted = action === "Submission" && (status ? /^accepted$/i.test(status) : allPassed)
        && (total == null || passed == null || allPassed);
      sendResult(result, accepted);
      // Allow for counts and case markers that render just after the verdict.
      clearTimeout(timeout);
      timeout = setTimeout(disconnect, 5000);
    }
    if (!neet) {
      judgeListener = (event) => {
        if (currentProblem() !== problem) return;
        let data;
        try { data = JSON.parse(event.detail); } catch { return; }
        if (data?.id !== id) return;
        judge = data;
        publish();
      };
      window.addEventListener("ai-interviewer-judge-result", judgeListener);
      window.dispatchEvent(new CustomEvent("ai-interviewer-judge", { detail: JSON.stringify({ id, action }) }));
    }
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
      if (currentProblem() !== problem) return disconnect();
      for (const change of changes) {
        if (change.type === "characterData") inspect(change.target);
        else change.addedNodes.forEach(inspect);
      }
      if (!anchor?.isConnected) return;
      const next = readResult(anchor, action);
      if (!next) return;
      displayed.status = next.status || displayed.status;
      displayed.details = next.details || displayed.details;
      if (next.total != null) {
        displayed.passed = next.passed;
        displayed.total = next.total;
      }
      for (const [number, passed] of next.cases) {
        if (passed !== null || !displayed.cases.has(number)) displayed.cases.set(number, passed);
      }
      publish();
    });
    observer.observe(document.body, { childList: true, characterData: true, subtree: true });
    timeout = setTimeout(disconnect, 120000);
  }

  function record(action) {
    disconnect();
    const problem = currentProblem();
    const binding = log?.problem === problem ? log : null;
    const snapshot = readEditor() || getLatestSnapshot?.();
    const id = crypto.randomUUID();
    const saved = browser.runtime.sendMessage({
      type: "LOG_ATTEMPT", ...binding, problem, id, action,
      ...(!binding && firstEdit?.problem === problem && { firstEditAt: firstEdit.at }),
      code: snapshot?.code ?? "[Editor unavailable at execution time]",
      language: snapshot?.language ?? "unknown",
    }).catch(() => null);
    // Arm the result observer before the site handles the action. Auto log
    // may still be checking the host when the judge finishes.
    observeResult(id, action, problem, (result, accepted) => {
      const send = (target) => {
        if (target) browser.runtime.sendMessage({ type: "LOG_RESULT", ...target, id, result, accepted }).catch(() => {});
      };
      if (binding) send(binding);
      else saved.then((response) => send(response?.binding));
    });
    if (!binding) saved.then((response) => {
      if (!response?.binding && observedAttempt?.id === id) disconnect();
    });
  }

  function click(event) {
    if (!canCapture(event)) return;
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
    if (!canCapture(event) || event.repeat || event.isComposing || !(event.ctrlKey || event.metaKey)) return;
    if (event.key !== "'" && event.key !== "Enter") return;
    if (event.target.closest("input, textarea, [contenteditable=true]") && !event.target.closest(".monaco-editor")) return;
    shortcutAt = Date.now();
    record(event.key === "Enter" ? "Submission" : "Run");
  }

  function setLog(next, fallbackSnapshot) {
    // A problem switch clears the old binding before installing the new one.
    // Neither message should interrupt the new problem's first execution.
    const observing = observedAttempt?.problem;
    if (observing && (next ? next.problem !== observing : log?.problem === observing)) disconnect();
    // Keep the new problem's timestamp until its own binding succeeds.
    if (next && next.problem === firstEdit?.problem) firstEdit = undefined;
    log = next;
    getLatestSnapshot = fallbackSnapshot;
  }

  window.addEventListener("ai-interviewer-editor-change", noteEdit);
  window.addEventListener("click", click, true);
  window.addEventListener("keydown", keydown, true);
  browser.storage.local.onChanged.addListener((changes) => {
    if (changes.autoLog) {
      autoLog = changes.autoLog.newValue === true;
      if (!autoLog) firstEdit = undefined;
    }
  });
  browser.storage.local.get("autoLog").then((stored) => {
    autoLog ??= stored.autoLog === true;
  }).catch(() => {});

  function resetEdits() {
    // A synchronous edit may beat the content script's navigation check.
    if (firstEdit?.problem !== currentProblem()) firstEdit = undefined;
  }

  return { setLog, resetEdits, hasEditor: () => Boolean(readEditor()) };
})();
