# Privacy

This is a personal, local application. It has no account system, cloud backend,
database, analytics, advertising, automatic updates, or third-party telemetry.

- The Firefox extension reads the current problem and editor code on
  `leetcode.com/problems/*` and `neetcode.io/problems/*` practice pages.
- In a CoderPad mock, the extension reads the editor of the sandbox tab you
  started from, the code each **Run** sends, its console output and the pad ID.
  It watches the page's own execution connection without sending on it, does not
  forward its access tokens, and does not run on interview pads. The problem you
  paste stays in Firefox session storage. The local host sends it to Gemini for
  analysis, and sends code and console output to Gemini Live during tool lookups
  and host-initiated review requests. Session logs record run numbers, status and sizes, not code
  or output.
- Optional CoderPad interview instructions stay in Firefox session storage until
  you click **Stop** or quit Firefox. The local host holds them in memory for the
  interview and sends them to Gemini Live in the system instruction. The brief is
  not sent to problem analysis or written to logs or saved settings. What the
  interviewer says aloud, including follow-ups taken from the brief, appears in
  transcripts and in the recent excerpts sent to the Decisions API.
- Practice logging keeps the problem name and link, timestamps, complete code
  snapshots and test outcomes in Firefox extension session storage. It runs
  without a microphone or Gemini model. **Auto log** checks the local server
  for an active interview before starting. For each logged
  LeetCode attempt the extension reads the site's existing execution request
  and corresponding judge response for test inputs, comparisons, outputs and
  errors. It makes no additional site requests. Both sites' visible results
  may also appear in the log. **Auto log** remembers the first edit time in
  the tab and discards a log if its only attempt is an accepted submission.
  Otherwise, an accepted submission or **Stop** sends the
  plain-text report to the local Firefox helper, which writes it under
  `host/logs/no-mic/`. **Auto log** also saves the previous automatic report
  when you run or submit in another problem or tab. The session
  copy is cleared after the helper confirms the save. Reports contain code
  and test data as written, including any comments or secrets in them.
- At each interview start, the local host sends the complete supplied problem
  statement and constraints to Gemini Helium (with Gemini 4 Hydrogen fallback) in one background request. The
  request uses structured output and medium thinking, and does not enable
  Google Search or any other built-in Gemini tool. The model-generated dossier
  may be wrong; it includes confidence and assumptions and is not externally
  verified.
- The local host sends the resulting private interviewer dossier, code when
  requested through the interview tools or a host-initiated review, microphone audio, and conversation
  context to the configured Gemini Live model. If analysis fails, the Live
  interview continues neutrally and no paid fallback is attempted.
- The host also sends the latest candidate utterance, up to six recent
  transcript excerpts, an outstanding interviewer question, pending review and
  playback status, interview mode and phase, clarification and editing flags and time since
  the last edit to the Gemini Decisions API (Gemini Decision 2 by default).
  After a review plays, a separate Decisions request checks relevance using up to
  500 characters each from the original request and spoken reply. These requests omit
  raw audio and editor contents. Intent, mode, latency and fallback events
  are recorded in the local session log.
- The user is responsible for accepting Google's free-tier data handling before
  using a Gemini API key with this project.
- The Gemini API key remains in the local `host/.env` file and is never sent to
  or stored by the extension.
- No raw microphone audio is written to disk.
- Firefox saves the Automatic Focus preference locally. The failure notice
  is a bundled synthetic voice clip containing only fixed instructions.
- Local token-usage JSONL logs are written under `host/logs/interview/`, and a readable
  speaker-labelled transcript is written under `host/transcripts/` when an
  interview ends. The private solution dossier and any source list are not
  written to either artifact; no source list is created by analysis.
- Log redaction excludes API keys, resumption handles, raw audio bytes,
  environment variables, and secret-bearing headers.
- No data is sent to OpenAI.
- Interview data travels to the local host over loopback HTTP at `127.0.0.1`.
  Firefox Native Messaging handles folder selection and server startup locally.
  The launcher stores the host folder in `%LOCALAPPDATA%\AIInterviewer\host.json`.
  The **Launch on Start** and **Auto log** preferences are stored in Firefox
  extension storage.
- The extension is intended for unlisted, self-distributed Mozilla signing and
  is not a public AMO listing.

The host is bound to `127.0.0.1`, but the user should still protect the Windows
machine and the `.env` file containing the API key.
