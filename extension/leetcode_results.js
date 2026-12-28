// In the page world, observe only the current problem's execution and its
// matching judge check. Never issue a request or consume the page's response.
(() => {
  "use strict";
  if (window.location.origin !== "https://leetcode.com") return;

  let pending;
  let restore;
  let timer;

  function stop() {
    clearTimeout(timer);
    pending = null;
    restore?.();
    restore = null;
  }

  function observe(url, body) {
    const attempt = pending;
    if (!attempt || !url) return null;
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin) return null;
    const path = target.pathname.replace(/\/$/, "");
    if (path === attempt.startPath && !attempt.sent) {
      attempt.sent = true;
      if (attempt.run && typeof body === "string") {
        try {
          const { data_input } = JSON.parse(body);
          if (typeof data_input === "string") attempt.input = data_input;
        } catch {} // The page may send a non-JSON body.
      }
      return (data) => {
        const id = attempt.run ? data.interpret_id : data.submission_id;
        if (typeof id === "string" || typeof id === "number") {
          attempt.checkPath = "/submissions/detail/" + id + "/check";
        }
      };
    }
    if (path !== attempt.checkPath) return null;
    return (data) => {
      if (attempt !== pending || (data.state && data.state !== "SUCCESS")) return;
      if (!data.status_msg && data.total_correct == null && !data.compare_result) return;
      const result = { id: attempt.id, input: attempt.input };
      for (const key of [
        "status_msg", "total_correct", "total_testcases", "compare_result", "code_answer",
        "expected_code_answer", "last_testcase", "code_output", "expected_output",
        "runtime_error", "full_runtime_error", "compile_error",
      ]) {
        if (data[key] != null) result[key] = data[key];
      }
      window.dispatchEvent(new CustomEvent("ai-interviewer-judge-result", { detail: JSON.stringify(result) }));
      stop();
    };
  }

  function install() {
    const originalFetch = window.fetch;
    const xhr = window.XMLHttpRequest.prototype;
    const { open, send } = xhr;
    const urls = new WeakMap();

    function fetchResult(resource, init) {
      const response = originalFetch.apply(this, arguments);
      try {
        const read = observe(resource?.url || resource, init?.body);
        // Read the execution ID before the site can immediately poll it.
        // Return the original, unconsumed Response even on a parsing error.
        if (read) return response.then(async (value) => {
          try { read(await value.clone().json()); } catch {}
          return value;
        });
      } catch {} // Leave the site unaffected when a response cannot be observed.
      return response;
    }

    function openRequest(method, url) {
      urls.set(this, url);
      return open.apply(this, arguments);
    }

    function sendRequest(body) {
      try {
        const read = observe(urls.get(this), body);
        if (read) this.addEventListener("load", () => {
          try {
            read(this.responseType === "json" ? this.response : JSON.parse(this.responseText));
          } catch {} // Fall back to the displayed result.
        }, { once: true });
      } catch {}
      return send.apply(this, arguments);
    }

    window.fetch = fetchResult;
    xhr.open = openRequest;
    xhr.send = sendRequest;
    restore = () => {
      if (window.fetch === fetchResult) window.fetch = originalFetch;
      if (xhr.open === openRequest) xhr.open = open;
      if (xhr.send === sendRequest) xhr.send = send;
    };
  }

  window.addEventListener("ai-interviewer-judge", (event) => {
    stop();
    if (!event.detail) return;
    const problem = window.location.pathname.match(/^\/problems\/[^/]+/)?.[0];
    if (!problem) return;
    const { id, action } = JSON.parse(event.detail);
    const run = action === "Run";
    pending = { id, run, startPath: problem + (run ? "/interpret_solution" : "/submit") };
    install();
    timer = setTimeout(stop, 120000);
  });
})();
