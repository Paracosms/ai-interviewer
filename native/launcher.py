"""One Firefox native message per invocation. Only the local picker can change the path."""
import json
from pathlib import Path
import re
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
MAX_MESSAGE_BYTES = 64 * 1024 * 1024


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


def save_practice(folder, message):
    """Write only a new text log inside the locally configured host folder."""
    name = message.get("filename")
    report = message.get("report")
    if not isinstance(name, str) or not re.fullmatch(r"Practice-[A-Za-z0-9_-]{1,120}\.txt", name):
        raise ValueError("Invalid practice log filename.")
    if not isinstance(report, str) or not report:
        raise ValueError("Missing practice log contents.")
    if not (folder / "interviewer/__main__.py").is_file():
        raise ValueError("The configured host folder is missing. Check the launcher installation.")
    directory = folder / "logs" / "no-mic"
    if directory.resolve() != folder.resolve() / "logs" / "no-mic":
        raise ValueError("The practice log folder must be inside the configured host folder.")
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / name
    try:
        output = path.open("x", encoding="utf-8", newline="\n")
    except FileExistsError:
        raise ValueError("A practice log already exists at this path.") from None
    try:
        with output:
            output.write(report)
    except Exception:
        # Discard only the partial file this operation just created.
        path.unlink(missing_ok=True)
        raise
    return {"ok": True, "filename": name}


def handle(message):
    folder = Path(json.loads(CONFIG.read_text(encoding="utf-8")))
    action = message.get("action")
    if action == "save_practice":
        try:
            return save_practice(folder, message)
        except OSError as exc:
            raise ValueError(f"Could not save to host/logs/no-mic ({exc.strerror}).") from exc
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
        if not 0 < size <= MAX_MESSAGE_BYTES:
            raise ValueError("Invalid launcher request size.")
        raw = stream.read(size)
        if len(raw) != size:
            raise ValueError("Incomplete launcher request.")
        message = json.loads(raw)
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
