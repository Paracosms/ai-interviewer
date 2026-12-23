"""One Firefox native message per invocation. Only the local picker can change the path."""
import json
from pathlib import Path
import socket
import struct
import subprocess
import sys
import time

CONFIG = Path(__file__).with_name("host.json")
PYTHON = Path(".venv/Scripts/python.exe")
# Importing sounddevice enumerates Windows audio devices before HTTP can bind.
# On a cold start this can take a minute. Return as soon as the socket opens.
STARTUP_TIMEOUT_SECONDS = 100


def validate(folder):
    if not (folder / "interviewer/__main__.py").is_file() or not (folder / "interviewer/http_api.py").is_file():
        raise ValueError("Choose a trusted AI Interviewer host folder using Browse.")
    if not (folder / PYTHON).is_file():
        raise ValueError("Missing host virtual environment. Run setup.ps1.")
    if not (folder / ".env").is_file():
        raise ValueError("Missing host/.env. Run setup.ps1 and set GEMINI_API_KEY.")


def browse(folder):
    from tkinter import Tk, filedialog

    root = Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    try:
        return filedialog.askdirectory(
            parent=root, title="Choose a trusted AI Interviewer host folder to run",
            initialdir=str(folder if folder.is_dir() else Path.home()), mustexist=True,
        )
    finally:
        root.destroy()


def listening(port):
    with socket.socket() as sock:
        sock.settimeout(0.15)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def launch(folder, port):
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("Invalid extension port.")
    if listening(port):
        return  # Firefox verifies the HTTP protocol before sending any interview data.
    # Firefox closes the native job after the reply. Keep the server independent.
    try:
        child = subprocess.Popen(
            [str(folder / PYTHON), "-m", "interviewer", "--expected-port", str(port)],
            cwd=folder, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_BREAKAWAY_FROM_JOB,
        )
    except OSError as exc:
        raise ValueError(f"Windows could not launch Python (error {exc.winerror}). Check the host folder and permissions.") from exc
    deadline = time.monotonic() + STARTUP_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        code = child.poll()
        if code is not None:
            if code == 2:
                raise ValueError("Check GEMINI_API_KEY and other settings in host/.env.")
            if code == 3:
                raise ValueError("Match the extension port to LOCAL_PORT in host/.env.")
            raise ValueError(f"Python exited with code {code} before listening on port {port}. Check the host dependencies and port.")
        if listening(port):
            return
        time.sleep(0.15)
    if child.poll() is None:
        child.terminate()
    raise ValueError(
        f"Server did not listen on port {port} within {STARTUP_TIMEOUT_SECONDS}s. "
        "Check Windows audio devices with .\\run.ps1 --list-audio-devices."
    )


def handle(message):
    folder = Path(json.loads(CONFIG.read_text(encoding="utf-8")))
    action = message.get("action")
    if action == "browse":
        selection = browse(folder)
        if selection:
            folder = Path(selection).resolve()
            validate(folder)
            temp = CONFIG.with_suffix(".tmp")
            temp.write_text(json.dumps(str(folder)), encoding="utf-8")
            temp.replace(CONFIG)
    elif action == "launch":
        validate(folder)
        launch(folder, message.get("port"))
    elif action != "location":
        raise ValueError("Unknown launcher action.")
    return {"ok": True, "folder": str(folder)}


def main():
    stream = sys.stdin.buffer
    try:
        size, = struct.unpack("<I", stream.read(4))
        if not 0 < size <= 4096:
            raise ValueError("Invalid launcher request size.")
        message = json.loads(stream.read(size))
        result = handle(message)
    except ValueError as exc:
        result = {"ok": False, "error": str(exc)}
    except Exception:
        result = {"ok": False, "error": "Launcher failed. Rerun setup.ps1 or start run.ps1 manually."}
    data = json.dumps(result).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
