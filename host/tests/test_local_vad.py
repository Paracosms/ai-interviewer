import math
import struct

import pytest

from interviewer.local_vad import LocalVoiceActivityDetector


def make_sine_frame(freq: float = 300.0, sample_rate: int = 16000, duration_ms: int = 20) -> bytes:
    num_samples = int(sample_rate * (duration_ms / 1000.0))
    samples = []
    for i in range(num_samples):
        val = int(16000 * math.sin(2 * math.pi * freq * (i / sample_rate)))
        samples.append(val)
    return struct.pack(f"<{num_samples}h", *samples)


def make_silence_frame(sample_rate: int = 16000, duration_ms: int = 20) -> bytes:
    num_samples = int(sample_rate * (duration_ms / 1000.0))
    return b"\x00" * (num_samples * 2)


def test_vad_initial_state_is_idle():
    detector = LocalVoiceActivityDetector()
    assert not detector.in_speech

    silence = make_silence_frame()
    events = detector.process_chunk(silence)
    assert events == []
    assert not detector.in_speech


def test_interruption_needs_sustained_speech_and_keeps_preroll(monkeypatch):
    detector = LocalVoiceActivityDetector()
    monkeypatch.setattr(detector._vad, "is_speech", lambda *_: True)
    voice, quiet = make_sine_frame(), make_silence_frame()
    assert not detector.process_chunk(voice * 3 + quiet * 10, confirming_interruption=True)
    assert not detector.process_chunk(voice * 7, confirming_interruption=True)
    events = detector.process_chunk(voice, confirming_interruption=True)
    assert events[0] == ("activity_start", None)
    assert events[1][1].endswith(voice * 8)
    assert not any(kind == "activity_end" for kind, _ in detector.process_chunk(quiet * 59))
    assert detector.process_chunk(quiet)[-1] == ("activity_end", None)
    assert detector.last_activity["voicedMs"] == 160
    assert detector.last_activity["endSilenceMs"] == 1200
    assert detector.last_activity["typing"] is False


def test_long_explanations_still_get_full_silence_threshold(monkeypatch):
    detector = LocalVoiceActivityDetector()
    monkeypatch.setattr(detector._vad, "is_speech", lambda *_: True)
    detector.process_chunk(make_sine_frame() * 800)
    assert detector.in_speech
    detector.process_chunk(make_silence_frame() * 59)
    assert detector.in_speech
    assert detector.process_chunk(make_silence_frame())[-1] == ("activity_end", None)


@pytest.mark.parametrize("typing", [False, True])
def test_long_walkthrough_ends_on_pause_despite_short_clicks(monkeypatch, typing):
    detector = LocalVoiceActivityDetector()
    monkeypatch.setattr(detector._vad, "is_speech", lambda *_: True)
    voice, quiet = make_sine_frame(), make_silence_frame()
    detector.process_chunk(voice * 1500, typing_active=typing)
    assert detector.in_speech
    detector.process_chunk(quiet * 20 + voice * 3 + quiet * 19, typing_active=typing)
    assert detector.in_speech
    assert detector.process_chunk(quiet, typing_active=typing)[-1] == ("activity_end", None)
    assert detector.last_activity["endSilenceMs"] == 800


def test_vad_speech_start_emits_start_and_flushes_preroll():
    detector = LocalVoiceActivityDetector(pre_roll_ms=120, frame_duration_ms=20)
    silence = make_silence_frame()
    detector.process_chunk(silence)

    voice_frame = make_sine_frame(freq=250.0)
    assert not detector.process_chunk(voice_frame * 3)
    assert detector.process_chunk(voice_frame) == [
        ("activity_start", None), ("audio", silence + voice_frame * 4)]
    assert detector.in_speech


def test_vad_silence_hangover_extends_when_typing_active():
    detector = LocalVoiceActivityDetector(
        normal_silence_ms=60,  # 3 frames of 20ms
        typing_silence_ms=120,  # 6 frames of 20ms
        frame_duration_ms=20,
    )
    voice_frame = make_sine_frame(freq=250.0)
    silence = make_silence_frame()

    # Trigger speech
    detector.process_chunk(voice_frame * 4)
    assert detector.in_speech

    # With typing_active=True, 3 unvoiced frames should NOT trigger activity_end
    for _ in range(3):
        events = detector.process_chunk(silence, typing_active=True)
        assert not any(e[0] == "activity_end" for e in events)
        assert detector.in_speech

    # When reaching 6 frames, activity_end is emitted
    end_emitted = False
    for _ in range(3):
        events = detector.process_chunk(silence, typing_active=True)
        if any(e[0] == "activity_end" for e in events):
            end_emitted = True
    assert end_emitted
    assert not detector.in_speech


def test_vad_transient_noise_during_silence_does_not_prevent_activity_end():
    detector = LocalVoiceActivityDetector(
        normal_silence_ms=80,  # 4 frames of 20ms
        frame_duration_ms=20,
    )
    voice_frame = make_sine_frame(freq=250.0)
    silence = make_silence_frame()

    # Trigger speech
    detector.process_chunk(voice_frame * 4)
    assert detector.in_speech

    # Frame 1: silence
    detector.process_chunk(silence)
    # Frame 2: isolated transient noise (1 frame)
    detector.process_chunk(voice_frame)
    # Frames 3, 4, 5: silence
    detector.process_chunk(silence)
    detector.process_chunk(silence)
    events = detector.process_chunk(silence)

    # The single noise glitch did not reset silence counting; activity_end is emitted
    assert any(e[0] == "activity_end" for e in events)
    assert not detector.in_speech

