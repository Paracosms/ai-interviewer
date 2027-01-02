"""Synthetic replays of December 31 timing and review failures, without live audio."""

import asyncio
import json
import time
from unittest.mock import AsyncMock

import pytest

from interviewer.focus import DecisionsClient, promises_update
from interviewer.gemini_session import GeminiLiveSession
from interviewer.hint_gate import HintGate
from interviewer.interview_tools import InterviewToolService
from interviewer.state import implementation_edit
from test_coderpad import SANDBOX, gate_for
from test_gemini_session import make_config
from test_voice_regressions import drain, lookup, request


def edit(state, code):
    state.update_code(page_url=SANDBOX, language="python3", code=code, code_version=state.code_version + 1)


@pytest.mark.parametrize("addition", [
    "# A label is optional", "assert parse('') == []", "expected = ['b']", "examples = [\n  'abc',",
    "['a', 'b'] -> ['b']", '"""Plan the example."""', "print(parse('x'))",
])
def test_examples_and_comments_do_not_start_implementation(addition):
    state = gate_for("implement").state
    edit(state, addition)
    assert not state.editing_code and state.interview_phase == "warmup"
    edit(state, "def parse(x):\n    return '#'\n")
    assert state.editing_code and state.interview_phase == "implementation"
    state.set_interaction_mode("focus", automatic=True)
    edit(state, state.code.rstrip() + "  # " + addition)
    assert not state.automatic_focus and not state.editing_code
    assert implementation_edit("x = '# old'", "x = '# new'", "python3")


@pytest.mark.asyncio
async def test_notes_and_confirmations_survive_typing_and_classifier_mistakes():
    gate = gate_for("implement")
    edit(gate.state, "# size limits")
    gate.typing()
    assert not gate.focused
    await request(gate, "So at most one label is allowed per record.")
    assert gate.allowed and not gate.focused
    await request(gate, "Give me the requirements one at a time.")
    assert gate.state.clarifying and gate.allowed
    gate.receive(b"item", "A record can be empty.", True)
    drain(gate)
    edit(gate.state, "size = 12")
    gate.typing()
    assert not gate.focused and gate.state.interview_phase == "warmup"
    await request(gate, "Next requirement.")
    assert gate.allowed and gate.state.clarifying
    await request(gate, "I'm ready to code.")
    assert not gate.state.clarifying and gate.focused


@pytest.mark.asyncio
async def test_narration_does_not_select_clarification_or_request_a_review():
    gate = gate_for("implement")
    await request(gate, "I will loop over the elements one by one.")
    assert gate.focused and not gate.state.clarifying
    await request(gate, "There is an error on line 12.")
    assert not gate.allowed and not gate.review


@pytest.mark.asyncio
async def test_preference_disables_both_automatic_paths_only():
    gate = gate_for("implement")
    gate.state.set_auto_focus(False)
    edit(gate.state, "def parse(x):")
    gate.typing()
    await request(gate, "I will implement this now.")
    assert not gate.focused
    await request(gate, "Please enter focus mode.")
    gate.state.set_auto_focus(False)
    assert gate.focused and not gate.state.automatic_focus
    await request(gate, "So I loop over the records. What is the maximum length? Hello?")
    assert gate.allowed and gate.focused


@pytest.mark.asyncio
@pytest.mark.parametrize("intro", [
    "Let's see what is in the editor.",
    "Let's take a look at the syntax near the return.",
    "I'm going through the examples. Just a moment.",
])
async def test_progress_is_not_the_answer_even_with_a_valid_lookup(intro):
    gate = gate_for("check_in")
    await request(gate, "I finished my examples. Can you check my tests? Hello?")
    assert gate.reply_intent == "inspection" and gate.state.review_status == "reading"
    lookup(gate)
    assert gate.state.review_status == "generating"
    gate.receive(b"wait", intro, True)
    assert drain(gate) == b"wait" and gate.review_pending
    assert not promises_update(intro + " The second case has an extra value.")
    gate.receive(b"done", "The first case returns an empty list.", True)
    assert gate.review_pending
    assert drain(gate) == b"done" and not gate.review_pending
    assert gate.state.review_status is None and gate.review is None
    gate.request_reply.assert_not_awaited()


@pytest.mark.asyncio
async def test_novel_non_answer_detected_after_playback_and_retried_once():
    gate = gate_for("inspection")
    client = DecisionsClient("fake")
    client.evaluate = AsyncMock(side_effect=[
        {"answers": {"delivery": {"choice": "pending"}}},
        {"answers": {"delivery": {"choice": "result"}}},
    ])
    await request(gate, "Are my tests consistent with the contract?")
    gate.decisions = client
    lookup(gate)
    gate.receive(b"talk", "My editor window is open now.", True)
    assert drain(gate) == b"talk"
    await gate.task
    await gate.task
    assert gate.review_pending and gate.state.review_status == "retrying"
    gate.request_reply.assert_awaited_once()
    assert not gate.history[-1].get("interviewer")
    lookup(gate)
    gate.receive(b"done", "The empty list case has the wrong output.", True)
    drain(gate)
    await gate.task
    assert not gate.review_pending and gate.review is None
    assert "empty list" in gate.history[-1]["interviewer"]


@pytest.mark.asyncio
async def test_repeated_check_ins_keep_the_question_and_a_new_request_supersedes_it():
    gate = gate_for("inspection")
    original = "Read my comments. What did I miss?"
    await request(gate, original)
    for chase in ("Hello? What did I miss?", "Look at my code, man.", "Did you check?", "Give me a response."):
        await request(gate, chase)
        assert gate.turn == 1 and gate.review.request == original
    gate.request_reply.assert_awaited_once()
    await request(gate, "Check my assertion on line five instead.")
    assert gate.turn == 2 and "five" in gate.review.request


@pytest.mark.asyncio
async def test_reconnect_retains_request_but_never_reuses_snapshot_or_resets_retry_budget():
    gate = gate_for("check_in")
    await request(gate, "I finished the loop. Does my implementation make sense? Hello?")
    lookup(gate)
    gate.reset("reconnect")
    gate.resume_review()
    await gate.task
    assert gate.needs_state and gate.inspected is None and "loop" in gate.text
    gate.reset("reconnect")
    gate.resume_review()
    assert gate.state.review_status == "unavailable" and len(drain(gate)) > 48000
    gate.request_reply.assert_awaited_once()


@pytest.mark.asyncio
async def test_unavailable_is_audible_and_explicit_retry_reuses_original_request():
    gate = gate_for("question")
    gate.state.interview_instructions = "Private test brief."
    await request(gate, "We are finished. Let's go to the debrief.")
    assert gate.state.progress.stage == "debrief" and gate.protected
    original = gate.text
    gate.observe(gate.deadline + 1)
    await gate.task
    gate.observe(gate.deadline + 1)
    assert gate.state.review_status == "unavailable" and not gate.protected
    assert len(drain(gate)) > 48000
    gate.receive(b"late", "Unverified answer.", True)
    assert not drain(gate)
    await request(gate, "Try again.")
    assert gate.review.request == original and gate.protected
    lookup(gate)
    gate.receive(b"good", "Your invariant was clear.", True)
    assert drain(gate) == b"good" and gate.state.review_status is None


@pytest.mark.asyncio
async def test_host_supplies_fresh_snapshot_on_silence_and_retry(tmp_path):
    gate = gate_for("self_talk")
    state = gate.state
    state.interview_instructions = "Private test brief."
    edit(state, "print(42)")
    live = GeminiLiveSession(
        config=make_config(tmp_path), audio=gate.audio, system_instruction="test", client=object(),
        state=state, decisions=gate.decisions, logger=gate.logger,
        tool_handler=InterviewToolService(state, HintGate()).call,
    )
    live._session = AsyncMock()
    gate = live.focus
    question = "Why am I getting an error on line 12?"
    await request(gate, question)
    assert gate.reply_intent == "inspection"
    edit(state, "print(43)")
    gate.receive(b"old!", "Answer to the previous revision.", True)
    assert not drain(gate)
    await gate.task
    assert live._session.send_client_content.await_count == 2
    for call, code in zip(live._session.send_client_content.await_args_list, ("print(42)", "print(43)")):
        prompt = call.kwargs["turns"].parts[0].text
        payload = json.loads(prompt[prompt.index("{"):])
        assert payload["request"] == question and payload["snapshot"]["code"] == code
        assert state.interview_instructions not in prompt
    assert all("print(" not in str(call) for call in gate.logger.log.call_args_list)
    gate.receive(b"good", "That line prints 43.", True)
    assert drain(gate) == b"good"


@pytest.mark.asyncio
async def test_disconnected_editor_and_retry_transport_failure_never_release_claims():
    gate = gate_for("inspection")
    await request(gate, "Review my tests.")
    gate.state.set_sync(paused=True)
    lookup(gate)
    gate.request_reply.side_effect = TimeoutError
    gate.receive(b"bad!", "All fine.", True)
    assert not drain(gate)
    await gate.task
    assert gate.review.failed and gate.state.review_status == "unavailable"
    assert len(drain(gate)) > 48000
    gate.observe(time.monotonic() + 100)
    gate.request_reply.assert_awaited_once()


@pytest.mark.asyncio
async def test_unverified_stream_cannot_postpone_review_indefinitely():
    gate = gate_for("inspection")
    await request(gate, "Review the editor.")
    for attempt in range(2):
        gate.receive(b"old!" * 4000, "Unverified stream.", False)
        gate.deadline = gate.review.expires + 60
        assert not drain(gate)
        gate.observe(gate.review.expires + 1)
        if attempt == 0:
            await gate.task
    assert gate.review.failed and gate.state.review_status == "unavailable"
    gate.request_reply.assert_awaited_once()


@pytest.mark.asyncio
async def test_new_question_cancels_old_delivery_verification():
    gate = gate_for("inspection")
    started = asyncio.Event()
    async def checking(*args):
        started.set()
        await asyncio.Event().wait()
    gate.decisions.answered = checking
    await request(gate, "Check my tests.")
    lookup(gate)
    gate.receive(b"done", "The empty case is present.", True)
    assert drain(gate) == b"done"
    verification = gate.task
    await asyncio.wait_for(started.wait(), 1)
    await request(gate, "Check my return values instead.")
    assert verification.cancelled() and gate.turn == 2
    assert gate.review.request.endswith("instead.") and not gate.review.failed
    gate.request_reply.assert_not_awaited()
