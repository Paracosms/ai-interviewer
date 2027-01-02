"""Authoritative, in-memory interview state shared by the host components."""

from __future__ import annotations

import asyncio
import io
import re
import secrets
import time
import tokenize
from dataclasses import dataclass, field
from enum import Enum

from .coderpad import RunLog
from .hint_gate import HINT_WARMUP_SECONDS, HintGate, InterviewPhase

_PROBLEM_URL_RE = re.compile(
    r"https://(leetcode\.com|neetcode\.io)/problems/([^/\s?#]+)(?=[/?#]|$)",
)
# Only the personal sandbox. Interview pads live at other paths and never match.
_CODERPAD_SANDBOX_RE = re.compile(r"https://(app\.coderpad\.io)/(sandbox)(?=/?(?:[?#]|$))")
_SITES = {"leetcode.com": "leetcode", "neetcode.io": "neetcode", "app.coderpad.io": "coderpad"}

# How long a spoken request for help stays usable by the hint tool.
HELP_REQUEST_SECONDS = 30.0
AUTO_FOCUS_SECONDS = 5.0


def _python_lines(source: str) -> list[str]:
    """Compare logical statements, ignoring comments even after executable code."""
    lines = []
    parts = []
    try:
        for token in tokenize.generate_tokens(io.StringIO(source).readline):
            if token.type in (tokenize.NEWLINE, tokenize.ENDMARKER):
                if parts:
                    lines.append(" ".join(parts))
                    parts.clear()
            elif token.type not in (tokenize.COMMENT, tokenize.NL, tokenize.INDENT, tokenize.DEDENT):
                parts.append(token.string)
    except (tokenize.TokenError, IndentationError, SyntaxError):
        # Incomplete statements are normal between keystrokes.
        pass
    if parts:
        lines.append(" ".join(parts))
    return lines


_EXAMPLE = re.compile(
    r"^(?:assert\b|(?:examples?|samples?|inputs?|outputs?|expected|test_?cases?)\w* ="
    r"|(?:print|test_\w+) \(|(?:\[|\(|\{|['\"])|(?:\w+ )?\w+ \(.*\) (?:==|->))", re.I,
)


def implementation_edit(before: str, after: str, language: str) -> bool:
    if not language.lower().startswith("python"):
        return before.strip() != after.strip()
    old, new = _python_lines(before), _python_lines(after)
    # Unchanged code surrounding notes isn't evidence of implementation.
    while old and new and old[-1] == new[-1]:
        old.pop()
        new.pop()
    start = 0
    while start < min(len(old), len(new)) and old[start] == new[start]:
        start += 1
    return any(not _EXAMPLE.match(line) for line in new[start:])


@dataclass(slots=True)
class MockProgress:
    """Live-only evidence, kept separate from the base problem and hint phase."""

    stage: str = "base"
    base_saved: bool = False
    assignments: list[str] = field(default_factory=list)
    completed: int = 0
    discussion_questions: list[str] = field(default_factory=list)

    def advance(self, stage: str) -> None:
        stages = ("base", "followups", "discussion", "debrief")
        if stage == "followups":
            self.base_saved = True
        if stages.index(stage) > stages.index(self.stage):
            self.stage = stage

    def repeats_task(self, text: str) -> bool:
        """Catch a base reset or a near-verbatim reassignment at a handoff."""
        if self.stage != "followups":
            return False
        if self.base_saved and re.search(
            r"\b(?:let me know|tell me|confirm|please save|say)\b[^.?!]*\bbase\b[^.?!]*\bsaved?\b",
            text, re.I,
        ):
            return True
        words = set(re.findall(r"\w{4,}", text.casefold()))
        for previous in self.assignments[:self.completed]:
            if text.casefold() == previous.casefold():
                return True
            original = set(re.findall(r"\w{4,}", previous.casefold()))
            # Sørensen–Dice overlap tolerates a shorter restatement of the
            # same task while keeping short, generic prompts out of the match.
            common = len(words & original)
            if common >= 6 and 2 * common >= 0.75 * (len(words) + len(original)):
                return True
        return False

    def delivered(self, text: str, *, handoff: bool) -> None:
        """Remember spoken requirements only once the candidate received them."""
        if self.stage == "discussion" and "?" in text:
            self.discussion_questions.append(text[-500:])
            del self.discussion_questions[:-8]
        if self.stage != "followups" or self.completed < len(self.assignments):
            return
        if not handoff or not text or re.fullmatch(r"(?:got it|ok(?:ay)?|understood)[.! ]*", text, re.I):
            return
        if text[:1200] not in self.assignments:
            self.assignments.append(text[:1200])

    def snapshot(self) -> dict[str, object]:
        return {
            "stage": self.stage, "baseSaved": self.base_saved,
            "followUpRequirements": list(self.assignments),
            "candidateReportedComplete": self.completed,
            "discussionQuestions": self.discussion_questions[-8:],
        }


def problem_identity(url: str) -> tuple[str, str] | None:
    """Identify a problem across its tabs and list parameters."""
    match = _PROBLEM_URL_RE.match(url) or _CODERPAD_SANDBOX_RE.match(url)
    return (match.group(1), match.group(2).lower()) if match else None


class InterviewStatus(str, Enum):
    STOPPED = "stopped"
    STARTING = "starting"
    RUNNING = "running"
    RECONNECTING = "reconnecting"
    STOPPING = "stopping"
    ERROR = "error"


class InteractionMode(str, Enum):
    CONVERSATION = "conversation"
    FOCUS = "focus"


class StateError(ValueError):
    """Raised when an operation would make interview state inconsistent."""


class ProblemChangedError(StateError):
    """Raised when a browser update belongs to another practice problem."""


class CodeUpdateResult(str, Enum):
    APPLIED = "applied"
    RESYNCHRONIZED = "resynchronized"
    LANGUAGE_UPDATED = "language_updated"
    IGNORED_DUPLICATE = "ignored_duplicate"
    IGNORED_OLDER = "ignored_older"


@dataclass(slots=True)
class InterviewState:
    """The single mutable interview state owned by the local host."""

    status: InterviewStatus = InterviewStatus.STOPPED
    started_at_monotonic: float | None = None
    problem_url: str | None = None
    problem_title: str | None = None
    language: str | None = None
    code: str | None = None
    code_version: int = 0
    code_source_id: str | None = None
    last_code_change_at: float | None = None
    last_hint_at: float | None = None
    gemini_connected: bool = False
    last_error: str | None = None
    problem_analysis_status: str = "unavailable"
    problem_analysis_error: str | None = None
    interaction_mode: InteractionMode = InteractionMode.CONVERSATION
    interview_phase: InterviewPhase = "warmup"
    last_hint_level: int = 0
    typing_active_until: float = 0.0
    typing_started: float | None = None
    ignore_typing_burst: bool = False
    code_sync_status: str = "connected"
    voice_status: str = "listening"
    latest_decision: dict[str, object] | None = None
    decision_revision: int = 0
    decision_changed: asyncio.Event = field(default_factory=asyncio.Event, repr=False, compare=False)
    session_id: str | None = None
    sync_note: str | None = None
    help_requested_at: float | None = None
    run_log: RunLog = field(default_factory=RunLog)
    # The private brief for one CoderPad mock. Never logged or published.
    interview_instructions: str = field(default="", repr=False)
    progress: MockProgress = field(default_factory=MockProgress, repr=False)
    automatic_focus: bool = False
    auto_focus_enabled: bool = True
    editing_code: bool | None = None  # Unknown until the first changed snapshot.
    clarifying: bool = False
    review_status: str | None = None

    @property
    def site(self) -> str | None:
        identity = problem_identity(self.problem_url) if self.problem_url else None
        return _SITES[identity[0]] if identity else None

    @property
    def strict_assistance(self) -> bool:
        """CoderPad uses stricter assistance rules and has no judge."""
        return self.site == "coderpad"

    def record_help_request(self, now: float | None = None) -> None:
        self.help_requested_at = time.monotonic() if now is None else float(now)

    def clear_help_request(self) -> None:
        self.help_requested_at = None

    def help_request_pending(self, now: float | None = None) -> bool:
        if self.help_requested_at is None:
            return False
        timestamp = time.monotonic() if now is None else float(now)
        return timestamp - self.help_requested_at <= HELP_REQUEST_SECONDS

    def set_sync(self, *, paused: bool, reason: str = "", left: bool = False) -> None:
        self.code_sync_status = "disconnected" if paused else "connected"
        self.sync_note = (reason or None) if paused else None
        if paused and left:
            self.run_log.abandon("The sandbox tab left before this run reported a result.")

    def set_voice_status(self, status: str) -> None:
        if status != self.voice_status:
            self.voice_status = status
            self.publish_decision(self.latest_decision)

    def set_review_status(self, status: str | None) -> None:
        if self.review_status != status:
            self.review_status = status
            self.publish_decision(self.latest_decision)

    def set_auto_focus(self, enabled: bool) -> None:
        self.auto_focus_enabled = enabled
        if not enabled and self.automatic_focus:
            self.set_interaction_mode("conversation")
        self.typing_started = None

    def publish_decision(self, decision: dict[str, object] | None) -> None:
        """Wake current viewers, including when clearing a finished session."""
        self.latest_decision = decision
        self.decision_revision += 1
        self.decision_changed.set()
        self.decision_changed.clear()

    @property
    def is_active(self) -> bool:
        return self.status in {
            InterviewStatus.STARTING,
            InterviewStatus.RUNNING,
            InterviewStatus.RECONNECTING,
            InterviewStatus.STOPPING,
        }

    def mark_typing_activity(self, now: float | None = None) -> bool:
        timestamp = time.monotonic() if now is None else float(now)
        if self.typing_started is None or not self.candidate_is_typing(timestamp):
            self.typing_started = timestamp
            self.ignore_typing_burst = False
        self.typing_active_until = timestamp + 1.5
        return not self.ignore_typing_burst and timestamp - self.typing_started >= AUTO_FOCUS_SECONDS

    def candidate_is_typing(self, now: float | None = None) -> bool:
        timestamp = time.monotonic() if now is None else float(now)
        return timestamp < self.typing_active_until

    def mark_code_sync_disconnected(self) -> None:
        self.code_sync_status = "disconnected"

    def current_interview_phase(self, now: float | None = None) -> InterviewPhase:
        if self.interview_phase == "warmup" and self.elapsed_seconds(now=now) >= HINT_WARMUP_SECONDS:
            return "approach"
        return self.interview_phase

    def begin(
        self,
        *,
        page_url: str,
        problem_title: str,
        language: str,
        code: str,
        code_version: int,
        code_source_id: str | None = None,
        interview_instructions: str = "",
        auto_focus_enabled: bool = True,
        now: float | None = None,
    ) -> None:
        if self.is_active:
            raise StateError("An interview is already active.")
        if code_version < 0:
            raise StateError("code_version must be nonnegative.")

        timestamp = time.monotonic() if now is None else float(now)
        self.status = InterviewStatus.STARTING
        self.voice_status = "thinking"
        self.publish_decision(None)
        self.started_at_monotonic = timestamp
        self.problem_url = page_url
        self.problem_title = problem_title
        self.language = language
        self.code = code
        self.code_version = code_version
        self.code_source_id = code_source_id
        self.last_code_change_at = timestamp
        self.last_hint_at = None
        self.gemini_connected = False
        self.last_error = None
        self.problem_analysis_status = "pending"
        self.problem_analysis_error = None
        self.interaction_mode = InteractionMode.CONVERSATION
        self.interview_phase = "warmup"
        self.last_hint_level = 0
        self.typing_active_until = 0.0
        self.typing_started = None
        self.ignore_typing_burst = False
        self.code_sync_status = "connected"
        self.session_id = secrets.token_hex(16)
        self.sync_note = None
        self.help_requested_at = None
        self.run_log = RunLog()
        self.interview_instructions = interview_instructions
        self.progress = MockProgress()
        self.automatic_focus = False
        self.auto_focus_enabled = auto_focus_enabled
        self.clarifying = False
        self.editing_code = None
        self.review_status = None

    def mark_running(self, *, gemini_connected: bool = True) -> None:
        if self.status not in {InterviewStatus.STARTING, InterviewStatus.RECONNECTING}:
            raise StateError(
                f"Cannot mark an interview in {self.status.value} state as running."
            )
        self.status = InterviewStatus.RUNNING
        self.gemini_connected = gemini_connected
        self.last_error = None

    def mark_reconnecting(self) -> None:
        if self.status is not InterviewStatus.RUNNING:
            raise StateError(
                f"Cannot reconnect an interview in {self.status.value} state."
            )
        self.status = InterviewStatus.RECONNECTING
        self.set_voice_status("thinking")
        self.gemini_connected = False

    def mark_stopping(self) -> None:
        if self.is_active:
            self.status = InterviewStatus.STOPPING
            self.publish_decision(None)
            self.gemini_connected = False

    def mark_error(self, message: str) -> None:
        self.status = InterviewStatus.ERROR
        self.publish_decision(None)
        self.gemini_connected = False
        self.last_error = message
        self.interview_instructions = ""
        self.progress = MockProgress()

    def mark_problem_analysis_ready(self) -> None:
        self.problem_analysis_status = "ready"
        self.problem_analysis_error = None

    def mark_problem_analysis_error(self, message: str) -> None:
        self.problem_analysis_status = "error"
        self.problem_analysis_error = message

    def update_code(
        self,
        *,
        page_url: str,
        language: str,
        code: str,
        code_version: int,
        code_source_id: str | None = None,
        now: float | None = None,
    ) -> CodeUpdateResult:
        if self.problem_url is None:
            raise StateError("No interview problem has been started.")
        if not self.is_active:
            raise StateError("No interview is currently running.")
        incoming_problem = problem_identity(page_url)
        current_problem = problem_identity(self.problem_url)
        is_same_problem = (
            incoming_problem == current_problem
            if (incoming_problem and current_problem)
            else (page_url == self.problem_url)
        )
        if not is_same_problem:
            self.code_sync_status = "disconnected"
            raise ProblemChangedError("The active problem changed. Stop and restart the interview.")
        self.code_sync_status = "connected"
        self.sync_note = None
        self.problem_url = page_url
        if code_version < 0:
            raise StateError("code_version must be nonnegative.")
        source_changed = bool(
            code_source_id
            and self.code_source_id
            and code_source_id != self.code_source_id
        )
        if code_version < self.code_version and not source_changed:
            return CodeUpdateResult.IGNORED_OLDER

        timestamp = time.monotonic() if now is None else float(now)
        if code_version == self.code_version and not source_changed:
            if language != self.language:
                self.language = language
                return CodeUpdateResult.LANGUAGE_UPDATED
            return CodeUpdateResult.IGNORED_DUPLICATE

        code_changed = code != self.code
        if code_changed:
            coding = implementation_edit(self.code or "", code, language)
            if self.editing_code != coding:
                self.typing_started = None
            self.editing_code = coding
            if not coding and self.automatic_focus:
                self.set_interaction_mode("conversation")
        self.language = language
        self.code = code
        self.code_version = code_version
        if code_source_id:
            self.code_source_id = code_source_id
        if code_changed:
            self.last_code_change_at = timestamp
            # Sandbox tests are written in the editor, so edits don't leave testing.
            if ((self.editing_code or (self.interview_phase == "testing" and not self.strict_assistance))
                    and not self.clarifying
                    and not (self.strict_assistance and self.interview_phase == "testing")):
                self.interview_phase = "implementation"
            self.code_sync_status = "connected"
        return CodeUpdateResult.RESYNCHRONIZED if source_changed else CodeUpdateResult.APPLIED

    def set_interaction_mode(self, mode: str | InteractionMode, *, automatic: bool = False) -> InteractionMode:
        if not self.is_active:
            raise StateError("No interview is currently running.")
        try:
            resolved = mode if isinstance(mode, InteractionMode) else InteractionMode(mode)
        except ValueError as exc:
            raise StateError("Interaction mode must be conversation or focus.") from exc
        self.interaction_mode = resolved
        was_automatic = self.automatic_focus
        self.automatic_focus = automatic and resolved is InteractionMode.FOCUS
        if was_automatic != self.automatic_focus and self.voice_status == "focused":
            self.publish_decision(self.latest_decision)
        return resolved

    def stop(self, *, error: str | None = None) -> None:
        """Clear live interview context after the session has been stopped."""

        self.status = InterviewStatus.STOPPED
        self.publish_decision(None)
        self.started_at_monotonic = None
        self.problem_url = None
        self.problem_title = None
        self.language = None
        self.code = None
        self.code_version = 0
        self.code_source_id = None
        self.last_code_change_at = None
        self.last_hint_at = None
        self.gemini_connected = False
        self.last_error = error
        self.problem_analysis_status = "unavailable"
        self.problem_analysis_error = None
        self.interaction_mode = InteractionMode.CONVERSATION
        self.interview_phase = "warmup"
        self.last_hint_level = 0
        self.typing_active_until = 0.0
        self.typing_started = None
        self.ignore_typing_burst = False
        self.code_sync_status = "connected"
        self.session_id = None
        self.sync_note = None
        self.help_requested_at = None
        self.run_log = RunLog()
        self.interview_instructions = ""
        self.progress = MockProgress()
        self.automatic_focus = False
        self.auto_focus_enabled = True
        self.clarifying = False
        self.editing_code = None
        self.review_status = None

    def elapsed_seconds(self, *, now: float | None = None) -> float:
        if self.started_at_monotonic is None:
            return 0.0
        timestamp = time.monotonic() if now is None else float(now)
        return max(0.0, timestamp - self.started_at_monotonic)

    def seconds_since_code_change(self, *, now: float | None = None) -> float:
        if self.last_code_change_at is None:
            return 0.0
        timestamp = time.monotonic() if now is None else float(now)
        return max(0.0, timestamp - self.last_code_change_at)

    def hints_eligible(self, gate: HintGate, *, now: float | None = None) -> bool:
        timestamp = time.monotonic() if now is None else float(now)
        decision = gate.evaluate(
            session_running=self.status == InterviewStatus.RUNNING,
            elapsed_seconds=self.elapsed_seconds(now=timestamp),
            last_hint_at=self.last_hint_at,
            seconds_since_code_change=self.seconds_since_code_change(now=timestamp),
            candidate_explicitly_requested_help=True,
            current_phase=self.current_interview_phase(now=timestamp),
            last_hint_level=self.last_hint_level,
            now=timestamp,
        )
        return decision.allowed

    def public_snapshot(
        self,
        *,
        model: str,
        hint_gate: HintGate,
        now: float | None = None,
    ) -> dict[str, object]:
        timestamp = time.monotonic() if now is None else float(now)
        run = self.run_log.latest
        return {
            "ok": True,
            "protocolVersion": 1,
            "site": self.site,
            "sessionId": self.session_id,
            "syncNote": self.sync_note,
            "lastRun": None if run is None else {"number": run.number, "status": run.status},
            "running": self.is_active,
            "status": self.status.value,
            "elapsedSeconds": int(self.elapsed_seconds(now=timestamp)),
            "hintsEligible": self.hints_eligible(hint_gate, now=timestamp),
            "geminiConnected": self.gemini_connected,
            "problemTitle": self.problem_title,
            "language": self.language,
            "codeVersion": self.code_version if self.problem_url else None,
            "secondsSinceCodeChange": int(self.seconds_since_code_change(now=timestamp)),
            "model": model,
            "lastError": self.last_error,
            "problemAnalysisStatus": self.problem_analysis_status,
            "problemAnalysisError": self.problem_analysis_error,
            "interactionMode": self.interaction_mode.value,
            "autoFocusEnabled": self.auto_focus_enabled,
            "reviewStatus": self.review_status,
            "clarifying": self.clarifying,
            "interviewPhase": self.current_interview_phase(now=timestamp),
            "codeSyncStatus": self.code_sync_status,
        }
