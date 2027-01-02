"""Conservative local rules for deciding when interviewer audio may play."""

from __future__ import annotations

import re

RESPONSE_HOLD_SECONDS = 1.5

_QUESTION_START = re.compile(
    r"^(?:who|what|when|where|why|how|can|could|would|should|do|does|did|is|are|am|will|may|have|has)\b",
    re.IGNORECASE,
)
_HANDOFF_PHRASES = (
    "i'm done",
    "i am done",
    "i'm finished",
    "i am finished",
    "i think i am finished",
    "i think i'm finished",
    "i think that covers it",
    "that covers it",
    "ready to test",
    "that's my answer",
    "that is my answer",
    "go ahead",
    "your turn",
    "ready for feedback",
    "ready for your feedback",
    "what do you think",
    "can you respond",
    "you can respond",
)

_FOCUS_DIRECT_PREFIXES = (
    "interviewer",
    "can you",
    "could you",
    "would you",
    "will you",
    "do you",
    "what do you",
    "how would you",
    "can i assume",
    "can i ask",
    "could i assume",
    "should i assume",
    "may i assume",
    "am i allowed",
    "is it okay to assume",
    "is it valid to assume",
    "does the problem",
    "what does the problem",
)


# "Pointer" is left out: in an interview it usually means a variable.
_HINT_WORD = r"(?:hint|nudge|clue)s?"
_SOME_HINT = rf"(?:(?:a|an|another|one|some|any)\s+)?(?:(?:small|quick|little|tiny|slight)\s+)?{_HINT_WORD}\b"
_HELP_REQUEST = re.compile(
    rf"\b(?:can|could|may)\s+i\s+(?:please\s+)?(?:get|have|ask for)\s+(?:{_SOME_HINT}|(?:some\s+)?help\b)"
    rf"|\b(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:give|offer|share)\s+(?:me\s+)?{_SOME_HINT}"
    rf"|\b(?:give|offer)\s+me\s+{_SOME_HINT}"
    rf"|\b(?:do you have|have you got)\s+{_SOME_HINT}"
    rf"|\bi(?:'d| would)?\s+(?:need|want|like|love|take|could use)\s+(?:{_SOME_HINT}|(?:some\s+|a little\s+|a bit of\s+)?help\b)"
    rf"|\b{_HINT_WORD},?\s+please\b|\bany\s+{_HINT_WORD}$|^(?:(?:a|another|one more)\s+)?{_HINT_WORD}$"
    r"|\b(?:can|could|would|will)\s+you\s+(?:please\s+)?help\b"
    r"(?!\s+me\s+(?:understand|clarify|with the (?:problem|question|statement|wording)))"
    r"|(?:^|,)\s*(?:(?:um|uh|okay|ok|so|please)[, ]+)*help me(?: out)?\b"
    r"(?!\s+(?:understand|clarify))"
    r"|\bpoint me in the right direction\b"
)
_HELP_DECLINED = re.compile(
    rf"\b(?:no|not|don't|do not|without|never)\b(?:\s+\w+){{0,3}}?\s+(?:{_HINT_WORD}|help)\b"
)

# Stage commands for sessions with interview instructions. The words must open a
# sentence and then end it or meet a comma, so narration that mentions them stays silent.
_STAGE_HANDOFF = re.compile(
    r"(?:(?:okay|ok|alright|all right|so|yeah|um|uh)[, ]+)*"
    r"(?P<command>base,?(?: is)? saved|(?:let's|let us) (?:uh )?base save(?: here)?|"
    r"(?:(?:let's|let us|can we) (?:move (?:on )?to |go to |start )(?:the )?)?de-?brief|"
    r"(?:(?:i'm |i am )?ready for (?:your )?(?:final )?feedback)|"
    r"(?:(?:let's|let us|can we) (?:move (?:on )?to |go to |start )(?:the )?)?discussion)"
    r"(?:[, ]+(?:now|please))?(?= ?(?:,|$))"
)


def requested_stage(text: str) -> str | None:
    """Only an affirmative handoff can advance a private mock."""
    normalized = " ".join(text.lower().replace("’", "'").split())
    for part in reversed(re.split(r"[.!?;:]", normalized)):
        match = _STAGE_HANDOFF.match(part.strip())
        if match:
            command = match["command"].replace("-", "")
            if command.endswith(("debrief", "feedback")):
                return "debrief"
            if command.endswith("discussion"):
                return "discussion"
            return "followups"
    return None


def requests_stage_handoff(text: str) -> bool:
    return requested_stage(text) is not None


def requests_help(text: str) -> bool:
    """Return true only when the candidate explicitly asks for a hint or help."""

    normalized = " ".join(str(text or "").lower().replace("\u2019", "'").split())
    return any(
        _HELP_REQUEST.search(clause.strip()) and not _HELP_DECLINED.search(clause)
        for clause in re.split(r"[.?!;]|\bbut\b", normalized)
    )


def permits_quick_response(text: str) -> bool:
    """Return true only for an explicit question or candidate handoff."""

    normalized = " ".join(str(text or "").strip().lower().split())
    if not normalized:
        return False
    if any(phrase in normalized for phrase in _HANDOFF_PHRASES):
        return True
    words = normalized.rstrip("?.!").split()
    if len(words) < 2:
        return False
    return normalized.endswith("?") or _QUESTION_START.match(normalized) is not None


def permits_focus_response(text: str) -> bool:
    """Require an explicit question, prefix, or handoff while focusing."""

    normalized = " ".join(str(text or "").strip().lower().split())
    if not normalized:
        return False
    if any(phrase in normalized for phrase in _HANDOFF_PHRASES):
        return True
    if any(normalized.startswith(prefix) for prefix in _FOCUS_DIRECT_PREFIXES):
        return True
    if normalized.endswith("?"):
        words = normalized.rstrip("?.!").split()
        if len(words) >= 2:
            return True
    return False
