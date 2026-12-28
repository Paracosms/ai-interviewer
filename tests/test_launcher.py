"""Launcher checks use a temporary configuration, never the installed registry key."""
import json
from pathlib import Path
import struct
import subprocess
import sys
from unittest.mock import patch
from urllib.request import urlopen
import socket

import pytest

from native import launcher


@pytest.fixture
def installation(tmp_path, monkeypatch):
    config = tmp_path / "host.json"
    config.write_text(json.dumps(str(tmp_path)))
    monkeypatch.setattr(launcher, "CONFIG", config)
    folder = tmp_path / "trusted host"
    for file in (launcher.PYTHON, "interviewer/__main__.py", "interviewer/http_api.py", ".env"):
        path = folder / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    return folder


def test_practice_log_uses_configured_folder_without_audio_or_server(installation):
    launcher.CONFIG.write_text(json.dumps(str(installation)))
    message = dict(action="save_practice", filename="Practice-group-anagrams-123.txt",
                   folder="ignored", report="Group Anagrams · case 1\n" + "code\n" * 5000)
    with patch.object(launcher, "validate") as validate, patch.object(launcher, "launch") as launch:
        assert launcher.handle(message)["ok"]
        validate.assert_not_called()
        launch.assert_not_called()
    path = installation / "logs/no-mic" / message["filename"]
    assert path.read_bytes() == message["report"].encode()
    with pytest.raises(ValueError):
        launcher.handle(dict(message, report="replacement"))
    assert path.read_bytes() == message["report"].encode()
    for name in ("../escape.txt", "Practice-../escape.txt", "Practice-x.py", "Practice-x.txt:stream"):
        with pytest.raises(ValueError):
            launcher.handle(dict(message, filename=name))


def test_browse_persists_only_valid_picker_choices(installation, monkeypatch):
    monkeypatch.setattr(launcher, "browse", lambda _: str(installation))
    launcher.handle({"action": "browse"})
    monkeypatch.setattr(launcher, "browse", lambda _: "")
    launcher.handle({"action": "browse"})
    monkeypatch.setattr(launcher, "browse", lambda _: str(installation.parent))
    with pytest.raises(ValueError):
        launcher.handle({"action": "browse"})
    assert launcher.handle({"action": "location"})["folder"] == str(installation)
    with patch.object(launcher, "launch") as launch:
        launcher.handle({"action": "launch", "folder": "ignored", "port": 8765})
        launch.assert_called_once_with(installation, 8765)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows process flags")
@pytest.mark.parametrize("ready_after", [1, 65, None])
def test_audio_initialization_wait_is_bounded(installation, monkeypatch, ready_after):
    elapsed = 0

    def advance(_seconds):
        nonlocal elapsed
        elapsed += 1

    monkeypatch.setattr(launcher, "listening", lambda port: ready_after is not None and elapsed >= ready_after)
    with patch.object(launcher, "time") as clock, patch.object(subprocess, "Popen") as spawn:
        clock.monotonic.side_effect = lambda: elapsed
        clock.sleep.side_effect = advance
        child = spawn.return_value
        child.poll.return_value = None
        if ready_after is None:
            with pytest.raises(ValueError, match="port 8765 within 100s"):
                launcher.launch(installation, 8765)
            child.terminate.assert_called_once()
        else:
            launcher.launch(installation, 8765)
            assert elapsed == ready_after
            child.terminate.assert_not_called()
        spawn.assert_called_once()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows native messaging")
def test_installed_wrapper_framing(tmp_path):
    from native.install import prepare

    manifest = json.loads(prepare(tmp_path / "test install").read_text())
    assert manifest["allowed_extensions"] == ["leetcode-ai-interviewer@local.invalid"]
    data = json.dumps({"action": "location"}).encode()
    output = subprocess.check_output(
        [manifest["path"]], input=struct.pack("<I", len(data)) + data, timeout=10,
    )
    assert struct.unpack("<I", output[:4])[0] == len(output) - 4
    assert Path(json.loads(output[4:])["folder"]) == Path(__file__).resolve().parents[1] / "host"


@pytest.mark.skipif(sys.platform != "win32", reason="Windows process flags")
def test_hidden_host_start_and_health(monkeypatch):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    monkeypatch.setenv("GEMINI_API_KEY", "local-test-only")
    monkeypatch.setenv("LOCAL_PORT", str(port))
    monkeypatch.setattr(launcher, "PYTHON", Path(sys.executable))
    folder = Path(__file__).resolve().parents[1] / "host"
    children = []
    popen = subprocess.Popen

    def spawn(*args, **kwargs):
        children.append(popen(*args, **kwargs))
        return children[-1]

    try:
        with patch.object(subprocess, "Popen", spawn):
            launcher.launch(folder, port)
            launcher.launch(folder, port)
        assert len(children) == 1
        with urlopen(f"http://127.0.0.1:{port}/health", timeout=3) as response:
            assert json.load(response)["sessionStatus"] == "stopped"
    finally:
        for child in children:
            child.terminate()
            child.wait(timeout=5)
