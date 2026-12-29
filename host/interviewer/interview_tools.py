"""Application-owned Gemini function tools for the live interview."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Callable

from google.genai import types

from .coderpad import RunRecord
from .hint_gate import HintGate
from .problem_analysis import ProblemAnalysisContext
from .state import InterviewState, InterviewStatus


def build_interview_tools() -> list[types.Tool]:
    """Return the application-owned tools allowed in an interview."""

    get_state = types.FunctionDeclaration(
        name="get_current_interview_state",
        description=(
            "Return the latest authoritative problem, language, complete code buffer, "
            "code version, elapsed time, hint status, and background problem-analysis status. "
            "Once analysis is ready, this also returns the private solution dossier "
            "and hint ladder. In a CoderPad sandbox it returns recent Run records with their "
            "console output. Call before code-specific, run-specific or solution-specific "
            "discussion."
        ),
        parameters_json_schema={
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        },
    )
    request_hint = types.FunctionDeclaration(
        name="request_micro_hint",
        description=(
            "Ask the application whether one constrained Socratic question may be used. "
            "The application, not the model, decides eligibility and advances the authoritative "
            "hint escalation level. The application returns the single exact hint object to ask. "
            "You must report observed candidate looping and whether the candidate explicitly asked."
        ),
        parameters_json_schema={
            "type": "object",
            "properties": {
                "reason": {
                    "type": "string",
                    "description": "Why the candidate appears to need a small push.",
                },
                "candidateExplicitlyRequestedHelp": {
                    "type": "boolean",
                    "description": "Whether the candidate explicitly asked for help.",
                },
                "candidateUnproductivelyLooping": {
                    "type": "boolean",
                    "description": "Whether the candidate is repeating unviable ideas or stuck in a reasoning loop.",
                },
            },
            "required": [
                "reason",
                "candidateExplicitlyRequestedHelp",
                "candidateUnproductivelyLooping",
            ],
            "additionalProperties": False,
        },
    )
    return [types.Tool(function_declarations=[get_state, request_hint])]


@dataclass(slots=True)
class InterviewToolService:
    """Execute tool calls against the local authoritative state."""

    state: InterviewState
    hint_gate: HintGate
    clock: Callable[[], float] = time.monotonic
    problem_analysis: ProblemAnalysisContext | None = None

    async def call(self, name: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
        arguments = args or {}
        if name == "get_current_interview_state":
            return self.get_current_interview_state()
        if name == "request_micro_hint":
            return self.request_micro_hint(arguments)
        return {"error": f"Unknown interview tool: {name}"}

    def get_current_interview_state(self) -> dict[str, Any]:
        now = self.clock()
        result = {
            "problemTitle": self.state.problem_title,
            "language": self.state.language,
            "code": self.state.code,
            "codeVersion": self.state.code_version,
            "elapsedSeconds": int(self.state.elapsed_seconds(now=now)),
            "hintsEligible": self.state.hints_eligible(self.hint_gate, now=now),
            "secondsSinceCodeChange": int(self.state.seconds_since_code_change(now=now)),
            "interactionMode": self.state.interaction_mode.value,
            "interviewPhase": self.state.current_interview_phase(now=now),
            "codeSyncStatus": self.state.code_sync_status,
        }
        if self.problem_analysis is not None:
            result["problemAnalysis"] = self.problem_analysis.tool_payload()
        if self.state.strict_assistance:
            self._add_sandbox_view(result)
        return result

    def _add_sandbox_view(self, result: dict[str, Any]) -> None:
        """Report runs, and keep anything hint-shaped behind request_micro_hint."""

        del result["secondsSinceCodeChange"]  # A pause is not a reason to help.
        result["site"] = "coderpad"
        result["hintPolicy"] = "explicit_request_only"
        result["syncNote"] = self.state.sync_note
        latest = self.state.run_log.latest
        result["runs"] = [
            self._run_view(run, include_code=run is latest)
            for run in self.state.run_log.records[-3:]
        ]
        dossier = result.get("problemAnalysis", {}).get("problemDossier")
        if dossier:
            dossier.pop("hint_ladder", None)
            solution = dossier.pop("intended_solution", {})
            dossier["target_complexity"] = {
                key: solution.get(key) for key in ("time_complexity", "space_complexity")
            }

    def _run_view(self, run: RunRecord, *, include_code: bool) -> dict[str, Any]:
        view: dict[str, Any] = {"run": run.number, "editorRevision": run.revision, "status": run.status}
        if run.code is not None:
            view["ranCurrentEditorCode"] = run.code == self.state.code
            if include_code and run.code != self.state.code:
                view["executedCode"] = run.code
        if run.status != "running":
            output = run.output
            if len(output) > 4_000:
                output = f"{output[:1_500]}\n[... output truncated ...]\n{output[-2_500:]}"
            view["consoleOutput"] = output
        if run.note:
            view["note"] = run.note
        return view

    def request_micro_hint(self, args: dict[str, Any]) -> dict[str, Any]:
        if self.problem_analysis is not None and self.problem_analysis.status != "ready":
            if self.problem_analysis.status == "error":
                reason = (
                    "Interviewer hints are unavailable because background problem analysis failed."
                )
            else:
                reason = (
                    "Interviewer hints are still being prepared."
                )
            return {
                "allowed": False,
                "reason": reason,
                "problemAnalysis": self.problem_analysis.tool_payload(),
            }

        now = self.clock()
        explicit = args.get("candidateExplicitlyRequestedHelp") is True
        looping = args.get("candidateUnproductivelyLooping") is True
        strict = self.state.strict_assistance
        if strict:
            # The model's own report is not enough. The host must have heard the request.
            explicit = explicit and self.state.help_request_pending(now=now)
        decision = self.hint_gate.evaluate(
            session_running=self.state.status == InterviewStatus.RUNNING,
            elapsed_seconds=self.state.elapsed_seconds(now=now),
            last_hint_at=self.state.last_hint_at,
            seconds_since_code_change=self.state.seconds_since_code_change(now=now),
            candidate_explicitly_requested_help=explicit,
            candidate_unproductively_looping=looping,
            current_phase=self.state.current_interview_phase(now=now),
            last_hint_level=self.state.last_hint_level,
            explicit_only=strict,
            now=now,
        )
        if decision.allowed:
            self.state.last_hint_at = now
            self.state.last_hint_level += 1
            self.state.clear_help_request()  # One request permits one hint.
        result = decision.as_dict()
        analysis = self.problem_analysis.analysis if self.problem_analysis is not None else None
        if decision.allowed and analysis is not None:
            if not strict:
                result["problemAnalysis"] = self.problem_analysis.tool_payload()
            ladder = analysis.dossier.hint_ladder
            index = min(max(0, self.state.last_hint_level - 1), len(ladder) - 1)
            hint_obj = ladder[index]
            result["hint"] = {
                "level": self.state.last_hint_level,
                "levelName": decision.hint_level,
                "target": hint_obj.diagnostic_target,
                "question": hint_obj.socratic_question,
                "whenToUse": hint_obj.when_to_use,
            }
            result["precomputedHintCandidates"] = [hint_obj.socratic_question]
            result["selectionInstruction"] = (
                "Ask only the question provided in 'hint'. Use minimal conversational rewording "
                "to fit the candidate's exact words. Do not skip levels or provide explanations."
            )
        return result
