"""Exercise real playback gating with deterministic Gemini responses."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from interviewer.audio_io import AudioIO
from interviewer.focus import FocusController
from interviewer.state import InterviewState, InterviewStatus

pytestmark = pytest.mark.asyncio


def controller(intent="question", mode="focus"):
    state = InterviewState(status=InterviewStatus.RUNNING, interview_phase="implementation")
    state.set_interaction_mode(mode)
    response = {"answers": {"intent": {"type": "choice", "choice": intent}}}
    decisions = SimpleNamespace(evaluate=AsyncMock(return_value=response))
    return FocusController(state, AudioIO(), Mock(), decisions, "gemini-decision-2", AsyncMock())


async def speak(gate, text, data=b"pcm!"):
    gate.start()
    gate.transcript(text)
    gate.end()
    gate.receive(data, "reply", True)
    assert gate.audio.output_buffer.read(4) == b""
    await gate.task


@pytest.mark.parametrize("intent", ["implement", "quiet"])
async def test_silent_entry(intent):
    gate = controller(intent, "conversation")
    await speak(gate, "Let me work through this.")
    assert gate.focused
    assert not gate.audio.output_held
    assert len(gate.audio.output_buffer) == 0


async def test_fragments_single_response_and_no_second_reply():
    gate = controller()
    gate.start()
    gate.transcript("What am I missing?")
    gate.transcript(" I have never done this before.")
    gate.end()
    gate.receive(b"pcm!", None, True)
    assert gate.audio.output_buffer.read(4) == b""
    await gate.task
    request = gate.decisions.evaluate.call_args.args[0]
    assert request["model"] == "gemini-decision-2"
    assert request["questions"]["intent"]["type"] == "choice"
    assert "self_talk" in request["questions"]["intent"]["criteria"]
    assert json.loads(request["input"])["candidate"].endswith("missing? I have never done this before.")
    assert gate.focused and gate.audio.output_buffer.read(4) == b"pcm!"
    gate.receive(b"oops", None, True)
    assert len(gate.audio.output_buffer) == 0


@pytest.mark.parametrize("text,phase", [
    ("Okay, we're done.", "testing"), ("Ready to test!", "testing"),
    ("Resume conversation.", "implementation"),
])
async def test_explicit_handoff_without_classifier(text, phase):
    gate = controller("self_talk")
    await speak(gate, text)
    assert not gate.focused and gate.state.interview_phase == phase
    gate.decisions.evaluate.assert_not_called()
    assert gate.state.latest_decision is None
    assert gate.audio.output_buffer.read(4) == b"pcm!"


async def test_implicit_handoff():
    gate = controller("complete")
    await speak(gate, "And that should work.")
    assert not gate.focused and gate.state.interview_phase == "testing"


@pytest.mark.parametrize("text,answer", [
    ("Why isn't this working?", False), ("Can you explain the constraint?", True),
    ("I'm done with just this loop.", False), ("Can you give me a moment?", False),
])
async def test_failure_does_not_open_focus(text, answer):
    gate = controller()
    gate.decisions.evaluate.side_effect = TimeoutError()
    await speak(gate, text)
    assert gate.focused and bool(len(gate.audio.output_buffer)) == answer


async def test_popup_and_new_speech_cancel_decisions():
    gate = controller("complete")
    for cancel in (gate.override, gate.start):
        gate.start()
        gate.transcript("That looks right.")
        gate.end()
        gate.receive(b"stale", None, False)
        task = gate.task
        cancel()
        if cancel == gate.start:
            gate.transcript("Actually, let me keep working.")
        await asyncio.gather(task, return_exceptions=True)
        assert gate.focused and not len(gate.audio.output_buffer)
        assert gate.state.latest_decision is None
    gate.reset()


async def test_decisions_publish_only_known_probabilities_and_clear_on_fallback():
    gate = controller()
    answer = gate.decisions.evaluate.return_value["answers"]["intent"]
    answer["probabilities"] = {
        "question": 0.74, "self_talk": 0.26, "wait": 0, "unknown": 0.1,
        "implement": -1, "quiet": True, "resume": float("nan"), "discussion": "0.3",
    }
    await speak(gate, "Could you repeat that?")
    decision = gate.state.latest_decision
    assert decision["choice"] == "question"
    assert decision["source"] == "gemini"
    assert decision["probabilities"] == {"question": 0.74, "self_talk": 0.26, "wait": 0}
    assert "Could you" not in json.dumps(decision)
    revision = gate.state.decision_revision
    await speak(gate, "Could you explain?")
    assert gate.state.decision_revision == revision + 1
    gate.decisions.evaluate.side_effect = TimeoutError()
    await speak(gate, "What next?")
    assert gate.state.latest_decision["source"] == "fallback"
    assert gate.state.latest_decision["choice"] == "wait"
    assert gate.state.latest_decision["probabilities"] == {}


async def test_retry_only_once_for_silent_turn():
    gate = controller()
    await speak(gate, "Could you repeat that?", data=None)
    await asyncio.sleep(0.01)
    gate.request_reply.assert_awaited_once()
    gate.receive(None, None, True)
    gate.receive(b"oops", None, True)
    assert not len(gate.audio.output_buffer)
    await asyncio.gather(gate.reset(), return_exceptions=True)


async def test_typing_and_manual_resume():
    gate = controller(mode="conversation")
    state = gate.state
    assert not state.mark_typing_activity(0)
    assert not state.mark_typing_activity(1)
    for second in (2, 3, 4):
        assert not state.mark_typing_activity(second)
    assert state.mark_typing_activity(5)
    gate.typing()
    assert gate.focused
    state.set_interaction_mode("conversation")
    state.mark_typing_activity()
    gate.override()
    assert not state.mark_typing_activity(state.typing_active_until - 0.1)
    assert not gate.focused and state.interview_phase == "implementation"


async def test_decisions_rest_contract(monkeypatch):
    from unittest.mock import MagicMock
    from interviewer.focus import DecisionsClient

    http = MagicMock()
    http.close = AsyncMock()
    response = http.post.return_value.__aenter__.return_value
    response.raise_for_status = Mock()
    response.json = AsyncMock(return_value={
        "answers": {"intent": {"type": "choice", "choice": "question", "confidence": 0.98}}
    })
    monkeypatch.setattr("interviewer.focus.aiohttp.ClientSession", lambda: http)
    gate = controller()
    gate.decisions = DecisionsClient("test-key")
    await speak(gate, "Can you clarify?")
    response.raise_for_status.assert_called_once()
    assert gate.state.latest_decision["probabilities"] == {}
    assert gate.audio.output_buffer.read(4) == b"pcm!"
    call = http.post.call_args
    assert call.args == ("https://generativelanguage.googleapis.com/v1beta/decisions",)
    assert call.kwargs["headers"] == {"x-goog-api-key": "test-key"}
    assert call.kwargs["json"]["model"] == "gemini-decision-2"
    assert set(call.kwargs["json"]) == {"model", "input", "questions"}
    await gate.decisions.close()
    http.close.assert_awaited_once()


async def test_unknown_choice_keeps_focus_silent():
    gate = controller("unexpected")
    await speak(gate, "Hmm, what now?")
    assert gate.focused and not len(gate.audio.output_buffer)


async def test_greeting_survives_typing_and_status_tracks_callback():
    gate = controller(mode="conversation")
    gate.greeting()
    gate.typing()
    gate.receive(b"hi!!", "Welcome", True)
    gate.typing()
    gate.interrupted()
    gate.observe(1)
    assert gate.protected and gate.state.voice_status == "thinking"
    output = bytearray(4)
    gate.audio._output_callback(output, 2, None, None)
    gate.observe(2)
    assert output == b"hi!!" and gate.state.voice_status == "speaking"
    gate.observe(3)
    assert not gate.protected and gate.state.voice_status == "listening"
    gate.typing()
    gate.observe(4)
    assert gate.state.voice_status == "focused"


async def test_unplayed_direct_answer_retries_once_and_logs_delivery():
    gate = controller()
    await speak(gate, "Can you hear me?")
    gate.audio.clear_output()
    gate.observe(gate.deadline + 1)
    await gate.task
    gate.request_reply.assert_awaited_once()
    gate.receive(b"yes!", "Yes", True)
    gate.audio._output_callback(bytearray(4), 2, None, None)
    gate.observe(gate.deadline + 1)
    gate.request_reply.assert_awaited_once()
    _, delivery = gate.logger.log.call_args.args
    assert delivery["generatedBytes"] == delivery["bufferedBytes"] == 8
    assert delivery["playedBytes"] == delivery["discardedBytes"] == 4
    assert delivery["queuedBytes"] == 0


async def test_debrief_waits_for_tool_before_retry_and_recovers_from_missing_response():
    gate = controller("self_talk")
    gate.state.interview_instructions = "Discuss the code."
    gate.start()
    gate.transcript("Okay, debrief.")
    gate.end()
    gate.interrupted()
    gate.receive(None, None, True)
    await gate.task
    gate.tool_call()
    gate.typing()
    gate.interrupted()
    assert gate.protected and gate.allowed
    gate.request_reply.assert_not_awaited()
    gate.observe(gate.deadline + 1)
    await gate.task
    gate.observe(gate.deadline + 1)
    gate.request_reply.assert_awaited_once()
    assert not gate.protected and gate.state.voice_status == "listening"


async def test_focus_suppression_never_retries_or_reports_speaking():
    gate = controller("self_talk")
    await speak(gate, "Let me think.")
    gate.observe(1e10)
    gate.request_reply.assert_not_awaited()
    assert gate.state.voice_status == "focused"
    delivery = [c.args[1] for c in gate.logger.log.call_args_list if c.args[0] == "audio_delivery"]
    assert delivery[-1]["discardedBytes"] == 4 and delivery[-1]["playedBytes"] == 0


@pytest.mark.parametrize("text", ["Okay.", "Right.", "Got it!", "Sounds good."])
async def test_acknowledgment_does_not_request_quiet(text):
    gate = controller("quiet", "conversation")
    await speak(gate, text)
    assert not gate.focused and not len(gate.audio.output_buffer)
    gate.decisions.evaluate.assert_not_called()
    await speak(gate, "Okay, give me a minute.")
    assert gate.focused


async def test_empty_activity_preserves_classification_audio_and_late_transcript():
    gate = controller("question")
    gate.start()
    gate.transcript("How long should I expect to wait?")
    gate.end()
    task = gate.task
    gate.start()
    gate.transcript("  ")
    gate.receive(b"yes!", "Here it is.", True)
    await task
    assert gate.audio.output_held
    gate.end()
    gate.interrupted()
    assert gate.audio.output_buffer.read(4) == b"yes!"
    gate.transcript("What were you calculating?")
    gate.receive(b"more", "Your runtime.", True)
    await gate.task
    assert gate.audio.output_buffer.read(4) == b"more"
    assert gate.turn == 2


async def test_noise_does_not_cancel_question_retry():
    gate = controller()
    gate.start()
    gate.transcript("Hello?")
    gate.end()
    await gate.task
    deadline = gate.deadline
    gate.start()
    gate.interrupted()
    gate.observe(deadline + 1)
    gate.request_reply.assert_not_awaited()
    gate.end()
    gate.observe(deadline + 2)
    await gate.task
    gate.request_reply.assert_awaited_once()
    gate.receive(b"here", "I am here.", True)
    assert gate.audio.output_buffer.read(4) == b"here"


async def test_complexity_review_survives_silent_turn_tool_call_ack_and_noise():
    gate = controller("discussion", "conversation")
    await speak(gate, "Two linear passes and constant space.", data=None)
    gate.tool_call()
    gate.receive(b"hold", "I am still looking over the details, so I will give you an update shortly.", True)
    assert gate.audio.output_buffer.read(4) == b"hold"
    gate.observe(1)
    assert gate.followup and gate.allowed
    gate.start()
    gate.transcript("Okay.")
    gate.end()
    gate.start()
    gate.interrupted()
    gate.end()
    assert not gate.focused
    gate.observe(gate.deadline + 1)
    await gate.task
    gate.request_reply.assert_awaited_once()
    gate.receive(b"done", "Linear time and constant auxiliary space.", True)
    assert gate.audio.output_buffer.read(4) == b"done"
    gate.observe(1e10)
    assert not gate.followup and not gate.allowed
    gate.request_reply.assert_awaited_once()


async def test_natural_followup_needs_no_repeat_and_new_request_cancels_promise():
    gate = controller(mode="conversation")
    await speak(gate, "Can you repeat the constraints?", data=b"wait")
    assert gate.audio.output_buffer.read(4) == b"wait"
    gate.start()
    gate.transcript("Please review this.")
    gate.end()
    gate.receive(b"soon", "I'll give you an update shortly.", True)
    await gate.task
    assert gate.audio.output_buffer.read(4) == b"soon"
    assert gate.followup
    gate.receive(b"done", "That uses constant space.", True)
    assert gate.audio.output_buffer.read(4) == b"done"
    gate.observe(1e10)
    gate.request_reply.assert_not_awaited()
    gate.start()
    gate.transcript("Please check again.")
    gate.end()
    gate.receive(b"soon", "I'll get back to you.", True)
    await gate.task
    assert gate.followup
    await speak(gate, "Actually, what are the input bounds?")
    assert not gate.followup and gate.audio.output_buffer.read(4) == b"pcm!"


async def test_help_evidence_requires_a_real_request_on_practice_sites():
    gate = controller("self_talk")
    await speak(gate, "Can I get a hint?")
    assert gate.state.help_request_pending()
    await speak(gate, "I can figure it out.")
    assert not gate.state.help_request_pending()
