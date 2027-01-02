"""CoderPad sandbox sessions, exercised offline with fake Gemini and audio."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from aiohttp.test_utils import TestClient, TestServer
from google.genai import types

from interviewer.audio_io import AudioIO
from interviewer.coderpad import RunLog, clean_console
from interviewer.config import load_config
from interviewer.focus import FocusController
from interviewer.gemini_session import GeminiLiveSession, build_system_instruction
from interviewer.hint_gate import HintGate
from interviewer.http_api import RUNTIME_KEY, create_app
from interviewer.interview_tools import InterviewToolService
from interviewer.logging_utils import SessionJsonLogger
from interviewer.state import InterviewState, InterviewStatus, problem_identity
from interviewer.turn_taking import requests_help

from test_interview_tools import ready_analysis_context

SANDBOX = "https://app.coderpad.io/sandbox"
PROBLEM = "Return indices of two numbers that add up to target."


class Controller:
    def __init__(self):
        self.runs, self.syncs, self.typing = [], [], 0

    async def start(self, payload, state):
        self.payload = payload

    async def stop(self):
        pass

    def log_code_update(self, result, state, **kwargs):
        pass

    def log_run(self, run):
        self.runs.append((run.number, run.status))

    def log_sync(self, state):
        self.syncs.append(state.code_sync_status)

    def sustained_typing(self):
        self.typing += 1

    def log_interaction_mode(self, source, state):
        pass


def start_payload(**changes):
    return {
        "protocolVersion": 1, "pageUrl": SANDBOX, "problemSlug": "coderpad-sandbox",
        "problemTitle": "Two Sum", "problemText": PROBLEM, "language": "python3",
        "code": "print('start')\n", "codeVersion": 1, "codeSourceId": "coderpad", **changes,
    }


class Sandbox:
    """A started CoderPad session behind the real HTTP API."""

    async def __aenter__(self):
        config = load_config(environ={"GEMINI_API_KEY": "test-key"}, env_file="unused.env")
        self.controller = Controller()
        self.app = create_app(config, controller=self.controller)
        self.state = self.app[RUNTIME_KEY].state
        self.client = TestClient(TestServer(self.app))
        await self.client.start_server()
        response = await self.client.post("/session/start", json=start_payload())
        self.session = (await response.json())["sessionId"]
        return self

    async def __aexit__(self, *exc):
        await self.client.close()

    async def post(self, path, **body):
        response = await self.client.post(
            path, json={"protocolVersion": 1, "sessionId": self.session, **body})
        return response.status, await response.json()

    async def code(self, code, version, **changes):
        return await self.post("/session/code", pageUrl=SANDBOX, language="python3", code=code,
                               codeVersion=version, codeSourceId="coderpad", **changes)

    async def started(self, run_id, code, version):
        return await self.post("/session/run", phase="started", runId=run_id, code=code, codeVersion=version)

    async def finished(self, run_id, output, status="finished", note=""):
        return await self.post("/session/run", phase="finished", runId=run_id, status=status,
                               output=output, note=note)

    def tools(self, **kwargs):
        return InterviewToolService(self.state, HintGate(), **kwargs)


def test_only_the_personal_sandbox_is_recognized():
    for url in (SANDBOX, SANDBOX + "/", SANDBOX + "?question_id=1", SANDBOX + "#x"):
        assert problem_identity(url) == ("app.coderpad.io", "sandbox")
    for url in ("https://app.coderpad.io/MRYN9FD3", "https://app.coderpad.io/sandbox-interview",
                "https://app.coderpad.io/sandbox/MRYN9FD3", "https://coderpad.io/sandbox",
                "http://app.coderpad.io/sandbox", "https://embed.coderpad.io/sandbox",
                "https://app.coderpad.io.example.com/sandbox"):
        assert problem_identity(url) is None


@pytest.mark.asyncio
async def test_start_validates_the_pasted_problem_language_and_page():
    async with Sandbox() as sandbox:
        assert sandbox.state.site == "coderpad" and sandbox.state.strict_assistance
        assert len(sandbox.session) == 32
        status = await (await sandbox.client.get("/session/status")).json()
        assert (status["site"], status["sessionId"]) == ("coderpad", sandbox.session)
        for bad in ({"pageUrl": "https://app.coderpad.io/MRYN9FD3"}, {"language": "java"},
                    {"problemText": "too short"}):
            response = await sandbox.client.post("/session/start", json=start_payload(**bad))
            assert response.status == 400, bad
        # LeetCode still needs a fully extracted description.
        response = await sandbox.client.post(
            "/session/start",
            json=start_payload(pageUrl="https://leetcode.com/problems/two-sum/"))
        assert response.status == 400


@pytest.mark.asyncio
async def test_run_output_stays_with_the_code_that_ran():
    async with Sandbox() as sandbox:
        await sandbox.code("print(1)\n", 2)
        await sandbox.started("a", "print(1)\n", 2)
        await sandbox.code("print(2)\n", 3)  # Edited while the run finishes.
        status, body = await sandbox.finished("a", "\x1b]0;IPython\x071\r\n\r")
        assert (status, body["run"], body["status"]) == (200, 1, "finished")

        state = sandbox.tools().get_current_interview_state()
        assert state["code"] == "print(2)\n" and state["codeVersion"] == 3
        assert state["runs"] == [{
            "run": 1, "editorRevision": 2, "status": "finished", "ranCurrentEditorCode": False,
            "executedCode": "print(1)\n", "consoleOutput": "1",
        }]


@pytest.mark.asyncio
async def test_duplicate_events_are_ignored_and_unmatched_results_are_flagged():
    async with Sandbox() as sandbox:
        await sandbox.started("a", "x", 1)
        assert (await sandbox.started("a", "x", 1))[1]["result"] == "ignored_duplicate"
        await sandbox.finished("a", "one")
        assert (await sandbox.finished("a", "other"))[1]["result"] == "ignored_duplicate"
        assert (await sandbox.code("print('start')\n", 1))[1]["result"] == "ignored_duplicate"

        # A result whose Run was never captured has no code to attach to.
        assert (await sandbox.finished("ghost", "3\n"))[1]["status"] == "uncertain"
        # A second Run before the first reports leaves the first unmatched.
        await sandbox.started("b", "y", 1)
        await sandbox.started("c", "z", 1)
        runs = sandbox.state.run_log.records
        assert [(run.number, run.status) for run in runs] == [
            (1, "finished"), (2, "uncertain"), (3, "uncertain"), (4, "running")]
        assert runs[0].output == "one" and runs[1].code is None
        # CoderPad's authoritative reply may still arrive for a flagged run.
        assert (await sandbox.finished("b", "late"))[1]["status"] == "finished"
        assert (await sandbox.finished("b", "", status="stopped"))[1]["result"] == "ignored_duplicate"
        await sandbox.finished("c", "partial", status="stopped")
        assert (await sandbox.finished("c", "", status="uncertain"))[1]["result"] == "ignored_duplicate"
        assert (await sandbox.finished("c", "complete"))[1]["status"] == "finished"


def test_run_history_is_bounded_but_still_deduplicated():
    log = RunLog()
    for number in range(8):
        log.start(str(number), code="x", revision=1)
        log.finish(str(number), status="finished", output="")
    assert [run.number for run in log.records] == [4, 5, 6, 7, 8]
    assert log.finish("0", status="finished", output="again") is None
    assert log.start("0", code="x", revision=1) is None


def test_console_cleanup_removes_terminal_codes():
    empty = "\x1b[?12l\x1b[?25h\x1b[22;0t\x1b]0;IPython: home/coderpad\x07\r"
    assert clean_console(empty) == ""
    traceback = (empty[:-1] + "all tests passed\r\nTraceback \x1b[0;36m(most recent call last)\x1b[0m:\r\n"
                 "\x1b[0;31mValueError\x1b[0m\x1b[0;31m:\x1b[0m boom\r\n\r\n\r")
    assert clean_console(traceback) == "all tests passed\nTraceback (most recent call last):\nValueError: boom"
    assert clean_console("10%\r100%\nab\bc") == "100%\nac"
    clean_console("cut \ud83d").encode("utf-8")


@pytest.mark.asyncio
async def test_running_empty_and_long_output_are_reported_as_such():
    async with Sandbox() as sandbox:
        await sandbox.started("slow", "x", 1)
        [run] = sandbox.tools().get_current_interview_state()["runs"]
        assert run["status"] == "running" and "consoleOutput" not in run  # Nothing to guess from.
        await sandbox.finished("slow", "")
        [run] = sandbox.tools().get_current_interview_state()["runs"]
        assert (run["status"], run["consoleOutput"]) == ("finished", "")
        await sandbox.started("loud", "x", 1)
        await sandbox.finished("loud", "A" * 9_000 + "ValueError: tail", status="halted",
                               note="Stopped: Program halted for excessive output!")
        run = sandbox.tools().get_current_interview_state()["runs"][-1]
        assert run["status"] == "halted" and run["note"].startswith("Stopped")
        assert len(run["consoleOutput"]) < 4_100 and run["consoleOutput"].endswith("ValueError: tail")


@pytest.mark.asyncio
async def test_other_tabs_and_old_sessions_cannot_touch_the_sandbox_session():
    async with Sandbox() as sandbox:
        leetcode = {"protocolVersion": 1, "pageUrl": "https://leetcode.com/problems/two-sum/",
                    "language": "python3", "code": "leak", "codeVersion": 9}
        for path, body in (("/session/code", leetcode),
                           ("/session/activity", {"protocolVersion": 1, "activity": "typing"})):
            response = await sandbox.client.post(path, json=body)
            assert response.status == 409 and (await response.json())["code"] == "session_ended"
        # The foreign update neither changed the code nor marked the sandbox disconnected.
        assert sandbox.state.code == "print('start')\n"
        assert sandbox.state.code_sync_status == "connected"
        assert sandbox.state.typing_started is None

        old = sandbox.session
        await sandbox.client.post("/session/start", json=start_payload())
        for path in ("/session/code", "/session/run", "/session/sync"):
            body = {"protocolVersion": 1, "sessionId": old, "pageUrl": SANDBOX, "language": "python3",
                    "code": "stale", "codeVersion": 50, "phase": "started", "runId": "r", "paused": True}
            response = await sandbox.client.post(path, json=body)
            assert response.status == 409, path
        assert sandbox.state.code == "print('start')\n" and not sandbox.state.run_log.records


@pytest.mark.asyncio
async def test_pausing_reports_the_reason_and_leaving_flags_open_runs():
    async with Sandbox() as sandbox:
        await sandbox.started("a", "x", 1)
        await sandbox.post("/session/sync", paused=True, reason="The sandbox is not set to Python 3.")
        state = sandbox.tools().get_current_interview_state()
        assert state["codeSyncStatus"] == "disconnected"
        assert state["syncNote"] == "The sandbox is not set to Python 3."
        assert state["runs"][0]["status"] == "running"  # The page is still there to report it.
        await sandbox.post("/session/sync", paused=True, left=True, reason="The tab left.")
        assert sandbox.state.run_log.latest.status == "uncertain"
        await sandbox.post("/session/sync", paused=False)
        assert sandbox.state.code_sync_status == "connected" and sandbox.state.sync_note is None
        assert sandbox.controller.syncs == ["disconnected", "disconnected", "connected"]


@pytest.mark.asyncio
async def test_run_capture_is_rejected_for_other_sites():
    async with Sandbox() as sandbox:
        body = start_payload(pageUrl="https://leetcode.com/problems/two-sum/", problemText=PROBLEM * 10)
        session = (await (await sandbox.client.post("/session/start", json=body)).json())["sessionId"]
        response = await sandbox.client.post("/session/run", json={
            "protocolVersion": 1, "sessionId": session, "runId": "a", "phase": "started",
            "code": "x", "codeVersion": 1})
        assert response.status == 409


@pytest.mark.asyncio
async def test_printed_success_is_console_text_without_a_verdict():
    async with Sandbox() as sandbox:
        await sandbox.started("a", "print('all tests passed')", 1)
        await sandbox.finished("a", "all tests passed\r\n")
        state = sandbox.tools().get_current_interview_state()
        assert state["runs"][0]["consoleOutput"] == "all tests passed"
        keys = json.dumps(state).lower()
        assert all(word not in keys for word in ("accepted", "verdict", "correct\""))
        assert state["interviewPhase"] != "complete"


@pytest.mark.asyncio
async def test_sandbox_state_keeps_the_solution_and_hints_behind_the_gate():
    async with Sandbox() as sandbox:
        service = sandbox.tools(problem_analysis=ready_analysis_context())
        state = service.get_current_interview_state()
        text = json.dumps(state)
        assert "hint_ladder" not in text and "intended_solution" not in text
        assert "single-pass hash map" not in text and "What prior information" not in text
        assert state["problemAnalysis"]["problemDossier"]["target_complexity"]["time_complexity"] == "O(n)"
        assert state["hintPolicy"] == "explicit_request_only"
        assert "secondsSinceCodeChange" not in state


@pytest.mark.asyncio
async def test_pauses_errors_and_model_claims_never_unlock_a_hint():
    async with Sandbox() as sandbox:
        now = sandbox.state.started_at_monotonic + 3_600  # An hour of silence, stuck on an error.
        service = sandbox.tools(clock=lambda: now, problem_analysis=ready_analysis_context())
        await sandbox.started("a", "x", 1)
        await sandbox.finished("a", "Traceback (most recent call last):\n  ValueError")
        looping = {"candidateUnproductivelyLooping": True, "candidateExplicitlyRequestedHelp": False}
        assert service.request_micro_hint(looping)["allowed"] is False
        claimed = {"candidateExplicitlyRequestedHelp": True}
        denied = service.request_micro_hint(claimed)
        assert denied["allowed"] is False and "explicit request" in denied["reason"]
        assert "problemDossier" not in json.dumps(denied)

        sandbox.state.record_help_request(now=now)
        allowed = service.request_micro_hint(claimed)
        assert allowed["allowed"] is True
        assert allowed["hint"]["question"] == "What prior information would help at checkpoint 1?"
        assert "problemAnalysis" not in allowed
        sandbox.state.last_hint_at = None
        assert service.request_micro_hint(claimed)["allowed"] is False  # One request, one hint.
        sandbox.state.record_help_request(now=now - 31)
        assert service.request_micro_hint(claimed)["allowed"] is False  # Too old.


def test_explicit_help_requests():
    for text in ("Can I get a hint?", "Could you give me a small hint", "I need a nudge", "hint please",
                 "Any hints?", "Can you help me?", "I'm stuck, can I get a hint", "Help me out here",
                 "I could use some help", "Point me in the right direction", "I don't see it. Can I get a hint?",
                 "No full solution, but can I get a clue", "Do you have a hint for me?",
                 "Can I ask for a hint?", "Hint?"):
        assert requests_help(text), text
    for text in ("Can I assume the input is sorted?", "I don't need a hint", "No hints please",
                 "Don't give me a hint", "I'm stuck", "Can you help me understand the statement?",
                 "What does the pointer point to?", "Should I use a two pointer approach?",
                 "That helps a lot", "Can you give me a moment?", "I think that covers it",
                 "The left pointer moves", "This will help me debug",
                 "Can I have a pointer to the previous node?"):
        assert not requests_help(text), text


def sandbox_state():
    state = InterviewState()
    state.begin(page_url=SANDBOX, problem_title="Two Sum", language="python3", code="", code_version=1)
    state.mark_running()
    return state


def gate_for(intent, state=None):
    state = state or sandbox_state()
    response = {"answers": {"intent": {"type": "choice", "choice": intent}}}
    decisions = SimpleNamespace(evaluate=AsyncMock(return_value=response), close=AsyncMock())
    return FocusController(state, AudioIO(), Mock(), decisions, "gemini-decision-2", AsyncMock())


async def speak(gate, text):
    gate.start()
    gate.transcript(text)
    gate.end()
    gate.receive(b"pcm!", "reply", True)
    await gate.task


@pytest.mark.asyncio
async def test_sandbox_audio_only_answers_the_candidate():
    gate = gate_for("discussion")
    gate.receive(b"hi!!", None, True)  # Greeting.
    assert gate.audio.output_buffer.read(4) == b"hi!!"
    # Audio the model produces on its own, such as after a pause or error, is dropped.
    gate.receive(b"hint", "Have you considered duplicates?", True)
    assert not len(gate.audio.output_buffer)
    # So is anything after a reconnect, which resets the gate.
    await speak(gate, "My approach uses a dictionary.")
    gate.reset()
    gate.receive(b"hint", None, True)
    assert not len(gate.audio.output_buffer)


@pytest.mark.asyncio
async def test_sandbox_suppresses_coding_narration_but_allows_discussion_while_typing():
    state = sandbox_state()
    state.mark_typing_activity()  # One recent keystroke, not yet Focus mode.
    gate = gate_for("discussion", state)
    await speak(gate, "So I will loop over the numbers.")
    assert not len(gate.audio.output_buffer) and not gate.focused

    gate = gate_for("discussion", state)
    await speak(gate, "I understand the first constraint.")
    assert gate.audio.output_buffer.read(4) == b"pcm!" and not gate.focused

    gate = gate_for("question", state)
    gate.start()
    gate.transcript("Can the list be empty?")
    gate.end()
    await gate.task
    gate.receive(b"yes!", None, False)
    gate.typing()  # A direct answer still being spoken is allowed to finish.
    assert len(gate.audio.output_buffer) == 4 and not gate.focused

    # LeetCode keeps its existing behavior.
    leetcode = InterviewState(status=InterviewStatus.RUNNING)
    leetcode.mark_typing_activity()
    other = gate_for("discussion", leetcode)
    await speak(other, "So I will loop over the numbers.")
    assert len(other.audio.output_buffer) == 4


@pytest.mark.asyncio
async def test_typing_cuts_off_sandbox_chatter():
    gate = gate_for("discussion")
    gate.start()
    gate.transcript("That is my idea.")
    gate.end()
    await gate.task
    gate.receive(b"chat", None, False)
    assert len(gate.audio.output_buffer) == 4
    gate.typing()
    assert gate.focused and not len(gate.audio.output_buffer)


@pytest.mark.asyncio
async def test_help_request_is_answered_and_recorded_without_the_classifier():
    gate = gate_for("self_talk")
    gate.state.set_interaction_mode("focus")
    await speak(gate, "Can I get a hint?")
    assert gate.state.help_request_pending() and len(gate.audio.output_buffer) == 4
    gate.decisions.evaluate.assert_not_called()
    gate.reset()
    await speak(gate, "Okay let me think.")
    assert not gate.state.help_request_pending()  # New words withdraw the unused request.


@pytest.mark.asyncio
async def test_hint_call_waits_for_a_trailing_transcript(tmp_path):
    config = load_config(tmp_path / ".env", environ={"GEMINI_API_KEY": "test-key"})
    state = sandbox_state()
    service = InterviewToolService(state, HintGate(), problem_analysis=ready_analysis_context())
    live = GeminiLiveSession(
        config=config, audio=AudioIO(), system_instruction="test", state=state,
        logger=SessionJsonLogger(tmp_path / "logs"), client=object(), tool_handler=service.call,
        decisions=SimpleNamespace(evaluate=AsyncMock(side_effect=TimeoutError()), close=AsyncMock()),
    )
    session = SimpleNamespace(send_tool_response=AsyncMock())
    call = types.LiveServerMessage(tool_call=types.LiveServerToolCall(function_calls=[
        types.FunctionCall(id="1", name="request_micro_hint",
                           args={"candidateExplicitlyRequestedHelp": True})]))
    assert await live._handle_tool_calls(session, call) is True
    session.send_tool_response.assert_not_called()
    live._process_message(types.LiveServerMessage(server_content=types.LiveServerContent(
        input_transcription=types.Transcription(text="Can I get a hint?"))))
    await asyncio.gather(*live._tool_tasks)
    [response] = session.send_tool_response.call_args.kwargs["function_responses"]
    assert response.response["output"]["allowed"] is True
    await live.stop()


def test_runtime_rules_are_shared_and_stricter_for_the_sandbox(tmp_path):
    prompt = tmp_path / "prompt.txt"
    prompt.write_text("EDITABLE", encoding="utf-8")
    build = lambda site: build_system_instruction(
        prompt_path=prompt, problem_title="T", problem_text="P", language="python3", code="", site=site)
    for site in ("leetcode", "neetcode", "coderpad"):
        text = build(site)
        assert "let the candidate propose tests before you raise any" in text
        assert "Never infer that code is correct or accepted" in text
        assert ("CODERPAD SANDBOX RULES" in text) == (site == "coderpad")
        assert "hint ladder stay with the host" in text
        assert "Never volunteer a solution strategy" in text
        assert "Never infer a quadratic" in text


def test_sandbox_tests_written_in_the_editor_keep_the_testing_phase():
    for url, phase in ((SANDBOX, "testing"), ("https://leetcode.com/problems/two-sum/", "implementation")):
        state = InterviewState()
        state.begin(page_url=url, problem_title="T", language="python3", code="", code_version=1)
        state.interview_phase = "testing"
        state.update_code(page_url=url, language="python3", code="print(f([]))", code_version=2)
        assert state.interview_phase == phase
