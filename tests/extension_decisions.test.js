const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

test("the viewer follows each revision, moves the winner and clears unavailable scores", async () => {
  const rows = [];
  const messages = [];
  const elements = {
    status: { dataset: {} }, model: {}, updated: {}, notice: {},
    intents: {
      replaceChildren() { rows.length = 0; },
      append(row) { rows.push(row); },
    },
    "intent-row": { content: { firstElementChild: { cloneNode() {
      return {
        label: {}, prompt: {}, probability: {}, bar: { style: {} },
        querySelector(selector) { return this[selector.slice(1)]; },
        setAttribute(key, value) { this[key] = value; },
      };
    } } } },
  };
  let next;
  const runtime = {
    sendMessage(message) {
      messages.push(message);
      return new Promise((resolve) => { next = resolve; });
    },
  };
  const source = fs.readFileSync(path.join(__dirname, "../extension/popup/decisions.js"), "utf8");
  vm.runInNewContext(source, {
    document: { getElementById: (id) => elements[id] },
    browser: { runtime },
    setTimeout() {},
  });
  async function update(revision, choice, probabilities, source = "gemini", extra = {}) {
    next({
      ok: true, running: true, revision, model: "test",
      voiceStatus: ["", "listening", "thinking", "speaking", "focused", "focused"][revision],
      automaticFocus: revision === 5,
      criteria: { self_talk: "Debugging aloud.", question: "Asking for help." },
      decision: { choice, probabilities, source, updatedAt: Date.now() },
      ...extra,
    });
    await new Promise((resolve) => setImmediate(resolve));
  }

  await update(1, "question", { question: 0.75, self_talk: 0.25 });
  assert.equal(elements.status.textContent, "Listening");
  const [selfTalk, question] = rows;
  assert.equal(selfTalk.label.textContent, "Self talk");
  assert.equal(selfTalk.prompt.textContent, "Debugging aloud.");
  assert.equal(question["aria-current"], "true");
  assert.equal(question.probability.textContent, "75%");
  assert.equal(question.bar.style.width, "75%");
  await update(2, "self_talk", { self_talk: 1, question: 0 });
  assert.equal(elements.status.textContent, "Thinking");
  assert.match(elements.status.title, /Waiting for a decision/);
  assert.equal(selfTalk["aria-current"], "true");
  assert.equal(question["aria-current"], "false");
  assert.equal(question.probability.textContent, "0%");
  await update(3, "question", {}, "fallback");
  assert.equal(elements.status.textContent, "Speaking");
  assert.match(elements.notice.textContent, /Local fallback/);
  await update(4, "question", {}, "fallback");
  assert.equal(elements.status.textContent, "Focused");
  assert.match(elements.notice.textContent, /resume conversation/);
  await update(5, "question", {}, "fallback");
  assert.match(elements.notice.textContent, /Automatic Focus/);
  assert.ok(rows.every((row) => row.probability.textContent === "—" && row.bar.style.width === "0%"));
  assert.deepEqual(messages.map((m) => m.after), [null, 1, 2, 3, 4, 5]);
  let revision = 5;
  for (const [reviewStatus, label] of Object.entries({
    reading: "Reading code", generating: "Generating feedback", retrying: "Retrying", unavailable: "Review unavailable",
  })) {
    await update(++revision, "question", {}, "gemini", { voiceStatus: "thinking", reviewStatus });
    assert.equal(elements.status.textContent, label);
  }
  assert.match(elements.notice.textContent, /try again/);
  await update(++revision, "question", {}, "gemini", { voiceStatus: "listening", clarifying: true });
  assert.match(elements.notice.textContent, /One requirement/);
  next({ ok: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.status.textContent, "Offline");
  assert.ok(rows.every((row) => row["aria-current"] === "false"));
});
