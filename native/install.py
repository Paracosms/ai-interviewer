"""Register the detected checkout with Firefox for this Windows account."""
import json
import os
from pathlib import Path
import shutil
import sys
import winreg

NAME = "local.ai_interviewer"
ROOT = Path(__file__).resolve().parents[1]


def prepare(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ROOT / "native/launcher.py", directory / "launcher.py")
    (directory / "host.json").write_text(json.dumps(str(ROOT / "host")), encoding="utf-8")
    # Use the base interpreter so Browse still works if the checkout moves.
    python = str(Path(sys.base_prefix) / "python.exe").replace("%", "%%")
    wrapper = directory / "launcher.bat"
    wrapper.write_text(
        '@echo off\nsetlocal DisableDelayedExpansion\nchcp 65001 >nul\n'
        f'"{python}" -I "%~dp0launcher.py"\n', encoding="utf-8"
    )
    extension = json.loads((ROOT / "extension/manifest.json").read_text(encoding="utf-8"))
    manifest = directory / f"{NAME}.json"
    manifest.write_text(json.dumps({
        "name": NAME,
        "description": "Local AI Interviewer launcher",
        "path": str(wrapper),
        "type": "stdio",
        "allowed_extensions": [extension["browser_specific_settings"]["gecko"]["id"]],
    }), encoding="utf-8")
    return manifest


if __name__ == "__main__":
    manifest = prepare(Path(os.environ["LOCALAPPDATA"]) / "AIInterviewer")
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"Software\Mozilla\NativeMessagingHosts\{NAME}") as key:
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(manifest))
    print(f"Registered Firefox launcher for {ROOT / 'host'}")
