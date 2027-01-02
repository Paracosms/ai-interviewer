# AI Interviewer changelog

Look up the symptom before changing the behavior. Entries use the **Firefox extension version** as the heading. The Python host can change independently. Dates identify the work or local build, not Mozilla signing or installation.

| If this happens again | Start here | Also check |
| --- | --- | --- |
| The interviewer cuts me off or waits too long | [Speech timing](#speech-timing) | [The 700 ms rollback](#host-016) |
| I keep saying “Hello” or a review never arrives | [Review recovery](#review-recovery) | [Missing replies](#missing-replies) and [earlier playback fixes](#host-015) |
| Taking notes triggers Focus or Focus swallows an answer | [Taking notes](#taking-notes) | [Focus and conversation](#focus-and-conversation) and [first decision classifier](#0112) |
| A follow-up repeats or the debrief changes the rules | [Review and stage tracking](#review-and-stage-tracking) | [Private instructions](#0120) |
| Practice logs are missing or belong to the wrong problem | [Problem switching](#0118) | [Capture](#0117) and [saving](#0116) |
| The interviewer sees old code or audio stutters | [Editor and playback history](#0110) | [Current audio tests](host/tests/test_audio_io.py) |

## Unreleased

Add new issues here until the affected extension and host versions are known. Follow the [entry format](#adding-an-entry).

**2027-01-01 · Auto log timing and cleanup submissions.** Removing debug prints and resubmitting after a solve produced a second, seconds-long report. [First-attempt capture](#0117) used Run or Submit as the start time and saved even a single accepted submission. It missed time spent editing before execution.

Auto log now remembers the first Monaco edit in the tab for that problem. Run or Submit still opens the log and supplies the fallback time. A first-attempt accepted submission clears the automatic log without writing a file. Manual logs, retries and [unfinished problem switches](#0118) still save.

Simulated checks cover [edit timing](tests/extension_page_bridge.test.js), [resetting the timestamp](tests/extension_practice_capture.test.js) and [saving and discarding](tests/extension_port_handling.test.js). Live Firefox check pending on both sites. Edit, wait, Run and submit successfully. Verify the report starts at the edit, then remove a print and resubmit successfully. Only the original report should exist.

## 0.1.23

**Host 0.1.8 · 2026-12-31 · CoderPad**

### Taking notes

The December 31 mock entered automatic Focus 24 times, 16 from typing. A spoken constraint was classified as implementation. The [0.1.22 delay](#focus-and-conversation) still treated comment edits as implementation and CoderPad could suppress discussion after a single keystroke.

- [Editor state](host/interviewer/state.py) compares Python statements without comments. Common examples and assertions stay conversational. Five seconds of sustained code editing or coding narration can still enter Focus. Other languages use text changes. The popup saves **Automatic Focus while coding** locally. Disabling it leaves manual Focus and outstanding answers intact.
- Asking for one requirement at a time starts clarification. Ask for the next item or say “I'm ready to code” to finish. The host suppresses automatic entry during clarification. Live is instructed to correct restatements before advancing and to probe unsupported complexity, retry and benchmark claims. The [1,200 ms pause](#host-016) stays in place during notes, with the [existing long-turn exception](#speech-timing).
- Regression checks cover [notes, narration and clarification](host/tests/test_review_recovery.py), [CoderPad conversation](host/tests/test_coderpad.py), [active preferences](host/tests/test_http_api.py) and [saved preferences](tests/extension_port_handling.test.js).

### Review recovery

All 11 classified inspections had playback permission. Three progress announcements escaped the [0.1.22 preamble checks](#missing-replies). Nine `missing_state` events and three `review_unavailable` resets showed another failure path. A review could exhaust its retry and end silently. The first debrief request discarded about 33 seconds of generated audio. Those counters do not establish what the discarded speech said.

- The [controller](host/interviewer/focus.py) retains the request through progress, repeated check-ins and connection rotation. It recognizes questions embedded in narration and more [stage commands](host/interviewer/turn_taking.py). After a substantive review plays, Gemini Decisions checks whether it addressed the original request. A failed classification falls back to local checks.
- If no lookup or response has started after a 500 ms grace period, the [host](host/interviewer/gemini_session.py) can send the current restricted tool result with the request. Recovery refreshes the snapshot. Late lookups cannot approve earlier audio. Unverified streams have a 12-second limit per attempt, with one automatic retry. Verified playback may finish. On failure a local voice notice asks the candidate to say “try again”. The [viewer](extension/popup/decisions.js) shows lookup, generation, retry and failure.
- [Recovery tests](host/tests/test_review_recovery.py) cover progress without a result, new requests during verification, stale revisions, disconnects, retries and unavailable audio. [Earlier voice cases](host/tests/test_voice_regressions.py) still reject stale debriefs and verify the local notice. [Viewer tests](tests/extension_decisions.test.js) check status changes.

**Verification.** 236 Python and 98 JavaScript tests passed. Firefox lint reported no issues. Offline checks recognized all six progress announcements in the December 31 session. The unsigned ZIP contents matched the extension source. No private session data was added to the fixtures.

**Live check still needed.** On Firefox with the updated host, ask for one requirement at a time, type comments for ten seconds and confirm that conversation continues. Switch to coding, ask for a test review while typing and follow up before the result. Expect one specific answer. Pause editor sync and request another review. Check the voice notice and viewer, restore sync and say “try again”. End with a spoken debrief. Live pacing, model relevance judgments, device playback and end-to-end latency remain unverified.

## 0.1.22

**Host 0.1.7 · 2026-12-30 · Compare Version Numbers, CoderPad**

The 46m 56s mock contained seven “hello” checks and two other explicit requests for overdue feedback. Three hellos were inside longer speech segments, so the count alone cannot tell us how many replies were lost. The session log showed two typing-triggered Focus periods totaling 35m 34s. All 48 turns labeled as questions had permission to play. Permission, generation and playback are separate events.

### Missing replies

Regression cases live in [test_voice_regressions.py](host/tests/test_voice_regressions.py). Search for the test names below. The [Focus controller](host/interviewer/focus.py) owns playback permission, outstanding requests and retries.

| Symptom and evidence | What changed | Regression test |
| --- | --- | --- |
| Reviews stalled for 41–87 seconds. The previous detector missed all ten “Let me…” preambles. | Keep the request pending across a preamble, acknowledgment or code lookup. Accept a result in the same utterance. Retry missing feedback once. | `test_review_preambles_need_a_result`, `test_missing_followup_retries_once_after_audible_progress_and_ignores_noise` |
| At 15:33 the line 68 review timed out with 9.14 seconds of feedback queued. A possible interruption had paused playback. | Give a held queue time to drain after unconfirmed speech. A check-in can recover the original request. Confirmed new requests still supersede it. | `test_line_68_lookup_survives_noise_expired_deadline_and_hello`, `test_check_in_does_not_replace_the_outstanding_request` |
| The transcript showed the whole answer even when only the introduction played. | Match each generated segment to its own callback byte counts. [New transcripts](host/interviewer/transcript_utils.py) label played, partially played, not played or unknown. Only fully played substantive replies enter interviewer history. | `test_transcript_separates_preamble_from_unplayed_or_partial_answers` |

**Diagnostic limit.** Callback consumption cannot establish what reached a person's ears. Partial segments retain the full generated text. Older logs lack segment IDs and keep their original formatting.

### Focus and conversation

- **Typing made silence persist through discussion.** Automatic Focus starts after five seconds of sustained typing, up from two, or on recognized coding narration. It releases four seconds after typing activity expires or the last narration, whichever comes later. A directed question resumes conversation. Explicit Focus survives idle time and allows an answer without leaving quiet mode. Check `test_automatic_focus_relaxes_but_explicit_focus_survives_silence` and [typing and manual overrides](host/tests/test_focus.py).
- **At 15:13:42 a complete complexity answer was classified as discussion and 4.16 seconds of audio were discarded.** The classifier now gets the outstanding question, pending review and prior playback status. It distinguishes answers, inspections, feedback, check-ins and test handoffs. Answering an interviewer question can get a reply in either Focus mode, even while typing. Check `test_complexity_answer_gets_the_floor_even_while_typing`.
- **The status was ambiguous.** The [decision window](extension/popup/decisions.js) explains automatic and explicit Focus. Thinking means the host is waiting for classification or audio. The probability chart can still show an earlier model call when local rules handle a turn. Check [viewer tests](tests/extension_decisions.test.js).

### Speech timing

The speech detector grouped some explanations and follow-up checks into single activities lasting up to 103 seconds. Short bursts now need four consecutive voiced frames to reset the silence counter. Ordinary turns retain **1,200 ms** of silence, or **2,500 ms** while typing. After **25 seconds** of activity, an **800 ms** pause can end the turn in either mode.

**Live retest needed.** This reintroduces a shorter pause for long explanations after the [earlier rollback](#host-016). The [VAD tests](host/tests/test_local_vad.py) cover a 16-second explanation and a 30-second walkthrough with clicks. Test a deliberate mid-thought pause after 25 seconds, both typing and hands-off. Check for premature replies as well as merged questions before lowering any threshold.

### Review and stage tracking

| Report | Change and limit | Coverage |
| --- | --- | --- |
| “All cases pass… good to go” was classified as coding. The interviewer then asked for the saved base again and repeated the malformed-input task. | A test handoff can end coding. [Mock progress](host/interviewer/state.py) tracks the saved base, delivered extensions, reported completions and recent discussion questions. Briefed stages advance only forward. Duplicate screening recognizes closely worded repeats and can miss paraphrases. | `test_testing_handoff_preserves_followup_scope_and_ignores_repeat_base_command`, [mock lifecycle](host/tests/test_interview_instructions.py) |
| The debrief used stale evidence and faulted the candidate for a later requirement. | Recognized inspections, feedback and debriefs need a fresh lookup before generation. A late lookup cannot validate earlier audio. The prompt separates base obligations from later extensions. | `test_stale_and_missing_state_cannot_authorize_a_debrief`, `test_verified_review_streams_and_late_lookup_cannot_validate_old_audio` |
| The problem was off-screen. The interviewer suggested converting a whole split list with `int`, repeated pytest advice and accepted vague CI/CD answers. | [Runtime instructions](host/interviewer/gemini_session.py) request a complete spoken contract, API checks, a different clarification when stuck, and concrete evidence before accepting an answer. Hint restrictions still apply. | [Prompt assertions](host/tests/test_gemini_session.py) check the instructions. Live answer quality remains unverified. |

**Verification.** 214 Python tests and 96 JavaScript tests passed. Firefox lint found no issues. Offline checks against the original log recognized all ten preambles and both repeated requests. The tests used simulated Gemini responses and local playback buffers. The model versions stayed unchanged.

To rerun the focused checks from the repository root in PowerShell, use

```powershell
host\.venv\Scripts\python.exe -m pytest -q host/tests/test_voice_regressions.py host/tests/test_focus.py host/tests/test_local_vad.py host/tests/test_interview_instructions.py host/tests/test_gemini_session.py
node --test tests/extension_decisions.test.js
```

## 0.1.21

**2026-12-29 · Two host revisions shared this extension.** The sequence comes from the retained December 29 voice support conversation, the two session logs and the local extension package. The host revisions were not separately tagged in Git.

### Host 0.1.6

**Move Zeroes, 18:07.** The user reported being cut off and waiting for an unexplained final analysis. The session logged 25 model interruptions in 19m 28s, compared with 11 in the preceding 38m 41s mock. These counts cannot establish who interrupted whom. The user explicitly requested a return to **1,200 ms**.

- Restored the normal pause from 700 to 1,200 ms, including long explanations at the time. Added speech diagnostics. Short acknowledgments preserve mode. Unconfirmed activity preserves pending answers. Promised updates get one retry. See [Focus tests](host/tests/test_focus.py) and the [later timing exception](#speech-timing).
- Required explicit spoken help requests across sites. Kept the intended solution out of Live's state tool and strengthened complexity checks. See [tool tests](host/tests/test_interview_tools.py).
- **Still separate.** A voice interview does not receive LeetCode acceptance events. Startup analysis reads the problem statement. A final code review can require new work even after a successful submission. Automatic solution analysis on acceptance was discussed only.

### Host 0.1.5

**16:17 mock.** The server was running, but the greeting was inaudible and later replies appeared to stall. Generated audio alone could not establish playback. The interviewer also missed a sorting-cost error.

- Added generated, buffered, played and discarded byte counts. Protected the greeting and requested debrief, strengthened interruption confirmation and added one retry for missing direct replies. The viewer began showing live voice state alongside classification probabilities. See [session tests](host/tests/test_gemini_session.py).
- Strengthened debrief guidance on operation costs and counterexamples. Reduced ordinary silence from 1,200 to 700 ms to improve latency. **Reversed in host 0.1.6** after the next mock. Keep playback buffering and speech-end detection separate when diagnosing delays.

## 0.1.20

**Host 0.1.4 · 2026-12-29 · `5c67209`.** The CoderPad planning chat asked how to vary the mock each day with only one problem field. Added [private session instructions](CoderPad-optional-instructions.md) for the opening, follow-ups, discussion and debrief. Preserve the brief on reconnect, clear it on stop and exclude it from problem analysis, logs and saved preferences. [Isolation tests](host/tests/test_interview_instructions.py).

## 0.1.19

**Host 0.1.3 · 2026-12-29 · `01df12b`.** The [CoderPad handoff](coderpadHandoff.md) documents practice with a supplied problem in the personal Python sandbox. Bind console output to the revision that ran, surface sync loss and distinguish printed results from a judge verdict. [Sandbox tests](host/tests/test_coderpad.py). The older handoff reflects the hint rules of its time.

## 0.1.18

**2026-12-28 · Auto Log report · `d37dbf2`.** Merge Intervals attempts were missing while Meeting Rooms reports kept appearing. A new Run after an accepted submission opened another automatic log. Its failed result left that log active for 42 minutes and blocked the next problem.

Validate the new problem, save the old automatic log, then capture the first attempt and result under the new binding. Preserve manual logs and retain an automatic log when saving fails. The lost attempts were never captured. See [switching and save failure](tests/extension_port_handling.test.js), [first result](tests/extension_practice_capture.test.js) and [stale editor detection](tests/extension_content.test.js).

## 0.1.17

The changes for **0.1.15–0.1.17** were reconstructed by comparing consecutive local Firefox ZIPs. Git groups them with 0.1.18. The original reports were unavailable.

Added opt-in Auto Log. Capture the first Run or Submit even when its result arrives during startup. Skip active voice sessions. [Binding tests](tests/extension_port_handling.test.js).

## 0.1.16

Save and stop automatically on an accepted submission. A passing Run or failed Submit keeps logging. Save the final result once and retain the report on save failure. [Save tests](tests/extension_port_handling.test.js).

## 0.1.15

Added judge-result matching, failure details and native report saving. Preserve input boundaries and counterexamples when a later update contains only totals. Leave the site's response readable. [Capture tests](tests/extension_practice_capture.test.js).

## 0.1.14

**2026-12-25 · `95ed1ff`.** Added the [decision viewer](tests/extension_decisions.test.js) to expose intent probabilities without extra inference requests. A fallback must clear stale probabilities.

## 0.1.13

**2026-12-25 · `32325fd`.** Added microphone-free practice logging. Preserve complete editor snapshots and repeated attempts independently of voice interviews. [Practice tests](tests/extension_practice_capture.test.js).

## 0.1.12

**Host 0.1.2 · 2026-12-23–24.** Added [local host launch](tests/test_launcher.py) from Firefox, including health checks and warm-start handling (`a5120b4`). Moved [Focus classification](host/tests/test_focus.py) to Gemini Decisions with a bounded wait and local fallback (`a6c6edf`). Two seconds of typing originally entered Focus. See [0.1.22](#focus-and-conversation) before restoring that threshold.

## 0.1.11

**Host 0.1.2 · 2026-12-23 · `acad948`.** Added NeetCode and switched to Gemini Live 1. Use the Question tab, exclude hints from the statement and read the active editor. [Statement tests](tests/extension_content.test.js) and [editor tests](tests/extension_page_bridge.test.js).

## 0.1.10

**Host 0.1.1 · 2026-08-26–09-07.** Multiple commits shared this version. These entries describe Git changes and the failures their tests exercise.

| Area | Change history | Current checks |
| --- | --- | --- |
| Stale or slow editor sync | Prefer the visible Monaco model, accept a revision reset from a new source, retain the same problem on submission URLs, cache descriptions and throttle editor updates. `d5cba46`, `b66cbf0`, `d806d97` | [Bridge](tests/extension_page_bridge.test.js), [state](host/tests/test_state_updates.py) |
| Stuttering versus delay | Increased playback prebuffer to one second for jitter, then reduced it to 250 ms for responsiveness. Short completed turns must drain below the threshold. `7970be9`, `b66cbf0` | [PCM buffer](host/tests/test_audio_io.py) |
| Cutting off explanations | Local speech detection introduced 1,200 ms normally and 2,500 ms while typing. A later shortcut halved the wait after 15 seconds. `3f03fe0`, `b66cbf0` | [Rollback](#host-016), [current timing](#speech-timing) |
| Analysis errors and long sessions | Bounded transient retries, removed an artificial 60-second analysis timeout, separated planned reconnections from failures and kept ending the interview under user control. `a15a40b`, `a54cc46`, `d5cba46`, `d806d97` | [Analysis](host/tests/test_problem_analysis.py), [host lifecycle](host/tests/test_host_manager.py), [Live](host/tests/test_gemini_session.py) |

## Earlier Git milestones

**Host 0.1.0 · 2026-08-23–25.** The repository starts at 0.1.0 (`9282c86`). The available commits establish these milestones. Missing version numbers have no separate release evidence here.

- **0.1.9** added Focus, voice controls and microphone suppression during playback. A failed LeetCode Run briefly allowed one interjection in Focus. That exception and the voice Run-result integration were removed in `080dd7d`. Background analysis later moved to structured requests without search tools. `731a2a3`, `d222644`.
- **0.1.7** added adjustable speaker volume. `bee8a01`.
- **0.1.6** added background problem analysis and speaker-labeled transcripts. `6eb89e5`.
- **0.1.4** improved playback continuity, multi-turn reception and code visibility. `e9809bb`.

## Adding an entry

Use a short entry under **Unreleased** for each issue. Keep previous attempts visible when a symptom returns. Link the earlier decision and explain why the new evidence changed it.

1. **Report** — What did the user experience? Give a minimal reproduction and the affected version or date.
2. **Evidence** — Identify the confirmed cause or label it as suspected. Use a commit, test, or session date and event name. Keep private chats and raw logs out of Git.
3. **Change** — Record the old and new behavior, any thresholds, and what must still work.
4. **Verification** — Link a regression test or give a manual check. Distinguish simulated results, live results and remaining risks.

At release, move the entry to the extension version and record the host version separately. Update the symptom index when a previous issue returns.
