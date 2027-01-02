(() => {
  "use strict";

  const MESSAGE_SOURCE = "leetcode-ai-interviewer-page-bridge";
  const PROTOCOL_VERSION = 1;
  const MAX_CODE_LENGTH = 50000;
  const CODE_DEBOUNCE_MS = 1200;
  const PROBLEM_RETRY_MS = 1000;
  const isNeetCode = window.location.href.startsWith("https://neetcode.io/");
  const siteName = isNeetCode ? "NeetCode" : "LeetCode";
  const DESCRIPTION_NOT_DETECTED_MESSAGE = `The ${siteName} problem description was not detected. The interview was not started.`;
  const EDITOR_NOT_DETECTED_MESSAGE = `${siteName} editor model was not detected. Reload the problem page and try again.`;

  const TITLE_SELECTORS = [
    "[data-cy='question-title']",
    "[data-testid='question-title']",
    "div.text-title-large",
    "h1[data-cy='question-title']",
    "h1",
  ];
  const DESCRIPTION_SELECTORS = [
    "[data-track-load='description_content']",
    "[data-cy='question-content']",
    "[data-key='description-content']",
    "[data-testid='description-content']",
    "[data-cy='description-content']",
    "article",
  ];

  let pageUrl = window.location.href;
  let latestEditorDetected = false;
  let latestCode = null;
  let latestLanguage = "";
  let latestCodeVersion = 0;
  let lastSentCode = null;
  let lastSentLanguage = null;
  let codeDebounceTimer = null;
  let latestPageState = null;
  let lastProblemSignature = "";
  let lastTypingSentAt = 0;
  let codeSyncPaused = false;
  let cachedProblemSlug = "";
  let cachedProblemTitle = "";
  let cachedProblemText = "";
  let tabLog = null;

  function handleTypingActivity() {
    if (tabLog) return;
    const now = Date.now();
    if (now - lastTypingSentAt >= 500) {
      lastTypingSentAt = now;
      browser.runtime.sendMessage({
        type: "TYPING_ACTIVITY",
        payload: { protocolVersion: PROTOCOL_VERSION, activity: "typing" },
      }).catch(() => {});
    }
  }

  function normalizeText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/\r/g, "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function firstVisibleText(selectors) {
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (element && element.textContent?.trim()) {
        return normalizeText(element.textContent);
      }
    }
    return "";
  }

  function extractTitle() {
    if (isNeetCode) {
      return firstVisibleText(["app-prompt h1.problem-title"]);
    }
    const visibleTitle = firstVisibleText(TITLE_SELECTORS).replace(/^\d+\.\s*/, "");
    if (visibleTitle) {
      return visibleTitle;
    }
    const meta = document.querySelector("meta[property='og:title']");
    const metaTitle = meta?.getAttribute?.("content") || "";
    if (metaTitle.trim()) {
      return normalizeText(metaTitle).replace(/\s*-\s*LeetCode.*$/i, "");
    }
    return normalizeText(document.title || "").replace(/\s*-\s*LeetCode.*$/i, "");
  }

  function extractDescription() {
    const selectors = isNeetCode ? ["app-prompt app-article .article-prose"] : DESCRIPTION_SELECTORS;
    const excludedElements = "button, nav, header, svg, style, script, [aria-hidden='true'], [role='button']";
    for (const selector of selectors) {
      const elements = typeof document.querySelectorAll === "function"
        ? document.querySelectorAll(selector)
        : [document.querySelector(selector)].filter(Boolean);
      for (const element of elements) {
        const clone = element.cloneNode(true);
        clone.querySelectorAll(isNeetCode ? `${excludedElements}, details` : excludedElements)
          .forEach((node) => node.remove());
        const text = normalizeText(clone.textContent);
        if (text.length >= 200) {
          return text;
        }
      }
    }
    return "";
  }

  function extractProblemSlug() {
    const match = window.location.pathname.match(/^\/problems\/([^/?#]+)/);
    return match ? decodeURIComponent(match[1]) : "";
  }

  function validateBridgeMessage(event) {
    if (event.source !== window || !event.data || typeof event.data !== "object") {
      return null;
    }
    const message = event.data;
    if (
      message.source !== MESSAGE_SOURCE ||
      message.protocolVersion !== PROTOCOL_VERSION ||
      !["CODE_SNAPSHOT", "DETECTION_ERROR", "TYPING_ACTIVITY"].includes(message.type) ||
      !message.payload ||
      typeof message.payload !== "object"
    ) {
      return null;
    }
    return message;
  }

  function setPageState(error = null) {
    const problemSlug = extractProblemSlug();
    const isQuestionTab = !isNeetCode || /^\/problems\/[^/]+\/question\/?$/.test(window.location.pathname);
    if (problemSlug !== cachedProblemSlug) {
      cachedProblemSlug = problemSlug;
      cachedProblemTitle = "";
      cachedProblemText = "";
    }
    if (problemSlug && isQuestionTab && (!cachedProblemTitle || cachedProblemText.length < 200)) {
      cachedProblemTitle = extractTitle();
      cachedProblemText = extractDescription();
    }
    const title = cachedProblemTitle;
    const problemText = cachedProblemText;
    const detected = Boolean(
      problemSlug &&
      isQuestionTab &&
      title &&
      problemText.length >= 200 &&
      latestEditorDetected &&
      latestLanguage,
    );
    let derivedError = null;
    if (!problemSlug) {
      derivedError = `Open a ${siteName} practice problem to start an interview.`;
    } else if (!isQuestionTab) {
      derivedError = "Open the NeetCode Question tab to start an interview.";
    } else if (!title || problemText.length < 200) {
      derivedError = DESCRIPTION_NOT_DETECTED_MESSAGE;
    } else if (!latestEditorDetected || !latestLanguage) {
      derivedError = EDITOR_NOT_DETECTED_MESSAGE;
    }
    const nextState = {
      protocolVersion: PROTOCOL_VERSION,
      pageUrl,
      problemSlug,
      problemTitle: title,
      problemText,
      language: latestLanguage,
      code: latestCode ?? "",
      codeVersion: latestCodeVersion,
      error: error || derivedError,
      editorDetected: latestEditorDetected,
      detected,
    };
    const signature = JSON.stringify([
      nextState.pageUrl,
      nextState.problemSlug,
      nextState.problemTitle,
      nextState.problemText,
      nextState.language,
      nextState.code,
      nextState.codeVersion,
      nextState.error,
      nextState.editorDetected,
      nextState.detected,
    ]);
    if (signature !== lastProblemSignature) {
      lastProblemSignature = signature;
      latestPageState = nextState;
    }
  }

  function sendCurrentCodeUpdate() {
    if (tabLog || codeSyncPaused) {
      return Promise.resolve({ ok: false, error: "Code synchronization paused." });
    }
    if (
      !extractProblemSlug() ||
      !latestEditorDetected ||
      latestCode === null ||
      !latestLanguage ||
      (latestCode === lastSentCode && latestLanguage === lastSentLanguage)
    ) {
      return Promise.resolve({ ok: true });
    }
    lastSentCode = latestCode;
    lastSentLanguage = latestLanguage;
    const payload = {
      protocolVersion: PROTOCOL_VERSION,
      pageUrl,
      language: latestLanguage,
      code: latestCode,
      codeVersion: latestCodeVersion,
    };
    return browser.runtime.sendMessage({
      type: "CODE_UPDATE",
      payload,
    }).then((response) => {
      if (response?.httpStatus === 409 && payload.pageUrl === pageUrl && payload.code === lastSentCode
          && payload.language === lastSentLanguage) {
        codeSyncPaused = true;
      }
      return response;
    });
  }

  function scheduleCodeUpdate() {
    if (codeDebounceTimer !== null) {
      clearTimeout(codeDebounceTimer);
    }
    codeDebounceTimer = setTimeout(() => {
      codeDebounceTimer = null;
      sendCurrentCodeUpdate().catch(() => {
        // Host-offline and stopped-session errors are shown by the popup health/status view.
      });
      setPageState();
    }, CODE_DEBOUNCE_MS);
  }

  function handleBridgeMessage(event) {
    const message = validateBridgeMessage(event);
    if (!message) {
      return;
    }
    checkNavigation();
    if (!extractProblemSlug()) {
      return;
    }
    if (message.type === "TYPING_ACTIVITY") {
      handleTypingActivity();
      return;
    }
    if (message.type === "DETECTION_ERROR") {
      if (typeof message.payload.message !== "string") {
        return;
      }
      latestEditorDetected = false;
      latestCode = null;
      latestLanguage = "";
      setPageState(String(message.payload.message || EDITOR_NOT_DETECTED_MESSAGE));
      return;
    }
    const payload = message.payload;
    if (
      typeof payload.editorDetected !== "boolean" ||
      typeof payload.code !== "string" ||
      typeof payload.language !== "string" ||
      payload.code.length > MAX_CODE_LENGTH
    ) {
      return;
    }
    latestEditorDetected = payload.editorDetected;
    const codeChanged = payload.code !== latestCode;
    const languageChanged = payload.language !== latestLanguage;
    latestCode = payload.code;
    latestLanguage = payload.language;
    if (codeChanged) {
      latestCodeVersion += 1;
    }
    if (codeChanged || languageChanged) {
      scheduleCodeUpdate();
    }
    setPageState();
  }

  function resetForNavigation() {
    practiceCapture.resetEdits();
    if (codeDebounceTimer !== null) {
      clearTimeout(codeDebounceTimer);
      codeDebounceTimer = null;
    }
    codeSyncPaused = false;
    pageUrl = window.location.href;
    latestEditorDetected = false;
    latestCode = null;
    latestLanguage = "";
    latestCodeVersion = 0;
    lastSentCode = null;
    lastSentLanguage = null;
    lastProblemSignature = "";
    latestPageState = null;
    cachedProblemSlug = "";
    cachedProblemTitle = "";
    cachedProblemText = "";
    setPageState();
  }

  function checkNavigation() {
    const prevMatch = pageUrl.match(/^https:\/\/(?:leetcode\.com|neetcode\.io)\/problems\/([^/?#]+)/);
    const prevSlug = prevMatch ? decodeURIComponent(prevMatch[1]) : "";
    const currSlug = extractProblemSlug();
    const slugChanged = prevSlug !== currSlug || (!currSlug && window.location.href !== pageUrl);
    if (slugChanged) {
      resetForNavigation();
    } else if (window.location.href !== pageUrl) {
      pageUrl = window.location.href;
    }
  }

  function setTabLog(log) {
    tabLog = log;
    if (log) codeSyncPaused = true;
    practiceCapture.setLog(log, () => {
      checkNavigation();
      return latestEditorDetected ? { code: latestCode, language: latestLanguage } : null;
    });
  }

  browser.runtime.onMessage.addListener(async (message) => {
    if (message?.type === "SET_TAB_LOG") {
      setTabLog(message.log);
      return { ok: true };
    }
    if (message?.type === "RESUME_CODE_SYNC") {
      checkNavigation();
      codeSyncPaused = false;
      lastSentCode = null;
      lastSentLanguage = null;
      scheduleCodeUpdate();
      return { ok: true };
    }
    if (message?.type !== "REQUEST_PAGE_STATE") {
      return undefined;
    }
    checkNavigation();
    setPageState();
    if (message.forLog) {
      return { ok: true, pageState: {
        // The URL can change before the site replaces the previous heading.
        pageUrl, problemTitle: extractTitle() || cachedProblemTitle,
        editorDetected: latestEditorDetected || practiceCapture.hasEditor(),
      } };
    }
    return { ok: true, pageState: latestPageState };
  });

  window.addEventListener("message", handleBridgeMessage, false);
  setTabLog(null);
  // Restore the tab binding after a full page reload.
  browser.runtime.sendMessage({ type: "GET_TAB_LOG" }).then(({ log }) => {
    if (log && !tabLog) setTabLog(log);
  }).catch(() => {});

  setInterval(() => {
    checkNavigation();
    if (!cachedProblemTitle || cachedProblemText.length < 200) {
      setPageState();
    }
  }, PROBLEM_RETRY_MS);
})();
