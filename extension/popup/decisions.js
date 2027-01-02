(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const rows = new Map();
  const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });

  function buildChart(criteria) {
    rows.clear();
    $("intents").replaceChildren();
    for (const [key, prompt] of Object.entries(criteria)) {
      const row = $("intent-row").content.firstElementChild.cloneNode(true);
      row.querySelector(".label").textContent = key.charAt(0).toUpperCase() + key.slice(1).replaceAll("_", " ");
      row.querySelector(".prompt").textContent = prompt;
      $("intents").append(row);
      rows.set(key, row);
    }
  }

  function formatProbability(score) {
    if (score > 0 && score < 0.001) return "<0.1%";
    if (score > 0.999 && score < 1) return ">99.9%";
    return percent.format(score);
  }

  function renderDecision(decision) {
    $("updated").textContent = decision ? `Updated ${new Date(decision.updatedAt).toLocaleTimeString()}` : "";
    for (const [key, row] of rows) {
      const score = decision?.probabilities?.[key];
      const valid = Number.isFinite(score) && score >= 0 && score <= 1;
      row.setAttribute("aria-current", String(key === decision?.choice));
      row.querySelector(".bar").style.width = valid ? `${score * 100}%` : "0%";
      row.querySelector(".probability").textContent = valid ? formatProbability(score) : "—";
    }
  }

  function showStatus(status, notice = "") {
    $("status").textContent = status;
    $("status").dataset.voice = status;
    $("notice").textContent = notice;
  }

  function renderSnapshot({ model, running, decision, voiceStatus, automaticFocus, reviewStatus, clarifying }) {
    $("model").textContent = model;
    renderDecision(decision);
    if (!running) {
      showStatus("Idle", "Start a voice interview to see classifications.");
      return;
    }
    const labels = { listening: "Listening", thinking: "Thinking", speaking: "Speaking", focused: "Focused" };
    const reviews = {
      reading: ["Reading code", "Checking the current editor revision."],
      generating: ["Generating feedback", "Waiting for an answer to your review request."],
      retrying: ["Retrying", "Requesting the original review with a fresh snapshot."],
      unavailable: ["Review unavailable", "Check editor sync and say “try again” to repeat the review."],
    };
    if (reviews[reviewStatus] && (voiceStatus !== "speaking" || reviewStatus === "unavailable")) {
      $("status").title = reviews[reviewStatus][1];
      showStatus(...reviews[reviewStatus]);
      return;
    }
    let notice = "";
    if (!decision) notice = "Waiting for the first classified turn…";
    else if (decision.source === "fallback") notice = "Local fallback selected the intent.";
    else if (!Object.keys(decision.probabilities).length) notice = "Classification returned without probabilities.";
    if (clarifying) notice = "One requirement at a time. Say “next” to continue or “I’m ready to code” to finish.";
    if (voiceStatus === "focused") {
      const explanation = automaticFocus
        ? "Automatic Focus ends after typing pauses or you ask a question."
        : "Quiet mode is on. Say “resume conversation” to leave Focus.";
      notice = [explanation, notice].filter(Boolean).join(" ");
    }
    $("status").title = voiceStatus === "thinking"
      ? "Waiting for a decision or interviewer audio"
      : voiceStatus === "focused" ? "Quiet coding mode" : "Voice interviewer";
    showStatus(labels[voiceStatus] || "Unavailable", notice);
  }

  async function watch(after = null) {
    const result = await browser.runtime.sendMessage({ type: "GET_DECISIONS", after }).catch(() => null);
    if (!result?.ok || !result.criteria || !Number.isSafeInteger(result.revision)) {
      renderDecision(null);
      $("model").textContent = "";
      showStatus("Offline", result?.httpStatus === 404
        ? "This server doesn’t support classifications. Restart with the updated host."
        : result?.error || "Waiting for the local server…");
    } else {
      if (after === null) buildChart(result.criteria);
      if (result.revision !== after) renderSnapshot(result);
      if (result.running) {
        // The host wakes this request for voice changes and decisions.
        watch(result.revision);
        return;
      }
    }
    setTimeout(watch, 2000);
  }

  watch();
})();
