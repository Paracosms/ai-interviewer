"""Optional CoderPad interview instructions, exercised offline with fake Gemini."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from aiohttp.test_utils import TestClient, TestServer
from google.genai import types

from interviewer import gemini_session
from interviewer.audio_io import AudioIO
from interviewer.config import load_config
from interviewer.gemini_session import (
    BRIEFED_OPENING_TURN,
    OPENING_TURN,
    HostSessionManager,
    build_system_instruction,
)
from interviewer.http_api import create_app
from interviewer.state import InteractionMode
from interviewer.turn_taking import requests_stage_handoff

from test_coderpad import PROBLEM, Sandbox, gate_for, sandbox_state, speak, start_payload
from test_host_manager import FakeProblemAnalyzer

BRIEF = (
    "Opening: introduce yourself as Priya.\n"
    "After the base: PRIVATE-FOLLOWUP the numbers arrive as a stream.\n"
    "Discussion: PRIVATE-DISCUSSION thread safety.\n"
    "Debrief: PRIVATE-DEBRIEF rate communication from one to five."
)
SECRETS = ("Priya", "PRIVATE-FOLLOWUP", "PRIVATE-DISCUSSION", "PRIVATE-DEBRIEF")
LEETCODE = "https://leetcode.com/problems/two-sum/"


def test_only_a_populated_sandbox_field_changes_the_system_instruction(tmp_path):
    prompt = tmp_path / "prompt.txt"
    prompt.write_text("EDITABLE", encoding="utf-8")

    def build(site, **extra):
        return build_system_instruction(
            prompt_path=prompt, problem_title="T", problem_text="Base problem.",
            language="python3", code="", site=site, **extra)

    for site in ("leetcode", "neetcode", "coderpad"):
        plain = build(site)
        assert build(site, interview_instructions="") == plain
        assert build(site, interview_instructions=" \n ") == plain
        briefed = build(site, interview_instructions=BRIEF)
        if site != "coderpad":
            assert briefed == plain
            continue
        assert briefed.startswith(plain)  # The problem and every existing rule stay as they were.
        added = briefed[len(plain):]
        assert BRIEF in added and "Base problem." not in added


@pytest.mark.asyncio
async def test_instructions_travel_apart_from_the_problem_and_end_with_the_session():
    async with Sandbox() as sandbox:
        async def start(**changes):
            return (await sandbox.client.post("/session/start", json=start_payload(**changes))).status

        state = sandbox.state
        assert await start(interviewInstructions=f"  {BRIEF}\n") == 200
        assert state.interview_instructions == BRIEF
        assert sandbox.controller.payload["problemText"] == PROBLEM
        visible = (
            await (await sandbox.client.get("/session/status")).text(),
            json.dumps(sandbox.tools().get_current_interview_state()),
            repr(state),
        )
        assert not any(secret in text for secret in SECRETS for text in visible)

        assert await start() == 200  # A new session never inherits the old instructions.
        assert state.interview_instructions == ""
        await start(interviewInstructions=BRIEF)
        await sandbox.client.post("/session/stop")
        assert state.interview_instructions == ""
        await start(interviewInstructions=BRIEF)
        state.mark_error("The Gemini Live session failed.")
        assert state.interview_instructions == ""

        for bad in (7, ["list"], "x" * 20_001):
            assert await start(interviewInstructions=bad) == 400, type(bad)
        assert await start(interviewInstructions=BRIEF, pageUrl=LEETCODE, problemText=PROBLEM * 10) == 200
        assert state.interview_instructions == ""  # Other sites ignore the field.


def test_stage_handoffs_need_their_own_sentence():
    for text in ("Base saved.", "Okay, base saved", "Base, saved.", "It runs now. Base is saved.",
                 "Discussion", "Okay so discussion, please.", "Debrief.", "De-brief now",
                 "Base saved, what's next?"):
        assert requests_stage_handoff(text), text
    for text in ("I haven't saved the base case", "The discussion can wait.",
                 "Discussion of trade-offs comes later", "Before the debrief I want to rerun",
                 "So the base saved me some work", "Let me get the base saved", "We will debrief after"):
        assert not requests_stage_handoff(text), text


@pytest.mark.asyncio
async def test_stage_handoffs_open_focus_only_when_instructions_exist():
    for phrase in ("Base saved.", "Discussion.", "Debrief."):
        state = sandbox_state()
        state.interview_instructions = BRIEF
        state.set_interaction_mode("focus")
        state.mark_typing_activity()  # Said with a hand still on the keyboard.
        gate = gate_for("self_talk", state)
        gate.start()
        gate.transcript(phrase)
        gate.end()
        gate.tool_call()
        gate.state_read(gate.turn, {"codeVersion": state.code_version, "code": state.code})
        gate.receive(b"pcm!", "Next question.", True)
        await gate.task
        assert not gate.focused and len(gate.audio.output_buffer) == 4, phrase
        assert state.interview_phase != "testing" and not state.help_request_pending()
        gate.decisions.evaluate.assert_not_called()

    state = sandbox_state()  # Blank field: the classifier decides, as before.
    state.set_interaction_mode("focus")
    gate = gate_for("self_talk", state)
    await speak(gate, "Base saved.")
    assert gate.focused and not len(gate.audio.output_buffer)
    gate.decisions.evaluate.assert_awaited_once()


@pytest.mark.asyncio
async def test_lookup_finishes_permitted_reviews_even_without_a_private_brief():
    for briefed, intent, plays, words in (
        (True, "question", True, "Could you look at my code?"),
        (False, "question", True, "Could you look at my code?"),
        (True, "self_talk", True, "Could you look at my code?"),
        (True, "self_talk", False, "I should look at my code."),
    ):
        state = sandbox_state()
        state.interview_instructions = BRIEF if briefed else ""
        state.set_interaction_mode("focus")
        gate = gate_for(intent, state)
        gate.start()
        gate.transcript(words)
        gate.end()
        gate.receive(b"wait", "Let me check.", True)
        await gate.task
        assert bool(gate.audio.output_buffer.read(4)) is plays
        gate.tool_call()
        gate.state_read(gate.turn, {"codeVersion": state.code_version, "code": state.code})
        gate.receive(b"more", "Here is what I see.", True)
        assert bool(len(gate.audio.output_buffer)) is plays, (briefed, intent)
        gate.audio.clear_output()
        gate.receive(b"oops", None, True)  # Nothing else follows on its own.
        assert not len(gate.audio.output_buffer)


class Connection:
    """One scripted Gemini Live connection."""

    def __init__(self, config):
        self.config = config
        self.inbox = asyncio.Queue()
        self.turns, self.tool_responses = [], []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def send_client_content(self, turns, turn_complete):
        self.turns.append(turns.parts[0].text)

    async def send_realtime_input(self, **kwargs):
        pass

    async def send_tool_response(self, function_responses):
        self.tool_responses.extend(function_responses)

    async def close(self):
        self.inbox.put_nowait(None)

    async def receive(self):
        message = await self.inbox.get()
        if isinstance(message, Exception):
            raise message
        if message is not None:
            yield message


class Gemini:
    def __init__(self):
        self.connections = []
        self.aio = SimpleNamespace(live=self)

    def connect(self, *, model, config):
        self.connections.append(Connection(config))
        return self.connections[-1]


def heard(text):
    return types.LiveServerMessage(server_content=types.LiveServerContent(
        input_transcription=types.Transcription(text=text)))


def spoken(text):
    audio = types.Part(inline_data=types.Blob(data=b"pcm!", mime_type="audio/pcm;rate=24000"))
    return types.LiveServerMessage(server_content=types.LiveServerContent(
        model_turn=types.Content(parts=[audio]),
        output_transcription=types.Transcription(text=text), turn_complete=True))


def lookup():
    return types.LiveServerMessage(tool_call=types.LiveServerToolCall(
        function_calls=[types.FunctionCall(id="0", name="get_current_interview_state", args={})]))


async def until(condition):
    async with asyncio.timeout(5):
        while not condition():
            await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_a_mock_reaches_follow_up_discussion_and_debrief(tmp_path, monkeypatch):
    intents = {"Let me code this.": "quiet", "So I keep a dictionary.": "self_talk",
               "I would add a lock.": "discussion", "Base saved.": "self_talk"}

    async def classify(payload):
        choice = intents[json.loads(payload["input"])["candidate"]]
        return {"answers": {"intent": {"type": "choice", "choice": choice}}}

    gemini = Gemini()
    analyzer = FakeProblemAnalyzer()
    monkeypatch.setattr(gemini_session.genai, "Client", lambda **kwargs: gemini)
    monkeypatch.setattr(gemini_session, "DecisionsClient",
                        lambda key: SimpleNamespace(evaluate=classify, close=AsyncMock()))
    monkeypatch.setattr(AudioIO, "start", lambda self: None)  # No devices are opened.
    config = load_config(tmp_path / ".env", environ={"GEMINI_API_KEY": "test-key"})
    manager = HostSessionManager(config=config, problem_analyzer=analyzer)
    client = TestClient(TestServer(create_app(config, controller=manager)))
    await client.start_server()

    async def plays(*messages):
        """Deliver messages and report whether the interviewer's audio would play."""
        live, connection = manager._live, gemini.connections[-1]
        live.audio.clear_output()
        for message in messages:
            connection.inbox.put_nowait(message)
        await until(connection.inbox.empty)
        if live.focus.task:
            await live.focus.task
        played = live.audio.output_buffer.read(1000)
        live.focus.observe(asyncio.get_running_loop().time())
        return bool(played)

    async def post(path, **body):
        response = await client.post(path, json={"protocolVersion": 1, **body})
        assert response.status == 200, await response.text()
        return await response.json()

    try:
        started = await post("/session/start", **start_payload(interviewInstructions=BRIEF))
        session = started["sessionId"]
        first = gemini.connections[0]
        instruction = first.config.system_instruction
        manager._live._reconnect_delays = (0.0, 0.0, 0.0)
        assert first.turns == [BRIEFED_OPENING_TURN] and BRIEF in instruction
        await until(lambda: analyzer.calls)  # Analysis and hints see the problem alone.
        assert analyzer.calls == [{"problem_slug": "coderpad-sandbox", "problem_title": "Two Sum",
                                   "problem_text": PROBLEM}]

        # Coding: narration and unprompted remarks stay silent.
        assert not await plays(heard("Let me code this."), spoken("Sure."))
        assert manager.state.interaction_mode is InteractionMode.FOCUS
        await post("/session/activity", sessionId=session, activity="typing")
        await post("/session/code", sessionId=session, pageUrl=start_payload()["pageUrl"],
                   language="python3", code="seen = {}\n", codeVersion=2, codeSourceId="coderpad")
        await post("/session/run", sessionId=session, phase="started", runId="r", code="seen = {}\n",
                   codeVersion=2)
        await post("/session/run", sessionId=session, phase="finished", runId="r", status="finished",
                   output="", note="")
        assert not await plays(heard("So I keep a dictionary."), spoken("Watch for duplicates."))

        # A planned rotation and a dropped connection keep the instructions and skip the opening.
        first.inbox.put_nowait(types.LiveServerMessage(
            session_resumption_update=types.LiveServerSessionResumptionUpdate(
                new_handle="h1", resumable=True),
            go_away=types.LiveServerGoAway(time_left="1s")))
        await until(lambda: len(gemini.connections) == 2)
        gemini.connections[1].inbox.put_nowait(ConnectionError("network dropped"))
        await until(lambda: len(gemini.connections) == 3)
        for connection in gemini.connections[1:]:
            assert connection.config.system_instruction == instruction
            assert connection.config.session_resumption.handle == "h1"
            assert connection.turns == []

        manager.state.typing_active_until = 0.0  # The keyboard has gone quiet.
        # Still focused after reconnecting, so only a handoff opens the follow-up.
        assert manager.state.interaction_mode is InteractionMode.FOCUS
        assert await plays(heard("Base saved."), lookup(), spoken("Now the numbers arrive one at a time."))
        assert manager.state.progress.assignments == ["Now the numbers arrive one at a time."]
        assert manager.state.interaction_mode is InteractionMode.CONVERSATION
        assert not await plays(heard("Let me code this."), spoken("Sure."))
        assert not await plays(spoken("Have you thought about a heap?"))
        assert await plays(heard("Discussion."), lookup(), spoken("How would several threads share it?"))
        assert await plays(heard("I would add a lock."), spoken("What would that cost?"))
        assert await plays(heard("Debrief."), spoken("Let me check your code."))
        assert await plays(lookup(), spoken("Your lookup reads well."))
        assert not await plays(spoken("Unrequested second answer."))

        # The model cannot unlock a hint by claiming the candidate asked.
        connection = gemini.connections[-1]
        connection.inbox.put_nowait(types.LiveServerMessage(tool_call=types.LiveServerToolCall(
            function_calls=[types.FunctionCall(
                id="1", name="request_micro_hint", args={"candidateExplicitlyRequestedHelp": True})])))
        await until(lambda: len(connection.tool_responses) == 4)
        assert connection.tool_responses[-1].response["output"]["allowed"] is False

        await post("/session/stop")
        assert manager.state.interview_instructions == ""
        written = "".join(
            path.read_text(encoding="utf-8")
            for folder in (config.logs_dir, config.transcripts_dir) for path in folder.iterdir())
        assert "Debrief." in written and '"coderpad_run"' in written
        assert not any(secret in written for secret in SECRETS)

        # The next session is blank: the usual opening, and "Base saved" is ordinary talk again.
        await post("/session/start", **start_payload())
        fresh = gemini.connections[-1]
        assert fresh.turns == [OPENING_TURN]
        assert not any(secret in fresh.config.system_instruction for secret in SECRETS)
        assert not await plays(heard("Let me code this."), spoken("Sure."))
        assert not await plays(heard("Base saved."), spoken("Here is a follow-up."))
    finally:
        await client.close()
        await manager.stop()
