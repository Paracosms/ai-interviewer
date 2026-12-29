// Binds one CoderPad sandbox tab to one interview session and relays its events
// in order. Firefox may suspend the background page during quiet coding, so the
// binding lives in session storage.
const coderpadSession = (() => {
  "use strict";

  const KEY = "coderpadBinding";
  const isCoderPad = (url) => /^https:\/\/app\.coderpad\.io\//.test(url || "");
  const isSandbox = (url) => /^https:\/\/app\.coderpad\.io\/sandbox\/?(?:[?#]|$)/.test(url || "");
  let binding = null;
  let unmatched = false; // The last finished run could not be matched to code.
  let queue = browser.storage.session.get(KEY).then((stored) => {
    binding = stored?.[KEY] || null;
  }).catch(() => {});

  function enqueue(operation) {
    const pending = queue.then(operation);
    queue = pending.catch(() => {});
    return pending;
  }

  async function save(next) {
    binding = next;
    await browser.storage.session.set({ [KEY]: next });
  }

  // "!" on the toolbar icon means sync is paused or the last run could not be matched.
  function flag(on) {
    browser.action?.setBadgeText?.({ text: on ? "!" : "" });
  }

  function tellTab(tabId, next, code) {
    const forContent = next && { sessionId: next.sessionId, padId: next.padId, revision: next.revision };
    return browser.tabs.sendMessage(tabId, { type: "SET_CODERPAD_BINDING", binding: forContent, code })
      .catch(() => {});
  }

  async function drop() {
    if (!binding) return;
    const { tabId } = binding;
    await save(null);
    flag(false);
    await tellTab(tabId, null);
  }

  // An explicit end from the host, or a host that is gone, ends observation.
  const ended = (response) => response.code === "session_ended"
    || (!response.ok && !response.httpStatus && !response.timedOut);

  async function post(requestHost, path, body) {
    const response = await requestHost(path, {
      method: "POST", port: binding.port,
      body: { protocolVersion: 1, sessionId: binding.sessionId, ...body },
    });
    if (!ended(response)) return response;
    await drop();
    return { ok: false, unbound: true };
  }

  async function relay(message, sender, requestHost) {
    const bound = binding && sender.tab?.id === binding.tabId && isCoderPad(sender.url);
    if (message.type === "CODERPAD_HELLO") {
      const { sessionId, padId, revision } = bound ? binding : {};
      return { ok: true, binding: bound ? { sessionId, padId, revision } : null };
    }
    if (!bound) return { ok: false, unbound: true };

    if (message.type === "CODERPAD_HEARTBEAT") {
      const status = await requestHost("/session/status", { port: binding.port });
      if (ended(status) || (status.ok && (!status.running || status.sessionId !== binding.sessionId))) {
        await drop();
        return { ok: false, unbound: true };
      }
      return { ok: true };
    }
    if (message.type === "CODERPAD_SYNC") {
      flag(message.paused === true || unmatched);
      return post(requestHost, "/session/sync", {
        paused: message.paused === true, left: message.left === true, reason: String(message.reason || ""),
      });
    }
    if (message.type === "CODERPAD_TYPING") {
      return post(requestHost, "/session/activity", { activity: "typing" });
    }
    if (!isSandbox(sender.url)) return { ok: false };
    if (message.type === "CODERPAD_CODE") {
      if (message.revision > binding.revision) await save({ ...binding, revision: message.revision });
      return post(requestHost, "/session/code", {
        pageUrl: message.pageUrl, language: "python3", code: message.code,
        codeVersion: message.revision, codeSourceId: "coderpad",
      });
    }
    if (message.type === "CODERPAD_RUN") {
      const { phase, runId, code, revision, status, output, note } = message;
      const response = await post(requestHost, "/session/run", phase === "started"
        ? { phase, runId, code, codeVersion: revision }
        : { phase, runId, status, output, note });
      if (phase === "finished" && response.result === "applied") {
        unmatched = response.status === "uncertain";
        flag(unmatched);
      }
      return response;
    }
    return { ok: false };
  }

  // A closed tab cannot return, so tell the host and stop observing it.
  async function closed(tabId, requestHost) {
    if (binding?.tabId !== tabId) return;
    const response = await post(requestHost, "/session/sync", {
      paused: true, left: true,
      reason: "The sandbox tab was closed. Stop and start a new mock to resume.",
    });
    if (response.unbound) return; // The session had already ended.
    await save(null);
    flag(true);
  }

  return {
    bound: () => enqueue(() => Boolean(binding)),
    bind: (tabId, sessionId, padId, port, code) => enqueue(async () => {
      await save({ tabId, sessionId, padId, port, revision: 1 });
      unmatched = false;
      flag(false);
      await tellTab(tabId, binding, code);
    }),
    release: () => enqueue(async () => {
      await drop();
      flag(false);
    }),
    relay: (message, sender, requestHost) => enqueue(() => relay(message, sender, requestHost)),
    tabClosed: (tabId, requestHost) => enqueue(() => closed(tabId, requestHost)),
  };
})();
