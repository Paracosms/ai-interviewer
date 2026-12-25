// Firefox may suspend the background page between attempts. Keep the in-progress
// log in browser memory until Stop downloads it or the browser session ends.
const practiceLog = (() => {
  "use strict";

  let current;
  let queue = browser.storage.session.get("practiceLog").then(({ practiceLog }) => {
    current = practiceLog;
  });

  function status() {
    if (!current) return null;
    const { title, started, attempts, error } = current;
    return { title, started, error, count: attempts.length, pending: Boolean(attempts.length && !attempts.at(-1).result) };
  }

  function tabLog(tabId) {
    if (!current || tabId !== current.tabId) return null;
    return { started: current.started, problem: current.problem };
  }

  async function save(log) {
    await browser.storage.session.set({ practiceLog: log });
    current = log;
  }

  async function start(tabId) {
    if (current) return { ok: false, error: "Stop the current practice log first." };
    const response = await browser.tabs.sendMessage(tabId, { type: "REQUEST_PAGE_STATE", forLog: true })
      .catch(() => null);
    const page = response?.pageState;
    const problem = page?.pageUrl?.match(/^https:\/\/(?:leetcode\.com|neetcode\.io)\/problems\/[^/?#]+/)?.[0];
    if (!problem || !page.problemTitle || !page.editorDetected) {
      return { ok: false, error: "Open a practice problem and wait for its editor to load." };
    }
    await save({ tabId, problem, title: page.problemTitle, started: Date.now(), attempts: [] });
    try {
      const ready = await browser.tabs.sendMessage(tabId, { type: "SET_TAB_LOG", log: tabLog(tabId) });
      if (!ready?.ok) throw new Error("Capture unavailable");
    } catch {
      await save(null);
      return { ok: false, error: "Reload the problem page and try again." };
    }
    return { ok: true, log: status() };
  }

  async function record(message, sender) {
    if (!current || sender.tab?.id !== current.tabId || message.started !== current.started
        || message.problem !== current.problem) return { ok: false };
    const attempts = [...current.attempts];
    const { id, action, code, language, result } = message;
    if (message.type === "LOG_ATTEMPT") {
      if (!["Run", "Submission"].includes(action) || typeof code !== "string"
          || typeof language !== "string") return { ok: false };
      attempts.push({ id, action, code, language, at: Date.now() });
    } else {
      const index = attempts.findIndex((entry) => entry.id === id);
      if (index < 0 || typeof result !== "string") return { ok: false };
      attempts[index] = { ...attempts[index], result };
    }
    try {
      await save({ ...current, attempts });
    } catch {
      const error = "Could not store all attempts. Press Stop to save the available log.";
      current.error = error;
      await save(current).catch(() => {});
      return { ok: false, error };
    }
    return { ok: true };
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

  async function stop() {
    if (!current) return { ok: false, error: "No practice log is active." };
    const slug = current.problem.split("/").pop().replace(/[^a-z0-9-]/gi, "_").slice(0, 80);
    const stamp = new Date(current.started).toISOString().replace(/[:.]/g, "-");
    const filename = `Practice-${slug}-${stamp}.txt`;
    const url = URL.createObjectURL(new Blob([report(current)], { type: "text/plain;charset=utf-8" }));
    try {
      await browser.downloads.download({ url, filename, saveAs: false });
    } catch {
      return { ok: false, error: "Download failed. Your log is still active. Press Stop to retry." };
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    const { tabId } = current;
    await save(null);
    await browser.tabs.sendMessage(tabId, { type: "SET_TAB_LOG", log: null }).catch(() => {});
    return { ok: true, log: null, filename };
  }

  // Serialize result updates with attempts and Stop so a late write cannot
  // overwrite a newer attempt or resurrect a downloaded log.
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
    stop: () => enqueue(stop),
    record: (message, sender) => enqueue(() => record(message, sender)),
  };
})();
