// Firefox may suspend the background page between attempts. Keep the in-progress
// log in browser memory until the local file is saved or Firefox exits.
const practiceLog = (() => {
  "use strict";

  let current;
  let queue = browser.storage.session.get("practiceLog").then(({ practiceLog }) => {
    current = practiceLog;
  });

  function status() {
    if (!current) return null;
    const { title, started, attempts } = current;
    const error = current.saveError || current.error;
    return { title, started, error, count: attempts.length, pending: Boolean(attempts.length && !attempts.at(-1).result) };
  }

  function tabLog(tabId) {
    if (!current || tabId !== current.tabId) return null;
    return { started: current.started, problem: current.problem, automatic: current.automatic };
  }

  async function save(log) {
    await browser.storage.session.set({ practiceLog: log });
    current = log;
  }

  function problemFromUrl(url) {
    return typeof url === "string"
      ? url.match(/^https:\/\/(?:leetcode\.com|neetcode\.io)\/problems\/[^/?#]+/)?.[0]
      : undefined;
  }

  async function start(tabId, opening, native) {
    if (current && !opening) return { ok: false, error: "Stop the current practice log first." };
    const response = await browser.tabs.sendMessage(tabId, { type: "REQUEST_PAGE_STATE", forLog: true })
      .catch(() => null);
    const page = response?.pageState;
    const problem = problemFromUrl(page?.pageUrl);
    if (!problem || !page.problemTitle || !page.editorDetected || (opening && opening.problem !== problem)) {
      return { ok: false, error: "Open a practice problem and wait for its editor to load." };
    }
    // Validate the new page before closing the previous automatic log.
    if (current) {
      const saved = await stop(native);
      if (!saved.ok) return saved;
    }
    await save({
      tabId, problem, title: page.problemTitle, automatic: Boolean(opening),
      started: opening?.firstEditAt ?? opening?.attempt.at ?? Date.now(),
      attempts: opening ? [opening.attempt] : [],
    });
    try {
      const ready = await browser.tabs.sendMessage(tabId, { type: "SET_TAB_LOG", log: tabLog(tabId) });
      if (!ready?.ok) throw new Error("Capture unavailable");
    } catch {
      await save(null);
      return { ok: false, error: "Reload the problem page and try again." };
    }
    return { ok: true, log: status(), ...(opening && { binding: tabLog(tabId) }) };
  }

  async function record(message, sender, native, canAutoStartLog) {
    const tabId = sender.tab?.id;
    const { id, action, code, language, result, problem } = message;
    const isAttempt = message.type === "LOG_ATTEMPT";
    // The first Run or Submit is captured before the tab receives a log binding.
    const unbound = isAttempt && message.started === undefined;
    if (unbound) {
      const origin = sender.url?.match(/^https:\/\/(?:leetcode\.com|neetcode\.io)(?=\/|$)/)?.[0];
      if (!Number.isInteger(tabId) || !origin || !problem || problemFromUrl(problem) !== problem
          || !problem.startsWith(`${origin}/`)) return { ok: false };
    }
    if (isAttempt && (!id || typeof id !== "string" || !["Run", "Submission"].includes(action)
        || typeof code !== "string" || typeof language !== "string")) return { ok: false };
    const attempt = isAttempt ? { id, action, code, language, at: Date.now() } : null;
    const sameLog = current && tabId === current.tabId && problem === current.problem;
    if (!sameLog) {
      if (!unbound || (current && !current.automatic) || !await canAutoStartLog()) return { ok: false };
      const firstEditAt = Number.isSafeInteger(message.firstEditAt) && message.firstEditAt > 0
        && message.firstEditAt <= attempt.at ? message.firstEditAt : undefined;
      return start(tabId, { problem, attempt, firstEditAt }, native);
    }
    if (!unbound && message.started !== current.started) return { ok: false };
    const attempts = [...current.attempts];
    let autoStop = false;
    if (isAttempt) {
      attempts.push(attempt);
    } else {
      const index = attempts.findIndex((entry) => entry.id === id);
      if (index < 0 || typeof result !== "string") return { ok: false };
      autoStop = message.accepted === true && attempts[index].action === "Submission"
        && index === attempts.length - 1 && !current.saveError;
      attempts[index] = { ...attempts[index], result };
    }
    try {
      await save({ ...current, attempts, saveError: isAttempt ? null : current.saveError });
    } catch {
      const error = "Could not store all attempts. Press Stop to save the available log.";
      current.error = error;
      await save(current).catch(() => {});
      return { ok: false, error };
    }
    // Finish inside the same queue operation, after persisting the final result.
    // The public stop() would enqueue behind this operation and deadlock.
    if (autoStop && current.automatic && attempts.length === 1) return clearLog();
    if (autoStop) return stop(native);
    return { ok: true, ...(unbound && { binding: tabLog(tabId) }) };
  }

  function report({ title, problem, started, attempts, error }) {
    const lines = [
      title, problem, "",
      `Started  ${new Date(started).toISOString()}`,
      `Stopped  ${new Date().toISOString()}`,
      `Attempts  ${attempts.length}`,
    ];
    if (error) lines.push("", "Incomplete log. Some attempts could not be stored.");
    if (!attempts.length) lines.push("", "No runs or submissions recorded.");
    attempts.forEach(({ at, action, language, code, result }, index) => {
      lines.push("", "=".repeat(60), `${index + 1}. ${action}  ·  ${new Date(at).toISOString()}`,
        result || "Result unavailable or still pending. Passed and failed counts unknown.",
        "", `Code (${language})`, "-".repeat(60), code);
    });
    return lines.join("\n") + "\n";
  }

  async function stop(native) {
    if (!current) return { ok: false, error: "No practice log is active." };
    const slug = current.problem.split("/").pop().replace(/[^a-z0-9-]/gi, "_").slice(0, 80);
    const stamp = new Date(current.started).toISOString().replace(/[:.]/g, "-");
    const filename = `Practice-${slug}-${stamp}.txt`;
    const result = await native("save_practice", { filename, report: report(current) });
    if (!result?.ok || result.filename !== filename) {
      const reason = result?.error === "Unknown launcher action." || !result?.error
        ? "Update the Firefox helper with python -I native/install.py."
        : result.error;
      const error = `Log still active. ${reason} Press Stop to retry.`;
      await save({ ...current, saveError: error });
      return { ok: false, error };
    }
    await clearLog();
    return { ok: true, log: null, filename };
  }

  async function clearLog() {
    const { tabId } = current;
    await save(null);
    await browser.tabs.sendMessage(tabId, { type: "SET_TAB_LOG", log: null }).catch(() => {});
    return { ok: true, log: null };
  }

  // Serialize result updates with attempts and Stop so a late write cannot
  // overwrite a newer attempt or resurrect a saved log.
  function enqueue(operation) {
    const pending = queue.then(operation);
    queue = pending.catch(() => {});
    return pending;
  }

  return {
    active: async () => { await queue; return Boolean(current); },
    status: () => enqueue(status),
    tabLog: (tabId) => enqueue(() => tabLog(tabId)),
    start: (tabId) => enqueue(() => start(tabId)),
    stop: (native) => enqueue(() => stop(native)),
    record: (message, sender, native, canAutoStartLog) => enqueue(() => record(message, sender, native, canAutoStartLog)),
  };
})();
