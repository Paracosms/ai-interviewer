"""Run records and console cleanup for CoderPad sandbox sessions."""

from __future__ import annotations

import re
from dataclasses import dataclass

RUN_HISTORY = 5

# Terminal title (OSC), cursor and color (CSI) and two or three byte escapes that
# CoderPad's console wraps around program output.
_ESCAPES = re.compile(
    r"\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)?|\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])?"
)
_CONTROL = re.compile(r"[\x00-\x07\x0b\x0c\x0e-\x1f\x7f]")


def clean_console(raw: str) -> str:
    """Turn raw terminal output into the text the candidate sees."""

    lines = []
    for line in _ESCAPES.sub("", raw).replace("\r\n", "\n").split("\n"):
        shown = ""
        for part in line.split("\r"):  # A carriage return overwrites the line.
            shown = part + shown[len(part):]
        while "\x08" in shown:
            shown = re.sub(r"[^\x08]?\x08", "", shown, count=1)
        lines.append(_CONTROL.sub("", shown).rstrip())
    # Truncation can split an emoji, leaving half a character that cannot be sent.
    return "\n".join(lines).strip("\n").encode("utf-8", "replace").decode("utf-8")


@dataclass(slots=True)
class RunRecord:
    """One press of Run: the exact code and what the console reported for it."""

    run_id: str
    number: int
    revision: int | None
    code: str | None
    status: str = "running"  # running, finished, stopped, halted or uncertain
    output: str = ""
    note: str = ""


class RunLog:
    """Keep recent runs and ignore repeated events."""

    def __init__(self) -> None:
        self.records: list[RunRecord] = []
        self.count = 0
        self._seen: set[str] = set()

    @property
    def latest(self) -> RunRecord | None:
        return self.records[-1] if self.records else None

    def start(self, run_id: str, *, code: str, revision: int) -> RunRecord | None:
        if run_id in self._seen:
            return None
        self.abandon("Another run started before this one reported a result.")
        return self._add(run_id, revision, code)

    def finish(self, run_id: str, *, status: str, output: str, note: str = "") -> RunRecord | None:
        record = next((item for item in self.records if item.run_id == run_id), None)
        if record is None:
            if run_id in self._seen:
                return None
            # A result whose Run was never seen cannot be tied to a code version.
            record = self._add(run_id, None, None)
            status = "uncertain"
        elif record.status == "finished" or (record.status != "running" and status != "finished"):
            return None  # Only CoderPad's complete reply replaces an earlier outcome.
        record.status = status
        record.output = clean_console(output)
        record.note = note
        return record

    def abandon(self, note: str) -> None:
        """Mark runs that can no longer report a result."""

        for record in self.records:
            if record.status == "running":
                record.status, record.note = "uncertain", note

    def _add(self, run_id: str, revision: int | None, code: str | None) -> RunRecord:
        self._seen.add(run_id)
        self.count += 1
        record = RunRecord(run_id, self.count, revision, code)
        self.records = [*self.records, record][-RUN_HISTORY:]
        return record
