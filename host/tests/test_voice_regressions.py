"""December 30 voice mock. Exercise the real gate, PCM queue and transcript writer offline."""

import json
import time
import wave
from pathlib import Path

import pytest

from interviewer.focus import AUTO_RELEASE_SECONDS, promises_update
from interviewer.audio_io import OUTPUT_BLOCK_FRAMES
from interviewer.hint_gate import HintGate
from interviewer.interview_tools import InterviewToolService
from interviewer.logging_utils import SessionJsonLogger
from interviewer.transcript_utils import render_transcript
from test_coderpad import gate_for, sandbox_state
from test_focus import controller, speak


@pytest.mark.parametrize("preamble", [
    "Let me check on that for you.",
    "Let me take a look at those comments for you.",
    "Let me check your code to verify everything.",
    "Let me take another look at those comments for you.",
    "Let me check those return values for you now.",
    "Let me pull up your code to see what you have there.",
    "Let me verify that fix for you.",
    "Let me pull up your code to check the syntax.",
    "Let me take a look at the code structure for you.",
    "Let me pull up the code one more time to check those lines.",
])
def test_review_preambles_need_a_result(preamble):
    assert promises_update(preamble)
    assert not promises_update(preamble + " The first return value is negative one.")


def lookup(gate):
    gate.tool_call()
    view = InterviewToolService(gate.state, HintGate()).get_current_interview_state()
    gate.state_read(gate.turn, view)
    return view


async def request(gate, text):
    gate.start()
    gate.transcript(text)
    gate.end()
    await gate.task


def drain(gate):
    # Match the 20 ms callback. A request bigger than the available streaming
    # audio deliberately triggers underrun protection until turn_complete.
    data = bytearray()
    while block := gate.audio.output_buffer.read(OUTPUT_BLOCK_FRAMES * 2):
        data.extend(block)
    gate.observe(time.monotonic())
    return bytes(data)


@pytest.mark.asyncio
@pytest.mark.parametrize("early_tool", [False, True])
async def test_line_68_lookup_survives_noise_expired_deadline_and_hello(early_tool):
    gate = gate_for("question")
    await request(gate, "Look at line 68 and 69.")
    assert gate.reply_intent == "inspection"
    if early_tool:
        lookup(gate)
    gate.receive(b"wait", "Let me pull up the code one more time to check those lines.", True)
    assert drain(gate) == b"wait" and gate.review_pending
    gate.start()
    if not early_tool:
        lookup(gate)
    gate.receive(b"answer", "The exception name is ValueError.", True)
    gate.interrupted()
    gate.deadline = time.monotonic() - 13
    gate.observe(time.monotonic())
    assert gate.audio.output_held and gate.review_pending
    gate.end()
    gate.transcript("Hello?")
    gate.observe(time.monotonic())
    assert drain(gate) == b"answer"
    assert not gate.review_pending
    gate.request_reply.assert_not_awaited()
    assert gate.turn == 1


@pytest.mark.asyncio
async def test_missing_followup_retries_once_after_audible_progress_and_ignores_noise():
    gate = gate_for("inspection")
    await request(gate, "Did I fix it?")
    lookup(gate)
    gate.receive(b"wait", "Let me verify that fix for you.", True)
    assert drain(gate) == b"wait"
    gate.start()
    gate.end()
    gate.receive(None, None, True)
    gate.observe(gate.deadline + 1)
    await gate.task
    gate.request_reply.assert_awaited_once()
    lookup(gate)
    gate.receive(b"yes!", "The comment now matches the specification.", True)
    assert drain(gate) == b"yes!"
    gate.observe(time.monotonic() + 50)
    gate.request_reply.assert_awaited_once()


@pytest.mark.asyncio
async def test_check_in_does_not_replace_the_outstanding_request():
    gate = gate_for("inspection")
    await request(gate, "Look at line 33 again.")
    gate.receive(b"wait", "Let me check.", True)
    drain(gate)
    gate.start()
    gate.transcript("Did you find it? Are you going to let me know?")
    gate.end()
    await gate.task
    assert gate.text == "Look at line 33 again." and gate.followup
    gate.request_reply.assert_awaited_once()
    lookup(gate)
    gate.receive(b"done", "I can see the line.", True)
    assert drain(gate) == b"done"


@pytest.mark.asyncio
@pytest.mark.parametrize("automatic", [True, False])
async def test_complexity_answer_gets_the_floor_even_while_typing(automatic):
    gate = gate_for("discussion")
    gate.receive(b"ask!", "What are the time and space complexities?", True)
    assert drain(gate) == b"ask!"
    gate.state.mark_typing_activity()
    gate.state.set_interaction_mode("focus", automatic=automatic)
    await speak(gate, "Both time and auxiliary space are O(n).")
    context = json.loads(gate.decisions.evaluate.call_args.args[0]["input"])
    assert context["outstandingQuestion"].startswith("What are")
    assert context["previousPlayback"] == "played"
    assert context["automaticFocus"] is automatic and not context["pendingReview"]
    assert gate.reply_intent == "answer" and drain(gate) == b"pcm!"
    assert gate.focused is not automatic


@pytest.mark.asyncio
async def test_automatic_focus_relaxes_but_explicit_focus_survives_silence():
    gate = controller(mode="conversation")
    gate.typing()
    gate.observe(gate.auto_since + AUTO_RELEASE_SECONDS - 0.1)
    assert gate.focused
    gate.observe(gate.auto_since + AUTO_RELEASE_SECONDS)
    assert not gate.focused
    gate.typing()
    await speak(gate, "Can you see my code?")
    assert not gate.focused and drain(gate) == b"pcm!"
    gate.state.set_interaction_mode("focus")
    gate.override()
    await speak(gate, "What is the expected output?")
    assert drain(gate) == b"pcm!"
    gate.observe(time.monotonic() + 1000)
    assert gate.focused


@pytest.mark.asyncio
async def test_stale_and_missing_state_cannot_authorize_a_debrief():
    gate = gate_for("question")
    await request(gate, "Debrief.")
    view = lookup(gate)
    gate.state.code_version += 1
    gate.receive(b"stale!", "You missed the validation.", False)
    assert not drain(gate)
    gate.receive(None, None, True)
    await gate.task
    gate.request_reply.assert_awaited_once()
    gate.state_read(gate.turn, view)
    gate.receive(b"oops", "Unsupported claim.", True)
    # Only the local failure notice may play. Never the unverified debrief.
    with wave.open(str(Path(__file__).parents[1] / "interviewer/review_unavailable.wav")) as notice:
        assert (notice.getnchannels(), notice.getframerate(), notice.getsampwidth()) == (1, 24000, 2)
        assert drain(gate) == notice.readframes(notice.getnframes())
    assert gate.state.review_status == "unavailable"
    assert not gate.protected


@pytest.mark.asyncio
async def test_verified_review_streams_and_late_lookup_cannot_validate_old_audio():
    gate = gate_for("inspection")
    await request(gate, "Look at line 33.")
    gate.receive(b"stale!" * 4000, "Old feedback.", False)
    assert not drain(gate)
    lookup(gate)
    gate.receive(None, None, True)
    await gate.task
    gate.request_reply.assert_awaited_once()
    assert not drain(gate)
    lookup(gate)
    gate.receive(b"fresh!" * 4000, "Fresh feedback.", False)
    assert drain(gate) == b"fresh!" * 4000
    gate.state.code_version += 1
    gate.receive(b"tail", None, True)
    assert drain(gate) == b"tail"
    assert not gate.review_pending


@pytest.mark.asyncio
async def test_testing_handoff_preserves_followup_scope_and_ignores_repeat_base_command():
    state = sandbox_state()
    state.interview_instructions = "Private session instructions."
    gate = gate_for("implement", state)
    await request(gate, "All my test cases passed. Let's uh base save here.")
    assert lookup(gate)["mockProgress"]["stage"] == "followups"
    assignment = (
        "Got it. For the next step, you must now account for malformed versions. "
        "If either input contains an empty revision or a non-digit character, your code must raise "
        "a ValueError. Please update your tests to handle these cases and run it again."
    )
    gate.receive(b"task", assignment, True)
    assert not state.progress.assignments
    assert drain(gate) == b"task"
    gate.typing()
    await request(gate, "Okay, all of the ValueError cases pass, so I think we are good to go.")
    assert gate.reply_intent == "tests_complete" and not gate.focused
    progress = lookup(gate)["mockProgress"]
    assert progress["baseSaved"] and progress["followUpRequirements"] == [assignment]
    assert progress["candidateReportedComplete"] == 1
    gate.receive(b"again!", "Please let me know once your base solution is saved.", True)
    await gate.task
    gate.request_reply.assert_awaited_once()
    assert not drain(gate) and gate.repeated_task
    lookup(gate)
    gate.receive(b"done", "Got it.", True)
    assert drain(gate) == b"done"
    assert state.progress.repeats_task(assignment)
    assert state.progress.repeats_task(
        "To handle malformed versions, update your code to raise a ValueError if an input "
        "contains an empty revision or non-digit characters. Please update your tests and run it again."
    )
    assert not state.progress.repeats_task("Now support comparing prerelease tags.")
    await request(gate, "Discussion.")
    assert lookup(gate)["mockProgress"]["stage"] == "discussion"
    gate.receive(b"ask!", "What makes a check block a merge?", True)
    drain(gate)
    await request(gate, "Base saved.")
    assert lookup(gate)["mockProgress"]["stage"] == "discussion"
    await request(gate, "Debrief.")
    view = lookup(gate)["mockProgress"]
    assert view["stage"] == "debrief" and len(view["discussionQuestions"]) == 1
    assert view["candidateReportedComplete"] == 1
    assert "Private" not in json.dumps(view)
    gate.reset()
    state.stop()
    assert state.progress.stage == "base" and not state.progress.assignments


@pytest.mark.asyncio
async def test_transcript_separates_preamble_from_unplayed_or_partial_answers(tmp_path):
    gate = controller()
    gate.logger = SessionJsonLogger(tmp_path)
    await request(gate, "Can you see me?")
    gate.receive(b"wait", "Let me check on that for you.", True)
    assert drain(gate) == b"wait"
    gate.receive(b"answer", "I can see you.", True)
    gate.reset()
    await request(gate, "Does that make sense?")
    gate.receive(b"more", "That makes sense.", True)
    gate.audio.output_buffer.read(2)
    gate.reset()
    transcript = render_transcript(gate.logger.path)
    assert "Interviewer [played]" in transcript
    assert "Interviewer [not played]" in transcript
    assert "Interviewer [partially played]" in transcript
    assert "I can see you." in transcript and "That makes sense." in transcript
    assert not any("interviewer" in item for item in gate.history)


@pytest.mark.asyncio
async def test_explicit_quiet_and_negative_test_reports_do_not_trigger_handoff():
    gate = controller("implement", "conversation")
    await speak(gate, "Please enter focus mode.")
    assert gate.focused and not gate.state.automatic_focus
    await speak(gate, "All cases pass, but I am not done.")
    gate.observe(time.monotonic() + 600)
    assert gate.focused and not gate.state.automatic_focus
    assert not drain(gate)


@pytest.mark.asyncio
async def test_approved_inspection_cannot_end_with_just_an_acknowledgment():
    gate = gate_for("inspection")
    await request(gate, "Look at my return values now.")
    lookup(gate)
    gate.receive(b"okay", "Got it.", True)
    assert drain(gate) == b"okay" and gate.review_pending
    gate.observe(gate.deadline + 1)
    await gate.task
    gate.request_reply.assert_awaited_once()
    lookup(gate)
    gate.receive(b"done", "The sign is reversed in your first example.", True)
    assert drain(gate) == b"done" and not gate.review_pending
