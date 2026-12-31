import asyncio
from pathlib import Path

import pytest
from google.genai import types

from interviewer.audio_io import AudioIO
from interviewer.config import ConfigurationError, load_config
from interviewer.gemini_session import (
    GeminiLiveSession,
    build_live_config,
    build_system_instruction,
    classify_gemini_error,
)
from interviewer.logging_utils import SessionJsonLogger
from interviewer.state import InterviewState


class ApiErrorForTest(Exception):
    status_code = 429


class InvalidKeyErrorForTest(Exception):
    code = 400
    message = "API_KEY_INVALID"

    def __str__(self):
        return self.message


class ModelUnavailableErrorForTest(Exception):
    code = 404


def make_config(tmp_path: Path):
    return load_config(
        tmp_path / ".env",
        environ={"GEMINI_API_KEY": "test-key"},
    )


def make_running_state() -> InterviewState:
    state = InterviewState()
    state.begin(
        page_url="https://leetcode.com/problems/two-sum/",
        problem_title="Two Sum",
        language="python3",
        code="pass",
        code_version=1,
        now=0,
    )
    state.mark_running()
    return state


def test_live_config_enables_required_audio_and_session_features() -> None:
    config = build_live_config(voice="Kore", system_instruction="test")
    dumped = config.model_dump(exclude_none=True, by_alias=True)
    assert dumped["responseModalities"] == [types.Modality.AUDIO]
    assert dumped["inputAudioTranscription"] == {}
    assert dumped["outputAudioTranscription"] == {}
    assert dumped["realtimeInputConfig"]["automaticActivityDetection"]["disabled"] is True
    assert dumped["thinkingConfig"]["thinkingLevel"] == types.ThinkingLevel.MINIMAL
    assert dumped["sessionResumption"] == {}
    assert dumped["contextWindowCompression"] == {"slidingWindow": {}}


def test_thinking_level_is_configurable_and_validated(tmp_path: Path) -> None:
    configured = load_config(
        tmp_path / ".env",
        environ={"GEMINI_API_KEY": "test-key", "GEMINI_THINKING_LEVEL": "medium"},
    )
    assert configured.gemini_thinking_level == "medium"
    with pytest.raises(ConfigurationError, match="GEMINI_THINKING_LEVEL"):
        load_config(
            tmp_path / ".env",
            environ={"GEMINI_API_KEY": "test-key", "GEMINI_THINKING_LEVEL": "extreme"},
        )


def test_runtime_prompt_is_appended_to_editable_prompt(tmp_path: Path) -> None:
    prompt_path = tmp_path / "interviewer_prompt.txt"
    prompt_path.write_text("CUSTOM BEHAVIOR", encoding="utf-8")
    instruction = build_system_instruction(
        prompt_path=prompt_path,
        problem_title="Two Sum",
        problem_text="Problem statement",
        language="python3",
        code="pass",
    )
    assert instruction.startswith("CUSTOM BEHAVIOR")
    assert "RUNTIME RULES" in instruction
    assert "Two Sum" in instruction
    assert "pass" in instruction
    assert "PRIVATE INTERVIEWER DOSSIER" in instruction
    assert "not externally searched or verified" in instruction
    assert "analysis_confidence is low" in instruction
    assert "request_micro_hint" in instruction


def test_voice_mock_requires_contract_specific_probes_and_stage_fair_feedback():
    instruction = build_system_instruction(
        prompt_path=Path(__file__).parents[1] / "interviewer_prompt.txt",
        problem_title="Compare Versions", problem_text="Compare valid version strings.",
        language="python3", code="", site="coderpad", interview_instructions="Ask about CI/CD.",
    )
    compact = " ".join(instruction.split())
    for rule in (
        "complete input and output contract", "int cannot convert a list",
        "probe one missing detail", "what blocks a merge", "restore a working release",
        "Never penalize a candidate for omitting requirements before they were introduced",
        "mockProgress.stage is authoritative", "Before feedback or a debrief, fetch",
        "never authorizes dictating code", "Do not reassign them",
    ):
        assert rule in compact


def test_runtime_prompt_makes_interview_untimed_and_user_ended(tmp_path: Path) -> None:
    prompt_path = tmp_path / "interviewer_prompt.txt"
    prompt_path.write_text(
        "CUSTOM BEHAVIOR\nWhen time is up, end the interview.",
        encoding="utf-8",
    )

    instruction = build_system_instruction(
        prompt_path=prompt_path,
        problem_title="Two Sum",
        problem_text="Problem statement",
        language="python3",
        code="pass",
    )

    assert "unlimited-time practice session" in instruction
    assert "there is no interview deadline" in instruction
    assert "elapsedSeconds value" in instruction
    assert "Never announce that the interview is over" in instruction
    assert "candidate explicitly asks to stop or end it" in instruction


def test_common_quota_error_is_user_readable() -> None:
    message = classify_gemini_error(ApiErrorForTest())
    assert "rate limit or project quota" in message
    assert "free-tier" not in message
    assert "No paid fallback" in message


def test_auth_and_model_errors_are_not_misreported_as_network_failures() -> None:
    assert "rejected" in classify_gemini_error(InvalidKeyErrorForTest())
    assert "model is unavailable" in classify_gemini_error(ModelUnavailableErrorForTest())


def test_resumption_handle_is_kept_in_memory_and_not_logged(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    logger = SessionJsonLogger(tmp_path / "logs")
    session = GeminiLiveSession(
        config=config,
        audio=AudioIO(),
        system_instruction="test",
        logger=logger,
        client=object(),
    )
    logger.start(now=0)
    session._process_message(
        types.LiveServerMessage(
            session_resumption_update=types.LiveServerSessionResumptionUpdate(
                new_handle="sensitive-handle", resumable=True
            )
        )
    )
    assert session._resumption_handle == "sensitive-handle"
    contents = logger.path.read_text(encoding="utf-8")
    assert "sensitive-handle" not in contents


def test_live_config_uses_a_resumption_handle_without_exposing_it() -> None:
    config = build_live_config(
        voice="Kore",
        system_instruction="test",
        resumption_handle="sensitive-handle",
    )
    assert config.session_resumption.handle == "sensitive-handle"


def test_usage_metadata_log_includes_configured_model(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    logger = SessionJsonLogger(tmp_path / "logs")
    session = GeminiLiveSession(
        config=config,
        audio=AudioIO(),
        system_instruction="test",
        logger=logger,
        client=object(),
    )
    logger.start(now=0)
    session._process_message(
        types.LiveServerMessage(
            usage_metadata=types.UsageMetadata(total_token_count=42)
        )
    )
    contents = logger.path.read_text(encoding="utf-8")
    assert '"event":"usage_metadata"' in contents
    assert '"total_token_count":42' in contents
    assert '"model":"gemini-live-1"' in contents


@pytest.mark.asyncio
async def test_interruption_clears_playback_and_logs_transcriptions(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    audio = AudioIO()
    logger = SessionJsonLogger(tmp_path / "logs")
    session = GeminiLiveSession(
        config=config,
        audio=audio,
        system_instruction="test",
        logger=logger,
        client=object(),
    )
    logger.start(now=0)
    audio.write_model_audio(b"queued")
    message = types.LiveServerMessage(
        server_content=types.LiveServerContent(
            interrupted=True,
            input_transcription=types.Transcription(text="hello"),
            output_transcription=types.Transcription(text="welcome"),
        )
    )
    session._process_message(message)
    assert len(audio.output_buffer) == 0
    lines = (logger.path).read_text(encoding="utf-8").splitlines()
    assert '"event":"input_transcript"' in "\n".join(lines)
    assert '"event":"output_transcript"' in "\n".join(lines)
    await session.stop()


def test_interrupted_message_does_not_requeue_stale_audio(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    audio = AudioIO()
    session = GeminiLiveSession(
        config=config,
        audio=audio,
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=object(),
    )
    message = types.LiveServerMessage(
        server_content=types.LiveServerContent(
            interrupted=True,
            model_turn=types.Content(
                parts=[
                    types.Part(
                        inline_data=types.Blob(data=b"stale", mime_type="audio/pcm;rate=24000")
                    )
                ]
            ),
        )
    )
    session._process_message(message)
    assert len(audio.output_buffer) == 0


def test_turn_complete_marks_buffer_to_drain_short_audio(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    audio = AudioIO()
    session = GeminiLiveSession(
        config=config,
        audio=audio,
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=object(),
    )
    session._process_message(
        types.LiveServerMessage(
            server_content=types.LiveServerContent(
                model_turn=types.Content(
                    parts=[
                        types.Part(
                            inline_data=types.Blob(
                                data=b"tail", mime_type="audio/pcm;rate=24000"
                            )
                        )
                    ]
                ),
                turn_complete=True,
            )
        )
    )
    assert audio.output_buffer.read(8) == b"tail"


def decision_client(intent):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    response = {"answers": {"intent": {"type": "choice", "choice": intent}}}
    return SimpleNamespace(evaluate=AsyncMock(return_value=response), close=AsyncMock())


@pytest.mark.asyncio
async def test_greeting_and_pending_reply_resist_short_microphone_noise(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock

    live = GeminiLiveSession(
        config=make_config(tmp_path), audio=AudioIO(), system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"), client=object(),
        decisions=decision_client("question"), state=make_running_state(),
    )
    session = AsyncMock()
    frame = b"\x01\x00" * 320
    monkeypatch.setattr(live._vad._vad, "is_speech", lambda *_: True)
    live.focus.greeting()
    live.focus.receive(b"hello!", "Welcome", True)
    sender = asyncio.create_task(live._send_microphone(session))
    try:
        await live.audio.input_queue.put(frame * 10)
        await asyncio.sleep(0.03)
        session.send_realtime_input.assert_not_awaited()
        assert live.audio.output_buffer.read(6) == b"hello!"
        live.focus.observe(1)
        live.focus.start()
        live.focus.transcript("Can you hear me?")
        live.focus.end()
        await live.focus.task
        await live.audio.input_queue.put(frame * 3)
        await asyncio.sleep(0.03)
        session.send_realtime_input.assert_not_awaited()
        assert live.focus.allowed
        await live.audio.input_queue.put(frame * 5)
        await asyncio.sleep(0.03)
        assert "activity_start" in session.send_realtime_input.await_args_list[0].kwargs
        assert live.focus.speaking and live.focus.deadline
        live.focus.transcript("Here's my next question.")
        assert live.focus.speaking and not live.focus.deadline
    finally:
        sender.cancel()
        await asyncio.gather(sender, return_exceptions=True)


@pytest.mark.asyncio
async def test_ambiguous_transcript_holds_response_until_question_arrives(tmp_path: Path) -> None:
    audio = AudioIO()
    live = GeminiLiveSession(
        config=make_config(tmp_path),
        audio=audio,
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=object(),
        decisions=decision_client("question"),
        state=make_running_state(),
    )
    live.focus.transcript("I think the loop should um")
    assert audio.output_held is True
    live.focus.transcript("Can I assume the input is nonempty?")
    await live.focus.task
    assert audio.output_held is False


@pytest.mark.asyncio
async def test_focus_mode_drops_unsolicited_output_but_allows_a_direct_question(tmp_path: Path) -> None:
    state = make_running_state()
    state.set_interaction_mode("focus")
    audio = AudioIO()
    live = GeminiLiveSession(
        config=make_config(tmp_path),
        audio=audio,
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=object(),
        decisions=decision_client("question"),
        state=state,
    )
    audio_message = types.LiveServerMessage(
        server_content=types.LiveServerContent(
            model_turn=types.Content(parts=[types.Part(inline_data=types.Blob(data=b"nope", mime_type="audio/pcm;rate=24000"))])
        )
    )
    live._process_message(audio_message)
    assert len(audio.output_buffer) == 0

    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            input_transcription=types.Transcription(text="Can you explain this constraint?")
        )
    ))
    live._process_message(audio_message)
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            output_transcription=types.Transcription(text="The constraint means this."),
            turn_complete=True,
        )
    ))
    await live.focus.task
    assert len(audio.output_buffer) == 4


@pytest.mark.asyncio
async def test_permitted_focus_audio_streams_without_transcription_dependency(tmp_path: Path) -> None:
    state = make_running_state()
    state.set_interaction_mode("focus")
    audio = AudioIO()
    live = GeminiLiveSession(
        config=make_config(tmp_path),
        audio=audio,
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=object(),
        decisions=decision_client("question"),
        state=state,
    )

    # 1. Permitted Focus audio plays when output transcription is completely ABSENT
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            input_transcription=types.Transcription(text="Why does this test fail?")
        )
    ))
    live._process_message(type("AudioMessage", (), {"data": b"direct-pcm"})())
    assert len(audio.output_buffer) == len(b"direct-pcm")
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(turn_complete=True)
    ))
    assert len(audio.output_buffer) == len(b"direct-pcm")

    await live.focus.task
    # Clear for next scenario
    audio.clear_output()

    # 2. Permitted Focus audio plays when transcription arrives AFTER turn_complete
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            input_transcription=types.Transcription(text="How should I handle empty arrays?")
        )
    ))
    live._process_message(type("AudioMessage", (), {"data": b"early-audio"})())
    assert len(audio.output_buffer) == len(b"early-audio")
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(turn_complete=True)
    ))
    await live.focus.task
    # Late transcript arriving after turn_complete
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            output_transcription=types.Transcription(text="Check array length first.")
        )
    ))
    assert len(audio.output_buffer) == len(b"early-audio")


@pytest.mark.asyncio
async def test_focus_mode_drops_self_talk_and_does_not_gate_on_silence_transcription(tmp_path: Path) -> None:
    state = make_running_state()
    state.set_interaction_mode("focus")
    audio = AudioIO()
    live = GeminiLiveSession(
        config=make_config(tmp_path),
        audio=audio,
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=object(),
        decisions=decision_client("question"),
        state=state,
    )

    live.focus.decisions = decision_client("self_talk")
    # Unfinished self-talk is rejected
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            input_transcription=types.Transcription(text="How do we do that? Um")
        )
    ))
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            model_turn=types.Content(parts=[types.Part(
                inline_data=types.Blob(data=b"nope", mime_type="audio/pcm;rate=24000")
            )]),
            turn_complete=True,
        )
    ))
    await live.focus.task
    assert len(audio.output_buffer) == 0
    live.focus.decisions = decision_client("question")

    # Permitted question streams PCM directly without literal silence gating
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            input_transcription=types.Transcription(text="Can you respond?")
        )
    ))
    live._process_message(type("AudioMessage", (), {"data": b"spoken-pcm"})())
    live._process_message(types.LiveServerMessage(
        server_content=types.LiveServerContent(
            output_transcription=types.Transcription(text="(Silence)"),
            turn_complete=True,
        )
    ))
    await live.focus.task
    assert len(audio.output_buffer) == len(b"spoken-pcm")


def test_receiver_stays_connected_across_model_turns(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    audio = AudioIO()
    live = GeminiLiveSession(
        config=config,
        audio=audio,
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=object(),
    )

    class TwoTurnSession:
        def __init__(self) -> None:
            self.receive_calls = 0

        def receive(self):
            self.receive_calls += 1
            call_number = self.receive_calls

            async def messages():
                yield types.LiveServerMessage(
                    server_content=types.LiveServerContent(
                        model_turn=types.Content(
                            parts=[
                                types.Part(
                                    inline_data=types.Blob(
                                        data=f"turn-{call_number}".encode(),
                                        mime_type="audio/pcm;rate=24000",
                                    )
                                )
                            ]
                        ),
                        turn_complete=True,
                    )
                )
                if call_number == 2:
                    live.stop_event.set()

            return messages()

    sdk_session = TwoTurnSession()
    asyncio.run(live._receive_messages(sdk_session))

    assert sdk_session.receive_calls == 2
    assert len(audio.output_buffer) == len(b"turn-1turn-2")


def test_receiver_ignores_sdk_close_error_during_stop(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    live = GeminiLiveSession(
        config=config,
        audio=AudioIO(),
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=object(),
    )

    class ClosingSession:
        def receive(self):
            async def messages():
                live.stop_event.set()
                raise RuntimeError("APIError: 1000 None")
                yield  # pragma: no cover - makes this an async generator.

            return messages()

    asyncio.run(live._receive_messages(ClosingSession()))


class FakeAudio:
    def __init__(self) -> None:
        self.started = False
        self.stopped = False
        self.output_held = False
        self.suppressed_input_blocks = 0

    @property
    def playback_stats(self) -> dict[str, int]:
        return {
            "prebufferMs": 1000,
            "underrunCount": 0,
            "maxBufferedMs": 0,
        }

    def start(self) -> None:
        self.started = True

    async def read_microphone(self) -> bytes:
        import asyncio

        await asyncio.sleep(0)
        return b"audio"

    def write_model_audio(self, data: bytes) -> None:
        del data

    def should_forward_microphone(self) -> bool:
        return True

    def hold_model_output(self) -> None:
        self.output_held = True

    def release_model_output(self) -> None:
        self.output_held = False

    def clear_output(self) -> None:
        self.output_held = False
        return None

    def finish_model_turn(self) -> None:
        return None

    def stop(self) -> None:
        self.stopped = True


class FakeSession:
    def __init__(self, owner, number: int) -> None:
        self.owner = owner
        self.number = number
        self.sent_initial_turn = False

    async def send_client_content(self, **kwargs) -> None:
        del kwargs
        self.sent_initial_turn = True

    async def send_realtime_input(self, **kwargs) -> None:
        del kwargs

    async def close(self) -> None:
        return None

    async def _messages(self):
        stop_after = getattr(self.owner, "_test_stop_after_connection", 3)
        if self.number < stop_after:
            yield types.LiveServerMessage(
                session_resumption_update=types.LiveServerSessionResumptionUpdate(
                    new_handle=f"resume-me-{self.number}", resumable=True
                ),
                go_away=types.LiveServerGoAway(time_left=f"{self.number}s"),
            )
        else:
            yield types.LiveServerMessage(
                server_content=types.LiveServerContent(turn_complete=True)
            )
            self.owner.stop_event.set()

    def receive(self):
        return self._messages()


class FakeConnectContext:
    def __init__(self, owner, session) -> None:
        self.owner = owner
        self.session = session

    async def __aenter__(self):
        return self.session

    async def __aexit__(self, exc_type, exc, traceback):
        del exc_type, exc, traceback
        return False


class FakeClient:
    class Aio:
        def __init__(self, owner) -> None:
            self.live = owner

    def __init__(self, owner) -> None:
        self.owner = owner
        self.aio = self.Aio(self)
        self.calls = []

    def connect(self, *, model, config):
        self.calls.append((model, config))
        return FakeConnectContext(
            self.owner,
            FakeSession(self.owner, len(self.calls)),
        )


def test_go_away_reconnects_with_latest_handle(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    audio = FakeAudio()
    logger = SessionJsonLogger(tmp_path / "logs")
    reconnecting = []
    session = GeminiLiveSession(
        config=config,
        audio=audio,
        system_instruction="test",
        logger=logger,
        client=None,
        on_reconnecting=lambda: reconnecting.append(True),
    )
    client = FakeClient(session)
    session.client = client
    session._reconnect_delays = (0.0, 0.0)

    import asyncio

    asyncio.run(session.run())

    assert audio.started is True
    assert audio.stopped is True
    assert len(client.calls) == 3
    assert client.calls[1][1].session_resumption.handle == "resume-me-1"
    assert client.calls[2][1].session_resumption.handle == "resume-me-2"
    assert reconnecting == [True, True]
    transcripts = list(config.transcripts_dir.iterdir())
    assert len(transcripts) == 1
    assert transcripts[0].read_text(encoding="utf-8").startswith(
        f"This transcript is based off the log: {logger.path.name}\n"
    )


def test_planned_go_away_rotations_do_not_exhaust_retry_budget(tmp_path: Path) -> None:
    config = make_config(tmp_path)
    session = GeminiLiveSession(
        config=config,
        audio=FakeAudio(),
        system_instruction="test",
        logger=SessionJsonLogger(tmp_path / "logs"),
        client=None,
    )
    session._test_stop_after_connection = 7
    client = FakeClient(session)
    session.client = client
    session._reconnect_delays = (0.0, 0.0, 0.0)

    asyncio.run(session.run())

    assert len(client.calls) == 7
    assert all(call[1].session_resumption.handle for call in client.calls[1:])


def test_audio_playback_stats_logged_at_session_shutdown(tmp_path: Path, monkeypatch) -> None:
    import json

    config = make_config(tmp_path)
    audio = AudioIO()
    # Keep the real playback buffer and logging, without opening OS devices.
    monkeypatch.setattr(audio, "start", lambda: None)
    audio.write_model_audio(b"A" * 48_000)
    audio.output_buffer.read(960)

    logger = SessionJsonLogger(config.logs_dir)
    session = GeminiLiveSession(
        config=config,
        audio=audio,
        system_instruction="test",
        logger=logger,
        client=None,
    )
    session._test_stop_after_connection = 1
    client = FakeClient(session)
    session.client = client
    session._reconnect_delays = (0.0,)

    asyncio.run(session.run())

    assert logger.path.parent == tmp_path / "logs/interview"
    lines = logger.path.read_text(encoding="utf-8").splitlines()
    stats_events = [
        json.loads(line)
        for line in lines
        if json.loads(line).get("event") == "audio_playback_stats"
    ]
    assert len(stats_events) == 1
    payload = stats_events[0]["payload"]
    assert payload == {
        "prebufferMs": 250,
        "underrunCount": 0,
        "maxBufferedMs": 1000,
    }
    # Verify purely numeric and no raw audio/transcription data
    for val in payload.values():
        assert isinstance(val, int) and not isinstance(val, bool)
