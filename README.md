# LeetCode AI Interviewer

A Windows app for voice-based mock interviews on LeetCode, NeetCode and a personal CoderPad sandbox,
and silent practice logs on LeetCode and NeetCode. The
project follows the implementation brief in
`C:\Users\Andrew\Downloads\Project_Overview.md`.

For recurring issues, see the [changelog and regression tests](CHANGELOG.md).
It records why behavior changed, which fixes were reversed, and what to retest.

The application has two local pieces:

- `extension/`: a Mozilla-signed, self-distributed Firefox WebExtension that
  reads the active practice problem and complete editor buffer;
- `host/`: a Python localhost application that owns audio, Gemini Live,
  statement-based problem analysis, interview state, timing, hint authorization,
  and JSONL session logs.

The host binds only to `127.0.0.1`. The extension and host must use the same
configurable port, defaulting to `8765`.

## Practice without a microphone

Use the signed Firefox extension and the local Firefox helper. To install or
update just the helper, run `python -I native/install.py` from this checkout
on Windows. The helper writes the report when you stop. Silent practice
does not start the interview server, open the microphone or contact Gemini.

1. Open a problem on LeetCode or the Question tab on NeetCode. Wait for the
   editor to load and click **Start Log** in the popup.
2. Close the popup and solve the problem in that tab. Each **Run** or **Submit**
   records a separate copy of the full editor, including comments and off-screen
   lines. Wait for the site to display each result before the next attempt.
3. An accepted **Submit** automatically saves the report and stops logging,
   even with the popup closed. Passing a **Run** or failing a submission keeps
   the log open. Click **Stop** to save early.

Enable **Auto log** under **Advanced → Local server** to start a practice log
with the first **Run** or **Submit** whenever an interview is inactive. The
report starts at the first editor change observed on that problem in the tab,
or at the first attempt if no edit was observed. Opening a page or editing
alone creates no file. If the first attempt is an accepted **Submit**, Auto
log closes without saving, even if you edited the code first.

The first attempt includes its code and result. If you run or submit in another
problem or tab, Auto log saves the unfinished report first and starts a
separate report with that attempt. If saving fails, the previous log stays
open. Click **Stop** to retry, then run or submit again on the new problem.

The helper writes `Practice-<problem>-<time>.txt` under `host/logs/no-mic/`
in the configured host folder. If saving fails, the log stays active so you
can fix the problem and click **Stop** to retry.

On LeetCode, the extension reads the site's existing Run or Submit result and
records failed case numbers, inputs, actual and expected outputs, and error
messages when supplied. The visible results panel is a fallback on LeetCode
and the source on NeetCode. When a judge reports only a passed count and stops at the
first failure, the remaining cases are marked as failed or not evaluated.
An unavailable or pending result keeps its code snapshot. The active log
belongs to one tab and problem. If you used **Start Log** manually, click
**Stop** before switching problems. Save any active log before quitting
Firefox. Closing the popup is safe.

## CoderPad sandbox mock

Bring your own problem and write Python 3 in your personal
[CoderPad sandbox](https://app.coderpad.io/sandbox). The extension runs only on
`app.coderpad.io/sandbox`, never on interview pads.

### Set up

1. Restart the local host so it runs 0.1.8 and load extension 0.1.23.
2. Firefox does not grant a site that an update adds. Open the popup and click
   **Allow CoderPad sandbox access**.
3. Reload the sandbox tab.

### Run a mock

1. In the sandbox, choose the single-file **Python 3** language (not Python
   Project or Python 2) and wait for the editor.
2. Open the popup on that tab and paste your problem. The first line becomes the
   title. The draft survives closing the popup until Firefox exits. You can add
   [interview instructions](#interview-instructions) below it.
3. Click **Start Interview**. Only that tab is observed, and you can switch tabs
   freely.
4. Say "ready to test" when you finish. Propose your own tests first. For each
   case, predict the output, press **Run**, and explain any difference.
5. Click **Stop** to end the session and observation.

The editor is streamed as numbered revisions, including off-screen lines. Each
Run records the exact code the sandbox sent, with its console output,
tracebacks, stops and CoderPad halts. Output stays with the code that ran, even
if you edit before it finishes. A run that cannot be matched to code is flagged
on the toolbar icon and in the popup. The interviewer asks you to run it again
when you next talk about it, without interrupting you.

The interviewer offers no hints unless you ask, for example "Can I get a hint?"
"I'm stuck" on its own does not count. Printed text such as "all tests passed"
is only console output. The sandbox has no verdicts.

Sync pauses if the selected tab leaves the sandbox, shows a different pad or
switches away from Python 3, and resumes when it returns. Closing the tab ends
observation for that mock. A **!** on the toolbar icon means sync is paused or
the last run could not be matched, and the popup says which.

### Interview instructions

**Interview instructions (optional)** is a private brief for one mock, up to
20,000 characters. It can set the opening, follow-ups, discussion and debrief.
You control timing. When a stage has nothing left to ask, the interviewer is
told to say "Got it." and wait. Say these to move on, even while it is silent
in Focus:

- "Base saved" when your first solution is done.
- "Discussion" to start the discussion.
- "Debrief" to get feedback.

Say the phrase on its own, for example "Okay, base saved." The base problem
stays as you pasted it. The hint rules, code and Run sync and the limits on
correctness claims still apply. A debrief may name bugs and better approaches,
because you asked for feedback. The host tracks stage changes, delivered
follow-ups, candidate-reported completion and recent discussion questions for
the current mock. Stage commands only move forward. The interviewer must fetch
this state at stage handoffs. Repeated requests to save the base and closely
matching completed assignments are screened during follow-up handoffs.
The model still interprets the brief and evaluates the answers.

The brief goes only into the live interviewer's system instruction. Problem
analysis, hint preparation, logs and saved settings do not receive it, so a hint
during a follow-up still comes from the base problem. Transcripts record what is
said aloud, including follow-ups the interviewer asks. A blank box changes
nothing. The draft survives closing the popup, and **Stop** clears it while the
pasted problem stays.

### Sandbox limits

- Only **Run** (button, Ctrl+Enter or Ctrl+S) is captured. Commands typed into
  the console prompt are not.
- Sandbox tabs in one Firefox profile share a pad. Edits made in a second
  sandbox tab appear in the selected tab and are captured. Runs started there are
  flagged instead of read.
- Capture relies on the sandbox's editor object and execution socket. If
  CoderPad changes them, the popup reports an unavailable editor or runs stop
  appearing.

## Voice interview requirements

- Windows
- Desktop Firefox 142 or newer
- Python 3.11 or newer
- Node.js/npm for Mozilla's `web-ext` CLI
- A Google AI Studio Gemini API key with free-tier access
- Headphones or a headset

At every interview start, the host makes background requests to the
`gemini-helium` model (falling back to `gemini-4-hydrogen` if unavailable).
The request uses structured JSON output and medium thinking, but no Google Search
or any other Gemini built-in tool. It analyzes the complete supplied problem statement
and constraints to prepare a progressive Socratic hint ladder. This keeps the request
compatible with ordinary free-tier model usage. It runs concurrently with the configured
Gemini Live voice session, so it does not delay interview startup. The application
never makes an OpenAI request.

## First-time host setup

```powershell
.\setup.ps1
```

Edit `host/.env` and add the key. The default configuration is:

```dotenv
GEMINI_API_KEY=...
GEMINI_MODEL=gemini-live-1
GEMINI_FOCUS_MODEL=gemini-decision-2
GEMINI_VOICE=Kore
GEMINI_THINKING_LEVEL=minimal
LOCAL_HOST=127.0.0.1
LOCAL_PORT=8765
AUDIO_INPUT_DEVICE=
AUDIO_OUTPUT_DEVICE=
LOG_LEVEL=INFO
```

Gemini Live 1 is available on the [Gemini API Free Tier](https://aistudio.google.com/docs/pricing#gemini-live-1).
If an existing `host/.env` specifies an older `GEMINI_MODEL`, set it to
`gemini-live-1` and restart the host to use the new model.

If port `8765` is occupied, set another value such as `LOCAL_PORT=8766`. The
host will not select another port automatically.

Optionally list available PortAudio devices:

```powershell
.\.venv\Scripts\python.exe -m interviewer --list-audio-devices
```

Set `AUDIO_INPUT_DEVICE` and `AUDIO_OUTPUT_DEVICE` to a device ID or name only
when Windows defaults are not appropriate.

## Automatic startup in Firefox

Run `.\setup.ps1` once after upgrading. It detects this checkout's `host`
folder and registers `local.ai_interviewer` under the current user's
`HKCU\Software\Mozilla\NativeMessagingHosts` key. Firefox only allows the
extension ID below to call the launcher. No administrator access is needed.

**Start Interview** reuses a compatible local server or starts one silently,
waits up to 100 seconds for it to listen, checks its protocol and session state,
then rechecks the problem and editor. Windows audio device discovery can
take a minute on a cold start. The popup can close during startup.
**Stop** ends the session, finishes transcript processing, and
shuts down the local server. With automatic launch enabled, **Start Interview**
starts a fresh host with the latest code and settings. If you launch manually,
run `run.ps1` again before the next interview.

Under **Advanced → Local server**, turn off **Launch on Start** to use manual
startup. **Browse** opens the Windows folder picker (requires Python with
Tk support). Choose only a trusted, configured `host` folder because the
launcher executes its virtual environment and interviewer module. Firefox
may close the popup while the picker is open. Reopen it to see the result.
The selection is shared across Firefox profiles in
`%LOCALAPPDATA%\AIInterviewer\host.json` and takes effect on the next server
launch. Rerunning setup updates the launcher and resets the folder to that
checkout. If the checkout moves, rerun setup to repair the virtual environment.

## Manual startup and troubleshooting

```powershell
.\run.ps1
```

Expected output reflects the actual configured port:

```text
LeetCode AI Interviewer host
Listening on http://127.0.0.1:8765
Model: gemini-live-1
Thinking level: minimal
Audio input: Windows default
Audio output: Windows default
Status: ready
```

Use headphones or a headset. The host also pauses microphone forwarding while
interviewer audio plays and for a short acoustic tail, preventing the
interviewer from hearing and interrupting itself. Verbal barge-in is therefore
unavailable while interviewer audio is playing.

## Build and sign the Firefox extension

Install Mozilla's build tool once:

```powershell
npm install --global web-ext
```

Build from the repository root:

```powershell
.\extension\scripts\build.ps1
```

The script generates readable source artifacts under
`extension/dist/leetcode_ai_interviewer-0.1.23.zip`, runs `web-ext lint`, and
keeps the stable Gecko ID:

```text
leetcode-ai-interviewer@local.invalid
```

Use the real Mozilla signing flow for release Firefox:

1. Open the Mozilla Add-ons Developer Hub.
2. Upload the generated ZIP or unsigned XPI.
3. Choose self-distribution / **On your own**.
4. Download the signed `.xpi`.
5. Open the signed `.xpi` in normal release Firefox and approve installation.
6. Use that signed installation for browser integration testing.

Do not use `about:debugging` temporary add-ons, `web-ext run`, or an unsigned
release Firefox installation. Any extension-code change requires a version
increment, rebuild, and newly signed XPI. Host-only Python changes and port
changes do not require re-signing.

## Configure the extension port

Open the extension popup and set **Host port** to the same value as
`LOCAL_PORT` in `host/.env`, then press **Save**. The value is stored in
`browser.storage.local`; changing it does not require rebuilding or signing the
extension.

## Run an interview

1. Wear headphones.
2. If you disabled automatic launch, start `run.ps1` from the repository root.
3. Open a LeetCode or NeetCode practice problem in Firefox. For NeetCode, use the
   Question tab to start the interview and run the updated local host (0.1.2).
4. Wait for the problem description and editor to load.
5. Open the signed extension popup.
6. Choose an **Interviewer voice** before starting.
7. Optionally check the title, language, and code length under **Advanced**.
8. Click **Start Interview** even if the host is offline.
9. Wait for startup. The voice interview starts while the
   host verifies the intended solution and prepares private hints in the
   background.
10. Adjust **Speaker volume** in the extension popup at any time, including while
   the interviewer is speaking.
11. **Automatic Focus while coding** is enabled by default. Clear it in the
    popup to disable automatic entry during this and future interviews.
    With it enabled, five seconds of sustained code editing or recognized
    coding narration starts automatic Focus. Python comments, common examples
    and assertions can be edited while you discuss the problem. For other
    languages, changes to non-whitespace text still count as coding.
    Ask for “one requirement at a time” to take notes, say “next” to continue
    and “I'm ready to code” to end clarification.
    Automatic Focus releases when you ask a question, finish a conversational
    answer or hand back the floor. It also releases four seconds after typing
    activity expires or the last coding narration, whichever is later.
12. Say "enter focus mode" or use **Enter Focus** to stay quiet across pauses.
    A direct question or an answer to the interviewer's question allows a reply
    without leaving explicit Focus. Say "I'm done", "ready to test" or report
    finished testing to hand back the floor. Say "resume conversation" to discuss
    without advancing the phase. Manual mode changes cancel the pending reply.
    The Automatic Focus checkbox preserves manual Focus and pending replies.
13. Edit code normally on either site. Debounced full-buffer updates go to the
    localhost host.
14. Click **Stop** when finished.

While the Live interviewer begins its greeting and neutral opening questions,
the background analysis parses the statement and constraints, considers a
baseline and competing approaches, and builds a private model-generated
dossier. The dossier includes the intended solution, correctness and
complexity guidance, constraint implications, interviewer checkpoints, common
wrong turns, confidence, assumptions, and three progressively stronger hints.
The state tool shares evaluation guidance and target complexity with Live.
The intended solution and hint list stay on the host. All sites require an
explicit spoken request for each hint, subject to the cooldown. Until analysis
is ready, solution-specific judgments and hints are prohibited.

Voice sessions sync the editor and can inspect its latest contents on demand.
LeetCode and NeetCode judge results are captured only for silent practice
logs. In a voice interview, tell the interviewer the Submit verdict. Acceptance
and the complexity of the implementation are evaluated separately.

If background analysis fails, the voice interview continues in neutral mode.
The popup and session status report the analysis failure separately from the
Live session status. No paid fallback is attempted, and no source list is
created or stored.

The host sends recent transcript excerpts, the outstanding question, review
and playback status, and editor activity metadata to
[Gemini Decision 2](https://ai.google.dev/gemini-api/docs/decisions) through the
Decisions API for each spoken turn that needs classification. A separate
bounded check compares a played review with its original request. If that
check is unavailable, the host uses its local progress and playback checks.
`GEMINI_FOCUS_MODEL` must support Decisions choice questions. This uses
additional Gemini API quota. The host buffers Live audio during classification
and falls back to local rules after 1.5 seconds or a model error. In Focus the
fallback allows clear directed requests and explicit handoffs. Check
`focus_decision` and `focus_decision_error` in the session log to see the
intent, response permission, latency and fallback source.

Open **Advanced → Decision Classifications** beside **Local server** to watch
the latest result in a separate window. Each bar shows the probability for
the intent described below it. The winning label and percentage appear in
bold. The window updates after each model call and makes no extra Gemini
requests. If the call fails, the window marks the local fallback and clears
the percentages. Turns handled entirely by local rules leave the last result
in place.

The dot in that window shows the voice interviewer's state. **Listening**
means normal conversation, **Focused** means quiet coding mode, **Thinking**
means the host is waiting for a decision or audio, and **Speaking** means
the output callback is consuming interviewer audio. Thinking does not measure
Gemini's internal reasoning time. Reviews can also show **Reading code**,
**Generating feedback**, **Retrying** or **Review unavailable**.

Normal speech ends after 1,200 ms of silence or 2.5 seconds while editing code.
After 25 seconds of continuous activity an 800 ms pause ends the turn.
Speech detection requires 4 of 6
voiced frames, increasing to 8 of 10 while waiting for an answer. New sounds
hold the reply until words confirm an interruption or the sound ends.
The host temporarily pauses microphone forwarding during the
opening greeting and a requested debrief. If a direct question or handoff
gets no playback, the host requests at most one repeat. Explicit mode
changes and new requests cancel pending replies. A repeated question or
check-in can recover the outstanding review.

A short acknowledgment such as “Okay” leaves the current mode unchanged.
Code inspections, performance reviews and debriefs require a fresh state lookup.
A progress announcement keeps the review pending until the result plays.
When Live has not started a lookup or a response, the host can send the
current tool result with the original request. Missing replies get at most
one automatic retry. If a review still fails, a fixed local voice notice
plays through the same speaker and volume control. Say “try again” to repeat
the original request. The log records timing, voiced duration
and typing state in `voice_activity`. A `speech_unconfirmed` event means
the previous turn was preserved at the end of activity. A transcript can
still arrive later. A `speech_without_transcript` event marks a new turn
that still had no words when the classification wait ended.

Each `audio_delivery` event gives cumulative PCM byte counts for its turn.
Use the latest snapshot per turn. Generated counts audio received from Live,
buffered counts audio admitted to the queue, and played counts audio read
by the output callback before volume scaling. Discarded includes rejected
audio and cleared buffers. A muted or disconnected speaker can still show
played bytes. No raw audio is written to these events. New transcripts label
each interviewer segment as played, partially played, not played, or playback
unknown using its own `segment_delivery` record. A partially played segment
shows its full generated text. Older logs without segment IDs keep their
original transcript format.

The host sends the problem, current code when requested by the model tool,
microphone audio, private interviewer dossier, and conversation context to
Gemini. The Live session uses local voice activity detection, input/output transcription, native
audio, conservative response holding, focus-mode output suppression,
context-window compression, and session resumption. One
JSONL log with machine-local timestamps is written under `host/logs/interview/` per
interview; the private solution dossier, API keys, resumption handles, and raw
audio are not logged. When the interview ends, the latest JSONL log is converted
to a readable speaker-labelled transcript under `host/transcripts/`. The
logical transcript name follows `MM-DD-YYYY---HH:MM` using the timestamp in the
log filename and uses a `.txt` extension. Windows does not permit `:` in a
normal filename, so Windows writes the minute separator as `-` on disk (for
example, `08-24-2026---08-12.txt`).

## Tests and checks

From the repository root:

```powershell
python -m pytest -q host/tests tests
node --test tests\extension_*.test.js
node --check extension\background.js
node --check extension\content.js
node --check extension\page_bridge.js
node --check extension\practice_capture.js
node --check extension\leetcode_results.js
node --check extension\practice_log.js
node --check extension\popup\popup.js
node --check extension\popup\decisions.js
node --check extension\coderpad_bridge.js
node --check extension\coderpad_content.js
node --check extension\coderpad_session.js
```

The Python tests cover state versioning, port/configuration validation,
localhost endpoints, the single tool-free structured analysis request, dossier validation,
hint timing, tool authorization, audio buffering and device failure, Live
configuration, interruption handling, usage logging, logging redaction,
transcript formatting and shutdown generation, and mocked session renewal. The
extension tests verify
problem extraction failure/success, complete code payloads, bridge-message
validation, default port `8765`, port validation and storage, host-offline
messaging, and that subsequent requests use the saved port. Practice tests
cover snapshots, result parsing, host isolation and saving local reports.
CoderPad tests cover the sandbox's execution protocol, revision numbering, run
matching, pause and resume, tab isolation, the hint and audio rules, and printed
success text. All of them run offline with fake Gemini sessions.

## Manual release validation

After installing the Mozilla-signed XPI in release Firefox, verify one Python
problem and one Java problem, comments and off-screen code, a language switch,
navigation between problems on both sites, host offline/restart, default and alternate ports,
and an intentionally incorrect then corrected extension port. Run the voice
checks for explicit hint requests (exactly one short Socratic question when
the gate permits it), silence without unsolicited help, interruption while model
audio is playing, and a 25–30 minute session crossing a normal Live connection
renewal. The interview itself has no automatic duration limit. These checks
require the user's Gemini API key and signed XPI installation; the automated
suite uses fake Live sessions and cannot prove external service behavior.

## Known limitations

1. Supported platforms are LeetCode, NeetCode and the CoderPad sandbox in Firefox for Windows.
2. Voice interviews require headphones or a headset.
3. Changes to either site's page layout or editor may require compatibility updates.
4. Gemini model availability depends on your API project. The primary analysis model is `gemini-helium`
   with `gemini-4-hydrogen` fallback.
5. The application stops when Live session quota is unavailable. If the single
   statement-based analysis request reaches a Gemini rate limit or project
   quota, the interview continues in neutral mode without precomputed hints.
6. Test details depend on the judge data and results UI available in **Start Log** mode.
7. Voice interviews generate transcripts without a practice report.
8. The dossier is model-generated from the supplied statement and constraints;
   it is useful but not externally verified and cannot be guaranteed correct.
9. No theoretical guarantee can prevent every possible model-policy violation,
   although the private dossier, hint timing, tool gate, prompt rules, and acceptance
   tests substantially constrain assistance.
10. Only one interview can run at a time.
11. Changing to another practice problem requires stopping and starting a new
    interview.
12. The localhost host and Firefox extension must be configured with the same
    port.
13. There is no automatic port discovery in the MVP.
