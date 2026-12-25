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
    $("status").classList.toggle("live", status === "Live");
    $("notice").textContent = notice;
  }

  function renderSnapshot({ model, running, decision }) {
    $("model").textContent = model;
    renderDecision(decision);
    if (!running) {
      showStatus("Idle", "Start a voice interview to see classifications.");
    } else if (!decision) {
      showStatus("Waiting", "Waiting for the first classified turn…");
    } else if (decision.source === "fallback") {
      showStatus("Local fallback", "The model was unavailable. Local rules selected the intent.");
    } else {
      showStatus("Live", Object.keys(decision.probabilities).length
        ? "" : "The model returned a classification without probabilities.");
    }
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
        // The host holds this request until the next decision or a timeout.
        watch(result.revision);
        return;
      }
    }
    setTimeout(watch, 2000);
  }

  watch();
})();
