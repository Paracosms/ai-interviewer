# Add optional interview instructions to CoderPad

In `ai-interviewer`, add a multiline **Interview instructions (optional)** field below **Paste your problem** in the CoderPad popup. I supply both texts. Leave LeetCode, NeetCode and blank-field sessions unchanged.

Pass `interviewInstructions` separately through the popup, `startSandboxInterview`, host API and session state. In `gemini_session.py`, include it in the live interviewer’s system instruction for this session only. Keep it out of problem analysis, hint generation, logs and saved preferences. Preserve it on reconnect and clear it on stop.

Let the brief control the opening, follow-ups, discussion and debrief. Respect the shared behavior rules, hint gate, code and console sync, and limits on correctness claims. Check the hardcoded opening message and the Focus speech gate. Treat “Base saved”, “Discussion” and “Debrief” as explicit handoffs even while focused. I control timing. Keep the base problem unchanged.

Test blank and populated fields, reconnects, isolation between sessions and unchanged behavior on the other sites. Verify that a mock can move from coding to a private follow-up, then discussion and feedback without leaking the brief or giving unsolicited hints. Report what was tested live versus simulated.
