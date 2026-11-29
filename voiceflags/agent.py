"""
agent.py — VoiceFlags LiveKit Voice Agent with Flagsmith Management Tools
=========================================================================
LiveKit Agents 1.8.0 voice pipeline:
    Browser Mic -> LiveKit -> Deepgram Nova-3 STT (en) -> Groq LLM (with tools)
    -> Rime Coda TTS (HTTP) -> LiveKit -> Browser Speaker

Reliability & Safety Architecture:
- Dynamic environment resolution using actual Flagsmith environment names with
  longest-match priority (e.g. "DataFlow Development" beats "Development") and
  CamelCase/spoken-space normalization ("Data Flow" <-> "DataFlow").
- Dynamic spoken feature name resolution against actual Flagsmith features
  (e.g. "dark mode" -> "dark_mode", "the accent colour" -> "accent_color").
- Structured multi-turn clarification for missing project, feature, environment,
  and remote configuration value while preserving original explicit write intent.
- Explicit verbal confirmation, 60-second expiry, duplicate-execution guard,
  and read-back verification before reporting any mutation as successful.
- Configurable half-duplex / echo suppression and duplicate-sentence filtering.
"""

from __future__ import annotations

import asyncio
import difflib
import json
import logging
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterable, Callable, Optional

from dotenv import load_dotenv
from livekit import agents, rtc
from livekit.agents import (
    Agent,
    AgentSession,
    RunContext,
    TurnHandlingOptions,
    UserInputTranscribedEvent,
    function_tool,
    llm,
)
from livekit.agents.voice import room_io
from livekit.plugins import deepgram, openai, rime, silero

from flagsmith_client import FlagsmithAPIError, FlagsmithClient

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s",
)
logger = logging.getLogger("voiceflags-agent")


# ------------------------------------------------------------------------------
# Configuration Constants
# ------------------------------------------------------------------------------

PENDING_ACTION_TIMEOUT_SECONDS = 60.0
PROJECT_CACHE_TTL_SECONDS = 30.0
MAX_HISTORY_USER_TURNS = 4
MAX_INLINE_RATE_LIMIT_RETRY_SECONDS = 4.0
ECHO_HISTORY_WINDOW_SECONDS = 8.0


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    cleaned = raw.strip().lower()
    if cleaned in ("1", "true", "yes", "on"):
        return True
    if cleaned in ("0", "false", "no", "off"):
        return False
    return default


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        return max(0.0, float(raw.strip()))
    except ValueError:
        return default


DEFAULT_HALF_DUPLEX = _env_bool("VOICEFLAGS_HALF_DUPLEX", True)
DEFAULT_ECHO_COOLDOWN_SECONDS = _env_float("VOICEFLAGS_ECHO_COOLDOWN_SECONDS", 0.35)


# ------------------------------------------------------------------------------
# Concise System Prompt (Explicit Registered Tool Names & Clear Capabilities)
# ------------------------------------------------------------------------------

SYSTEM_PROMPT = (
    "You are VoiceFlags, a concise English-only voice assistant whose primary job is "
    "managing feature flags on a self-hosted Flagsmith instance.\n"
    "You CAN inspect, list, compare, create, enable, disable, and update feature flags "
    "using your registered tools. Never say you cannot create, enable, disable, or modify flags.\n"
    "Registered tools (use ONLY these exact names; pass null for unspecified optional fields):\n"
    "- Read: list_organisations, list_projects, list_environments, list_feature_flags, "
    "inspect_feature_flag, compare_environments\n"
    "- Write staging: request_create_feature_flag, request_enable_feature_flag, "
    "request_disable_feature_flag, request_update_feature_flag_value\n"
    "Rules:\n"
    "- Always use tools for Flagsmith data; never fabricate flags, values, or environments.\n"
    "- Read-only requests stay strictly read-only; never call request_* after a read-only request.\n"
    "- When the user asks to create, enable, disable, or update a flag—even if the flag name, "
    "environment, or value is missing—call the matching request_* tool with null for missing fields.\n"
    "- Preserve full environment names (for example 'DataFlow Development', never shorten to 'Development').\n"
    "- Never guess a missing environment, feature name, or value; pass null instead.\n"
    "- Never retry a rejected tool call and never claim a change succeeded unless confirmed.\n"
    "- Never mention API keys, tokens, or secrets.\n"
    "- Reply in 1 to 2 short spoken English sentences with no markdown or bullet lists."
)


# ------------------------------------------------------------------------------
# Session State: Pending Actions, Structured Clarifications & Echo Guard
# ------------------------------------------------------------------------------

@dataclass
class PendingAction:
    action_type: str
    project_name: str
    environment_name: str
    feature_name: str
    requested_change: str
    summary: str
    confirmation_prompt: str
    params: dict[str, Any] = field(default_factory=dict)
    staged_turn_id: int = 0
    created_at: float = field(default_factory=time.monotonic)
    expires_at: float = 0.0
    presented_to_user: bool = False
    presented_at: Optional[float] = None
    executed: bool = False

    def is_expired(self, now: Optional[float] = None) -> bool:
        current = time.monotonic() if now is None else now
        return current >= self.expires_at


@dataclass
class PendingClarification:
    missing_field: str  # "project" | "feature" | "environment" | "value"
    action_type: str
    original_user_text: str
    feature: Optional[str] = None
    environment: Optional[str] = None
    value: Optional[str] = None
    default_enabled: bool = False
    initial_value: Optional[str] = None
    description: str = ""
    project_id: Optional[int] = None
    project_name: Optional[str] = None
    project_options: list[dict[str, Any]] = field(default_factory=list)
    environment_options: list[dict[str, Any]] = field(default_factory=list)
    feature_options: list[str] = field(default_factory=list)
    created_turn_id: int = 0
    expires_at: float = 0.0

    def is_expired(self, now: Optional[float] = None) -> bool:
        current = time.monotonic() if now is None else now
        return current >= self.expires_at


@dataclass
class VoiceFlagsSessionData:
    client: Optional[FlagsmithClient] = None
    client_init_error: Optional[str] = None
    pending_action: Optional[PendingAction] = None
    pending_clarification: Optional[PendingClarification] = None
    turn_id: int = 0
    last_committed_user_text: str = ""
    prev_committed_user_text: str = ""
    prev_committed_user_at: float = 0.0
    last_confirmed_turn_id: int = -1
    rejected_staging_turn_id: int = -1
    deterministic_reply: Optional[str] = None
    deterministic_reply_action: Optional[PendingAction] = None
    cached_projects: list[dict[str, Any]] = field(default_factory=list)
    cached_projects_at: float = 0.0
    rate_limit_until: float = 0.0
    half_duplex: bool = DEFAULT_HALF_DUPLEX
    echo_cooldown_seconds: float = DEFAULT_ECHO_COOLDOWN_SECONDS
    assistant_speaking: bool = False
    assistant_speech_ended_at: float = 0.0
    recent_assistant_utterances: list[tuple[float, str]] = field(default_factory=list)
    turn_is_echo: bool = False
    action_lock: asyncio.Lock = field(default_factory=asyncio.Lock)


# ------------------------------------------------------------------------------
# Helpers: Text Normalization, Environment Resolution & Safety Guards
# ------------------------------------------------------------------------------

_SENTENCE_BOUNDARY_RE = re.compile(r"[.!?\n]")
_UI_STRIP_CHARS_RE = re.compile(r"""[*`#"'“”–—]""")
_NON_ALNUM_SPACE_RE = re.compile(r"[^a-z0-9'\s]+")
_CAMEL_SPLIT_RE = re.compile(r"([a-z0-9])([A-Z])|([A-Z]+)([A-Z][a-z])")
_SPOKEN_UNDERSCORE_BETWEEN_RE = re.compile(
    r"(?<=[A-Za-z0-9])\s*\bunder\s*score\b\s*(?=[A-Za-z0-9])",
    re.IGNORECASE,
)

_SPELLING_NORMALIZATIONS = {
    "colour": "color",
    "colours": "colors",
    "favourite": "favorite",
    "behaviour": "behavior",
    "grey": "gray",
}

_TOKEN_ALIASES: dict[str, tuple[str, ...]] = {
    "development": ("dev",),
    "production": ("prod",),
    "staging": ("stage", "stg"),
}

_UNSPECIFIED_PARAM_TOKENS = frozenset({"", "none", "null", "n/a", "undefined"})
_DEFAULT_PROJECT_TOKENS = frozenset({"default", "default project"})

_LEADING_FEATURE_FILLER_RE = re.compile(
    r"^(?:(?:the|a|an|my)\s+)*(?:(?:feature\s+flag|feature|flag)\s+(?:called\s+|named\s+)?)?",
    re.IGNORECASE,
)
_TRAILING_FEATURE_FILLER_RE = re.compile(
    r"\s+(?:feature\s+flag|feature|flag)\s*$",
    re.IGNORECASE,
)

_CLARIFICATION_FILLER_WORDS = frozenset({
    "in",
    "the",
    "for",
    "use",
    "on",
    "to",
    "at",
    "please",
    "environment",
    "env",
    "project",
    "feature",
    "flag",
    "called",
    "named",
    "one",
    "it",
    "a",
    "an",
})

_VALUE_PREFIX_RE = re.compile(
    r"^(?:(?:please|just)\s+)*"
    r"(?:(?:set|change|update|make)\s+(?:it\s+|the\s+value\s+)?(?:to\s+)?"
    r"|(?:value\s+(?:is\s+|to\s+)?|use\s+|to\s+))",
    re.IGNORECASE,
)
_TRAILING_PLEASE_RE = re.compile(r"\s+please\s*$", re.IGNORECASE)

_WRITE_INTENT_PATTERNS: dict[str, re.Pattern[str]] = {
    "create_feature_flag": re.compile(
        r"\b(?:create|add)\b|\bmake\s+(?:a\s+|an\s+|the\s+)?(?:new\s+)?(?:feature|flag)\b",
        re.IGNORECASE,
    ),
    "enable_feature_flag": re.compile(
        r"\b(?:enable|activate)\b"
        r"|\b(?:turn|switch|flip|toggle)\s+(?:on\b|\S+(?:\s+\S+){0,4}\s+on\b)"
        r"|\bset\b.{0,40}\b(?:to\s+)?(?:on|true|enabled)\b",
        re.IGNORECASE,
    ),
    "disable_feature_flag": re.compile(
        r"\b(?:disable|deactivate)\b"
        r"|\b(?:turn|switch|flip|toggle|shut)\s+(?:off\b|\S+(?:\s+\S+){0,4}\s+off\b)"
        r"|\bset\b.{0,40}\b(?:to\s+)?(?:off|false|disabled)\b",
        re.IGNORECASE,
    ),
    "update_feature_flag_value": re.compile(
        r"\b(?:set|update|change|modify|edit|assign|configure)\b"
        r"|\bmake\s+(?!sure\b)(?!(?:a|an|the)\s+(?:new\s+)?(?:feature|flag)\b)",
        re.IGNORECASE,
    ),
}

_NEGATIVE_INSTRUCTION_RE = re.compile(
    r"^(?:(?:no|nope|nah|please|wait|stop)\s+)*(?:don'?t|do\s+not|never|avoid)\b"
    r"|\b(?:don'?t|do\s+not|never|avoid|not|without)\s+(?:\w+\s+){0,2}"
    r"(?:create|add|make|enable|disable|turn|switch|activate|deactivate"
    r"|flip|toggle|set|update|change|modify|edit|assign|configure)\b",
    re.IGNORECASE,
)

_INFORMATIONAL_QUESTION_RE = re.compile(
    r"\b(?:how\s+(?:do|can|to|would|should)"
    r"|what\s+(?:is|are|does|do|would|happens|if)"
    r"|why\s+(?:is|are|does|do|would|did)"
    r"|when\s+(?:is|was|did|should)"
    r"|where\s+(?:is|are|can|do)"
    r"|which\s+(?:flag|flags|environment|environments|project|projects)"
    r"|whether\b|is\s+it\s+possible|should\s+(?:i|we)|do\s+(?:i|we)\s+need\s+to"
    r"|tell\s+me\s+(?:about|how|what|why|if|whether|the)"
    r"|explain\b|describe\b|make\s+sure\b)\b"
    r"|^(?:is|are|was|were|does|do|did|has|have|am)\b",
    re.IGNORECASE,
)

_READ_ONLY_REQUEST_RE = re.compile(
    r"^(?:(?:please|hey|hi|okay|ok)\s+)*"
    r"(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?"
    r"(?:show|list|get|fetch|read|inspect|check|compare|tell|display|view|see"
    r"|find|search|discover|describe|explain|give\s+me|what(?:'s|\s+is|\s+are))\b",
    re.IGNORECASE,
)

_POLITE_WRITE_REQUEST_RE = re.compile(
    r"^(?:(?:please|hey|hi)\s+)*"
    r"(?:can|could|will|would)\s+you\s+(?:please\s+)?"
    r"(?:create|add|make\s+(?!sure\b)|enable|disable"
    r"|turn\s+(?:on|off)|switch\s+(?:on|off)|activate|deactivate"
    r"|flip\s+(?:on|off)|toggle\s+(?:on|off)"
    r"|set|update|change|modify|edit|assign|configure)\b",
    re.IGNORECASE,
)

_NEGATIVE_RE = re.compile(
    r"\b(?:no|nope|nah|cancel|stop|abort|decline|reject|undo|nevermind|never\s+mind"
    r"|don't|dont|do\s+not|not|forget\s+it|skip|wrong)\b",
    re.IGNORECASE,
)

_AMBIGUOUS_HEDGE_RE = re.compile(
    r"\b(?:maybe|probably|possibly|perhaps|unsure|not\s+sure|i\s+guess|i\s+think"
    r"|i\s+suppose|might|kind\s+of|sort\s+of|hmm+|hm+|uh+|um+|wait|hold\s+on"
    r"|let\s+me\s+think|one\s+second|one\s+moment)\b",
    re.IGNORECASE,
)

_BARE_AMBIGUOUS_PHRASES = frozenset({
    "ok",
    "okay",
    "alright",
    "all right",
    "fine",
    "sure",
    "whatever",
    "idk",
    "i don't know",
    "i dont know",
})

_STANDALONE_CANCEL_PHRASES = frozenset({
    "no",
    "nope",
    "nah",
    "cancel",
    "cancel it",
    "cancel that",
    "cancel the change",
    "cancel pending action",
    "stop",
    "abort",
    "never mind",
    "nevermind",
    "forget it",
    "undo",
    "no thanks",
    "no cancel",
})

# Exact confirmation whitelist ONLY (no prefix matching).
_CLEAR_AFFIRMATIVE_EXACT = frozenset({
    "yes",
    "yeah",
    "yep",
    "yup",
    "confirm",
    "confirmed",
    "approve",
    "approved",
    "proceed",
    "go ahead",
    "do it",
    "affirmative",
    "yes please",
    "yes confirm",
    "yes confirmed",
    "yes go ahead",
    "yes do it",
    "yes proceed",
    "yeah go ahead",
    "yeah do it",
    "yeah confirm",
    "yep go ahead",
    "yep do it",
    "please proceed",
    "please do it",
    "please confirm",
    "go for it",
    "confirm it",
    "apply it",
    "apply the change",
    "make the change",
    "execute it",
    "yes apply it",
    "yes make the change",
    "yes execute it",
})

_RETRY_IN_RE = re.compile(
    r"try\s+again\s+in\s+(?:(?P<mins>\d+)m)?(?:(?P<secs>\d+(?:\.\d+)?)s|(?P<ms>\d+(?:\.\d+)?)ms)",
    re.IGNORECASE,
)


def _clean_optional_str(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    cleaned = str(value).strip()
    if cleaned.lower() in _UNSPECIFIED_PARAM_TOKENS:
        return None
    return cleaned


def _clean_for_ui(sentence: str) -> str:
    return _UI_STRIP_CHARS_RE.sub("", sentence).strip()


def _clean_for_tts(sentence: str) -> str:
    return _clean_for_ui(sentence).replace("_", " ").strip()


def _split_camel_case(text: str) -> str:
    """Split CamelCase words like 'DataFlow' -> 'Data Flow' without altering plain words."""
    return _CAMEL_SPLIT_RE.sub(lambda m: f"{m.group(1) or m.group(3)} {m.group(2) or m.group(4)}", text)


def _normalize_spoken_underscores(text: str) -> str:
    if not text:
        return ""
    return _SPOKEN_UNDERSCORE_BETWEEN_RE.sub("_", text)


def _strip_feature_articles(text: str) -> str:
    cleaned = _LEADING_FEATURE_FILLER_RE.sub("", (text or "").strip())
    cleaned = _TRAILING_FEATURE_FILLER_RE.sub("", cleaned)
    return cleaned.strip()


def _normalize_flag_name(name: str) -> str:
    """Convert spoken flag names like 'the new dashboard' or 'accent colour' into snake_case."""
    spoken_fixed = _normalize_spoken_underscores(_strip_feature_articles(name))
    cleaned = re.sub(r"[\s\-]+", "_", spoken_fixed.lower())
    cleaned = re.sub(r"[^a-z0-9_]", "", cleaned)
    cleaned = re.sub(r"_+", "_", cleaned).strip("_")
    return cleaned


def _normalize_utterance(text: str) -> str:
    cleaned = _NON_ALNUM_SPACE_RE.sub(" ", (text or "").lower())
    return re.sub(r"\s+", " ", cleaned).strip()


def _normalize_for_target_match(text: str) -> str:
    """Normalize text for matching: spoken underscores, CamelCase split, spelling aliases."""
    spoken_fixed = _normalize_spoken_underscores(text or "")
    camel_split = _split_camel_case(spoken_fixed)
    replaced = re.sub(r"[_\-]+", " ", camel_split.lower())
    cleaned = re.sub(r"[^a-z0-9\s]+", " ", replaced)
    words = [_SPELLING_NORMALIZATIONS.get(w, w) for w in cleaned.split()]
    return " ".join(words)


def _phrase_present(normalized_haystack: str, normalized_needle: str) -> bool:
    if not normalized_needle:
        return False
    if re.search(r"\b" + re.escape(normalized_needle) + r"\b", normalized_haystack):
        return True
    compact_needle = normalized_needle.replace(" ", "")
    if len(compact_needle) >= 4:
        if re.search(r"\b" + re.escape(compact_needle) + r"\b", normalized_haystack):
            return True
        if compact_needle in normalized_haystack.replace(" ", ""):
            return True
    return False


# ------------------------------------------------------------------------------
# Dynamic Longest-Match Environment Resolution (No Hardcoded Names)
# ------------------------------------------------------------------------------

def _build_environment_regex(environment_name: str) -> Optional[re.Pattern[str]]:
    """
    Build a boundary-anchored regex from an actual Flagsmith environment name.
    Supports CamelCase/space variations (e.g. 'DataFlow Development' matches
    'DataFlow Development', 'Data Flow Development', 'DataFlow Dev', 'Data Flow Dev').
    """
    raw_words = re.split(r"[\s_\-]+", (environment_name or "").strip())
    word_patterns: list[str] = []

    for word in raw_words:
        if not word:
            continue
        sub_tokens = [
            _SPELLING_NORMALIZATIONS.get(tok, tok)
            for tok in re.sub(r"[^a-z0-9\s]+", " ", _split_camel_case(word).lower()).split()
        ]
        if not sub_tokens:
            continue

        sub_patterns: list[str] = []
        for tok in sub_tokens:
            aliases = _TOKEN_ALIASES.get(tok, ())
            if aliases:
                alts = "|".join(re.escape(a) for a in (tok, *aliases))
                sub_patterns.append(f"(?:{alts})")
            else:
                sub_patterns.append(re.escape(tok))

        # Allow optional whitespace between CamelCase sub-parts ("DataFlow" <-> "Data Flow").
        word_patterns.append(r"\s*".join(sub_patterns))

    if not word_patterns:
        return None

    return re.compile(r"\b" + r"\s+".join(word_patterns) + r"\b", re.IGNORECASE)


def _find_environments_in_text(
    text: str,
    environments: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """
    Find all Flagsmith environments referenced in `text`, prioritizing the
    longest matching environment name over overlapping shorter names.
    Disjoint matches (e.g. 'Development and Production') are all preserved.
    """
    norm_text = _normalize_for_target_match(text)
    if not norm_text or not environments:
        return []

    raw_matches: list[tuple[int, int, int, dict[str, Any]]] = []
    for env in environments:
        env_name = str(env.get("name", "")).strip()
        if not env_name:
            continue
        pattern = _build_environment_regex(env_name)
        if pattern is None:
            continue
        env_token_count = len(_normalize_for_target_match(env_name).split())
        for m in pattern.finditer(norm_text):
            raw_matches.append((m.start(), m.end(), env_token_count, env))

    if not raw_matches:
        return []

    # Longest span first, breaking ties by more specific (more words) environment name.
    raw_matches.sort(key=lambda item: (-(item[1] - item[0]), -item[2], item[0]))

    kept_spans: list[tuple[int, int, dict[str, Any]]] = []
    for start, end, _tok_count, env in raw_matches:
        overlaps_longer = any(start < k_end and end > k_start for k_start, k_end, _ in kept_spans)
        if not overlaps_longer:
            kept_spans.append((start, end, env))

    # Preserve order of mention and deduplicate by environment ID.
    kept_spans.sort(key=lambda item: item[0])
    result: list[dict[str, Any]] = []
    seen_ids: set[Any] = set()
    for _, _, env in kept_spans:
        key = env.get("id", env.get("name"))
        if key not in seen_ids:
            seen_ids.add(key)
            result.append(env)

    return result


def _is_overlapping_shorter_env_name(shorter_name: str, longer_name: str) -> bool:
    """Return True if `shorter_name` is a shorter overlapping match inside `longer_name`."""
    pattern = _build_environment_regex(shorter_name)
    if pattern is None:
        return False
    norm_longer = _normalize_for_target_match(longer_name)
    norm_shorter = _normalize_for_target_match(shorter_name)
    if not norm_longer or norm_longer == norm_shorter:
        return False
    return bool(pattern.search(norm_longer))


def _resolve_environment_argument(
    raw_env: str,
    environments: list[dict[str, Any]],
    *,
    user_text: str = "",
) -> dict[str, Any]:
    """
    Resolve an environment argument against actual Flagsmith environments.
    Handles spoken variations ('Data Flow Development' -> 'DataFlow Development')
    and corrects LLM truncation ('Development' when user said 'DataFlow Development').
    """
    cleaned = raw_env.strip()
    if not environments:
        raise FlagsmithAPIError("No environments found in Flagsmith.")

    # Direct ID match.
    for env in environments:
        if str(env.get("id", "")) == cleaned:
            return env

    arg_matches = _find_environments_in_text(cleaned, environments)
    user_matches = _find_environments_in_text(user_text, environments) if user_text else []

    if len(arg_matches) == 1:
        matched = arg_matches[0]
        if (
            len(user_matches) == 1
            and user_matches[0].get("id") != matched.get("id")
            and _is_overlapping_shorter_env_name(
                str(matched.get("name", "")),
                str(user_matches[0].get("name", "")),
            )
        ):
            logger.info(
                "🔧 Resolved overlapping environment '%s' -> '%s' from user command.",
                matched.get("name"),
                user_matches[0].get("name"),
            )
            return user_matches[0]
        return matched

    if len(arg_matches) > 1:
        names = ", ".join(str(e.get("name", "")) for e in arg_matches)
        raise FlagsmithAPIError(f"Multiple environments matched '{cleaned}': {names}. Specify one.")

    available = ", ".join(str(e.get("name", e.get("id"))) for e in environments)
    raise FlagsmithAPIError(
        f"Environment '{cleaned}' was not found. Available environments: {available}."
    )


def _environment_matches_utterance(user_text: str, environment_name: str) -> bool:
    pattern = _build_environment_regex(environment_name)
    if pattern is None:
        return False
    return bool(pattern.search(_normalize_for_target_match(user_text)))


def _feature_matches_utterance(user_text: str, feature_name: str) -> bool:
    norm_user = _normalize_for_target_match(user_text)
    norm_feature = _normalize_for_target_match(_strip_feature_articles(feature_name))
    if not norm_feature:
        return False
    if _phrase_present(norm_user, norm_feature):
        return True
    if norm_feature.endswith("s") and _phrase_present(norm_user, norm_feature[:-1]):
        return True
    if _phrase_present(norm_user, f"{norm_feature}s"):
        return True
    feat_words = norm_feature.split()
    user_words = norm_user.split()
    k = len(feat_words)
    if k > 0 and len(user_words) >= k:
        for i in range(len(user_words) - k + 1):
            window = " ".join(user_words[i : i + k])
            if difflib.SequenceMatcher(None, window, norm_feature).ratio() >= 0.85:
                return True
    return False


def _value_matches_utterance(user_text: str, value: str) -> bool:
    raw_val = (value or "").strip().lower()
    if not raw_val:
        return False
    if raw_val in _normalize_spoken_underscores(user_text or "").lower():
        return True
    norm_user = _normalize_for_target_match(user_text)
    norm_val = _normalize_for_target_match(raw_val)
    return _phrase_present(norm_user, norm_val)


def _extract_message_text(message: Any) -> str:
    text_content = getattr(message, "text_content", None)
    if isinstance(text_content, str):
        return text_content.strip()

    content = getattr(message, "content", None)
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif hasattr(item, "text") and isinstance(item.text, str):
                parts.append(item.text)
        return " ".join(parts).strip()
    return ""


# ------------------------------------------------------------------------------
# Echo Detection (Protects Active Playback Without Dropping Valid Replies)
# ------------------------------------------------------------------------------

def _record_assistant_utterance(userdata: VoiceFlagsSessionData, text: str) -> None:
    norm = _normalize_for_target_match(text)
    if not norm:
        return
    now = time.monotonic()
    cutoff = now - ECHO_HISTORY_WINDOW_SECONDS
    userdata.recent_assistant_utterances = [
        (ts, utt)
        for ts, utt in userdata.recent_assistant_utterances
        if ts >= cutoff
    ]
    userdata.recent_assistant_utterances.append((now, norm))


def _matches_recent_assistant_speech(
    user_text: str,
    userdata: VoiceFlagsSessionData,
    *,
    now: Optional[float] = None,
) -> bool:
    """
    Detect substantial speaker echoes of recent assistant speech without dropping
    short user confirmations, cancellations, or clarification answers.
    """
    norm_user = _normalize_for_target_match(user_text)
    if not norm_user:
        return False

    user_words = norm_user.split()
    plain_norm = _normalize_utterance(user_text)
    if len(user_words) <= 2 and (
        plain_norm in _CLEAR_AFFIRMATIVE_EXACT or plain_norm in _STANDALONE_CANCEL_PHRASES
    ):
        return False

    # Never drop short clarification replies (e.g. "DataFlow Development", "green")
    # when the agent just prompted the user with option names.
    if (
        userdata.pending_clarification is not None
        and not userdata.pending_clarification.is_expired(now)
        and len(user_words) <= 4
    ):
        return False

    current = time.monotonic() if now is None else now
    cutoff = current - ECHO_HISTORY_WINDOW_SECONDS
    recent_texts = [
        utt for ts, utt in userdata.recent_assistant_utterances
        if ts >= cutoff
    ]
    if not recent_texts:
        return False

    combined_recent = " ".join(recent_texts)

    for recent in recent_texts:
        if len(user_words) >= 3 and norm_user == recent:
            return True
        if len(user_words) >= 5 and norm_user in recent:
            return True

    if len(user_words) >= 5 and norm_user in combined_recent:
        return True

    if len(user_words) >= 5:
        user_set = set(user_words)
        for recent in recent_texts:
            recent_set = set(recent.split())
            overlap = len(user_set & recent_set)
            if overlap >= 5 and (overlap / len(user_set)) >= 0.80:
                return True
            if difflib.SequenceMatcher(None, norm_user, recent).ratio() >= 0.82:
                return True

    return False


def _is_likely_echo(
    user_text: str,
    userdata: VoiceFlagsSessionData,
    *,
    now: Optional[float] = None,
) -> bool:
    if userdata.half_duplex and userdata.assistant_speaking:
        return True
    return _matches_recent_assistant_speech(user_text, userdata, now=now)


# ------------------------------------------------------------------------------
# Write-Intent, Confirmation & Clarification Parsing
# ------------------------------------------------------------------------------

def _has_explicit_write_intent(
    user_text: str,
    action_type: str,
    *,
    feature: Optional[str] = None,
    environment: Optional[str] = None,
    value: Optional[str] = None,
) -> tuple[bool, str]:
    raw = _normalize_spoken_underscores((user_text or "").strip())
    if not raw:
        return False, "No committed user command was detected."

    if _NEGATIVE_INSTRUCTION_RE.search(raw):
        return False, "Negative instructions are not permitted to stage modifications."

    if _READ_ONLY_REQUEST_RE.search(raw):
        return False, "Read-only queries cannot stage modifications."

    if _INFORMATIONAL_QUESTION_RE.search(raw):
        return False, "Informational questions cannot stage modifications."

    if "?" in raw and not _POLITE_WRITE_REQUEST_RE.search(raw):
        return False, "Question utterances cannot stage modifications."

    pattern = _WRITE_INTENT_PATTERNS.get(action_type)
    if pattern is None or not pattern.search(raw):
        return False, f"User command did not explicitly request {action_type}."

    if action_type == "enable_feature_flag" and _WRITE_INTENT_PATTERNS["disable_feature_flag"].search(raw):
        return False, "User command requested disabling, not enabling."
    if action_type == "disable_feature_flag" and _WRITE_INTENT_PATTERNS["enable_feature_flag"].search(raw):
        return False, "User command requested enabling, not disabling."

    if feature is not None and not _feature_matches_utterance(raw, feature):
        return False, f"Feature '{feature}' does not match the user's spoken command."

    if environment is not None and not _environment_matches_utterance(raw, environment):
        return False, f"Environment '{environment}' was not specified in the user's command."

    if value is not None and not _value_matches_utterance(raw, value):
        return False, f"Value '{value}' does not match the user's spoken command."

    return True, ""


def _is_standalone_cancel(user_text: str) -> bool:
    return _normalize_utterance(user_text) in _STANDALONE_CANCEL_PHRASES


def _classify_confirmation(user_text: str) -> str:
    raw = (user_text or "").strip()
    if not raw:
        return "ambiguous"

    if "?" in raw:
        return "new_request"

    normalized = _normalize_utterance(raw)
    if not normalized:
        return "ambiguous"

    words = normalized.split()

    if _NEGATIVE_RE.search(normalized):
        return "negative"

    if normalized in _BARE_AMBIGUOUS_PHRASES:
        return "ambiguous"

    if _AMBIGUOUS_HEDGE_RE.search(normalized):
        return "ambiguous" if len(words) <= 5 else "new_request"

    if normalized in _CLEAR_AFFIRMATIVE_EXACT:
        return "affirmative"

    return "new_request"


def _strip_clarification_fillers(user_text: str) -> Optional[str]:
    raw = (user_text or "").strip()
    if not raw or "?" in raw:
        return None
    if _READ_ONLY_REQUEST_RE.search(raw) or _INFORMATIONAL_QUESTION_RE.search(raw):
        return None
    if any(p.search(raw) for p in _WRITE_INTENT_PATTERNS.values()):
        return None

    norm = _normalize_for_target_match(raw)
    words = [w for w in norm.split() if w not in _CLARIFICATION_FILLER_WORDS]
    if not words or len(words) > 6:
        return None
    return " ".join(words)


def _match_environment_from_clarification(
    user_text: str,
    environment_options: list[dict[str, Any]],
) -> tuple[Optional[dict[str, Any]], str]:
    core = _strip_clarification_fillers(user_text)
    if core is None:
        return None, "unrelated"

    matched = _find_environments_in_text(core, environment_options)
    if len(matched) == 1:
        env_pattern = _build_environment_regex(str(matched[0].get("name", "")))
        remainder = env_pattern.sub("", core).strip() if env_pattern else core
        if not remainder:
            return matched[0], "matched"
        return None, "unrelated"

    if len(matched) > 1:
        return None, "ambiguous"

    if len(core.split()) <= 3:
        return None, "unknown_short"
    return None, "unrelated"


def _match_project_from_clarification(
    user_text: str,
    project_options: list[dict[str, Any]],
) -> tuple[Optional[dict[str, Any]], str]:
    core = _strip_clarification_fillers(user_text)
    if core is None:
        return None, "unrelated"

    if core in _DEFAULT_PROJECT_TOKENS:
        for proj in project_options:
            if _normalize_for_target_match(str(proj.get("name", ""))) == core:
                return proj, "matched"
        return None, "default_vague"

    exact_matches: list[dict[str, Any]] = []
    partial_matches: list[dict[str, Any]] = []

    for proj in project_options:
        proj_name = str(proj.get("name", ""))
        norm_proj = _normalize_for_target_match(proj_name)
        if not norm_proj:
            continue
        if core == norm_proj:
            exact_matches.append(proj)
        elif len(core) >= 3 and _phrase_present(norm_proj, core):
            partial_matches.append(proj)

    if len(exact_matches) == 1:
        return exact_matches[0], "matched"
    if len(exact_matches) > 1:
        return None, "ambiguous"
    if len(partial_matches) == 1:
        return partial_matches[0], "matched"
    if len(partial_matches) > 1:
        return None, "ambiguous"

    if len(core.split()) <= 3:
        return None, "unknown_short"
    return None, "unrelated"


def _extract_feature_from_clarification(
    user_text: str,
    *,
    is_create: bool,
) -> tuple[Optional[str], str]:
    core = _strip_clarification_fillers(user_text)
    if core is None:
        return None, "unrelated"
    candidate = _normalize_flag_name(core) if is_create else _normalize_spoken_underscores(core)
    if not candidate:
        return None, "unknown_short"
    return candidate, "matched"


def _extract_value_from_clarification(user_text: str) -> tuple[Optional[str], str]:
    raw = _normalize_spoken_underscores((user_text or "").strip())
    if not raw or "?" in raw:
        return None, "unrelated"
    if _READ_ONLY_REQUEST_RE.search(raw) or _INFORMATIONAL_QUESTION_RE.search(raw):
        return None, "unrelated"

    if (
        _WRITE_INTENT_PATTERNS["create_feature_flag"].search(raw)
        or _WRITE_INTENT_PATTERNS["enable_feature_flag"].search(raw)
        or _WRITE_INTENT_PATTERNS["disable_feature_flag"].search(raw)
    ):
        return None, "unrelated"

    stripped = _VALUE_PREFIX_RE.sub("", raw).strip()
    stripped = _TRAILING_PLEASE_RE.sub("", stripped).strip(" .!\"'")
    if not stripped:
        return None, "unknown_short"

    if len(stripped.split()) > 4:
        return None, "unrelated"
    return stripped, "matched"


# ------------------------------------------------------------------------------
# Dynamic Feature Name Resolution & Suggestions (Uses Real Flagsmith Features)
# ------------------------------------------------------------------------------

def _match_feature_name_against_available(
    query: str,
    available_names: list[str],
) -> tuple[Optional[str], list[str]]:
    """
    Match a spoken or typed feature name against actual Flagsmith feature names.
    Returns (resolved_canonical_name, suggestions):
      - Exact / normalized / spelling-normalized / unique singular-plural match -> (name, [])
      - Unambiguous high-confidence minor ASR variation (>= 0.85, margin >= 0.15) -> (name, [])
      - Uncertain or missing -> (None, [close_suggestions])
    """
    cleaned_raw = _strip_feature_articles(query)
    if not cleaned_raw or not available_names:
        return None, []

    raw_lower = cleaned_raw.lower()
    snake_query = _normalize_flag_name(cleaned_raw)
    norm_query = _normalize_for_target_match(cleaned_raw)
    norm_snake = norm_query.replace(" ", "_")

    # 1. Exact / normalized match (handles 'dark mode' -> 'dark_mode', 'accent colour' -> 'accent_color').
    for orig in available_names:
        orig_lower = orig.lower()
        orig_norm = _normalize_for_target_match(orig)
        orig_snake = _normalize_flag_name(orig)
        if (
            orig_lower == raw_lower
            or orig_lower == snake_query
            or orig_lower == norm_snake
            or orig_norm == norm_query
            or orig_snake == snake_query
        ):
            return orig, []

    # 2. Unique singular/plural normalized match (e.g. 'analytics panels' -> 'analytics_panel').
    singular_plural = [
        orig for orig in available_names
        if (
            _normalize_for_target_match(orig) == f"{norm_query}s"
            or f"{_normalize_for_target_match(orig)}s" == norm_query
        )
    ]
    if len(singular_plural) == 1:
        return singular_plural[0], []

    # 3. Scored similarity for minor ASR variations vs uncertain suggestions.
    scored: list[tuple[float, str]] = []
    query_tokens = {t for t in norm_query.split() if len(t) >= 3}

    for orig in available_names:
        orig_norm = _normalize_for_target_match(orig)
        orig_snake = _normalize_flag_name(orig)
        ratio_space = difflib.SequenceMatcher(None, norm_query, orig_norm).ratio()
        ratio_snake = difflib.SequenceMatcher(None, norm_snake, orig_snake).ratio()
        score = max(ratio_space, ratio_snake)
        if query_tokens:
            orig_tokens = set(orig_norm.split())
            if query_tokens & orig_tokens:
                score = max(score, 0.56)
        scored.append((score, orig))

    scored.sort(key=lambda pair: (-pair[0], pair[1]))

    top_score, top_name = scored[0]
    second_score = scored[1][0] if len(scored) > 1 else 0.0

    if top_score >= 0.85 and (top_score - second_score) >= 0.15:
        logger.info(
            "🔧 Normalized spoken feature '%s' -> '%s' (score=%.2f).",
            query,
            top_name,
            top_score,
        )
        return top_name, []

    suggestions = [name for score, name in scored if score >= 0.55][:3]
    return None, suggestions


def _format_feature_not_found_error(query: str, suggestions: list[str]) -> str:
    if suggestions:
        joined = ", ".join(suggestions)
        return (
            f"Feature flag '{query}' was not found. "
            f"Did you mean {joined}? Please repeat the exact feature name."
        )
    return f"Feature flag '{query}' was not found."


def _get_client(userdata: VoiceFlagsSessionData) -> FlagsmithClient:
    if userdata.client is None:
        reason = userdata.client_init_error or "Flagsmith client is not configured."
        raise FlagsmithAPIError(reason)
    return userdata.client


async def _get_projects_cached(
    client: FlagsmithClient,
    userdata: VoiceFlagsSessionData,
    *,
    force_refresh: bool = False,
) -> list[dict[str, Any]]:
    now = time.monotonic()
    if (
        not force_refresh
        and userdata.cached_projects
        and (now - userdata.cached_projects_at) < PROJECT_CACHE_TTL_SECONDS
    ):
        return userdata.cached_projects

    projects = await asyncio.to_thread(client.list_projects)
    userdata.cached_projects = projects
    userdata.cached_projects_at = now
    return projects


async def _resolve_project_auto(
    client: FlagsmithClient,
    userdata: VoiceFlagsSessionData,
    project: Optional[str] = None,
) -> tuple[Optional[dict[str, Any]], list[dict[str, Any]]]:
    projects = await _get_projects_cached(client, userdata)
    if not projects:
        raise FlagsmithAPIError("No projects found in Flagsmith.")

    cleaned = _clean_optional_str(project)
    if cleaned is None:
        if len(projects) == 1:
            return projects[0], projects
        return None, projects

    lower = cleaned.lower()
    if lower in _DEFAULT_PROJECT_TOKENS:
        for proj in projects:
            if str(proj.get("name", "")).strip().lower() == lower:
                return proj, projects
        if len(projects) == 1:
            return projects[0], projects
        return None, projects

    norm = _normalize_for_target_match(cleaned)
    for proj in projects:
        if str(proj.get("id", "")) == cleaned:
            return proj, projects
        if str(proj.get("name", "")).strip().lower() == lower:
            return proj, projects
        if _normalize_for_target_match(str(proj.get("name", ""))) == norm:
            return proj, projects

    partial = [
        p for p in projects
        if len(norm) >= 3 and _phrase_present(_normalize_for_target_match(str(p.get("name", ""))), norm)
    ]
    if len(partial) == 1:
        return partial[0], projects

    names = ", ".join(str(p.get("name", p.get("id"))) for p in projects)
    raise FlagsmithAPIError(f"Project '{cleaned}' was not found. Available projects: {names}.")


async def _list_project_feature_names(
    client: FlagsmithClient,
    project_id: int,
    environment: Optional[int | str] = None,
) -> list[str]:
    target_env = environment
    if target_env is None:
        envs = await asyncio.to_thread(client.list_environments, project=project_id)
        if not envs:
            return []
        target_env = envs[0]["id"]

    flags = await asyncio.to_thread(
        client.list_feature_flags,
        environment=target_env,
        project=project_id,
    )
    return [str(f["name"]) for f in flags if f.get("name") and not f.get("is_archived")]


async def _inspect_flag_resolved(
    client: FlagsmithClient,
    feature: str,
    *,
    environment: Optional[int | str] = None,
    project_id: int,
) -> dict[str, Any]:
    """
    Resolve spoken feature name dynamically against actual Flagsmith feature names,
    then inspect its live state. Suggests close matches when uncertain.
    """
    available_names = await _list_project_feature_names(
        client,
        project_id=project_id,
        environment=environment,
    )
    canonical_name, suggestions = _match_feature_name_against_available(feature, available_names)

    if canonical_name is not None:
        return await asyncio.to_thread(
            client.inspect_feature_flag,
            feature=canonical_name,
            environment=environment,
            project=project_id,
        )

    raise FlagsmithAPIError(_format_feature_not_found_error(feature.strip(), suggestions))


def _sanitize_error(exc: Exception) -> str:
    msg = str(exc).strip() or "Unexpected Flagsmith error."
    for env_key in (
        "FLAGSMITH_API_TOKEN",
        "LIVEKIT_API_SECRET",
        "LIVEKIT_API_KEY",
        "DEEPGRAM_API_KEY",
        "GROQ_API_KEY",
        "RIME_API_KEY",
    ):
        secret = os.getenv(env_key, "").strip()
        if secret and secret in msg:
            msg = msg.replace(secret, "[REDACTED]")
    if len(msg) > 220:
        msg = msg[:217] + "..."
    return msg


def _exception_chain(exc: BaseException) -> list[BaseException]:
    chain: list[BaseException] = []
    cur: Optional[BaseException] = exc
    while cur is not None and cur not in chain and len(chain) < 6:
        chain.append(cur)
        cur = cur.__cause__ or cur.__context__
    return chain


def _extract_rate_limit_delay(exc: BaseException) -> Optional[float]:
    chain = _exception_chain(exc)
    is_429 = False
    for err in chain:
        if getattr(err, "status_code", None) == 429:
            is_429 = True
            break
        if err.__class__.__name__ == "RateLimitError":
            is_429 = True
            break
        text = str(err).lower()
        if "429" in text or "rate_limit_exceeded" in text or "rate limit" in text:
            is_429 = True
            break

    if not is_429:
        return None

    for err in chain:
        response = getattr(err, "response", None)
        headers = getattr(response, "headers", None) or getattr(err, "headers", None)
        if headers:
            retry_after = headers.get("retry-after") or headers.get("Retry-After")
            if retry_after:
                try:
                    return max(0.5, float(retry_after))
                except ValueError:
                    pass

        match = _RETRY_IN_RE.search(str(err))
        if match:
            mins = float(match.group("mins") or 0)
            secs = float(match.group("secs") or 0)
            ms = float(match.group("ms") or 0)
            total = mins * 60.0 + secs + (ms / 1000.0)
            if total > 0:
                return max(0.5, total)

    return 4.0


def _classify_llm_error(exc: BaseException) -> tuple[str, Optional[float]]:
    delay = _extract_rate_limit_delay(exc)
    if delay is not None:
        return "rate_limit", delay

    chain = _exception_chain(exc)

    for err in chain:
        status = getattr(err, "status_code", None)
        text = str(err).lower()
        cls_name = err.__class__.__name__.lower()

        if (
            "tool_use_failed" in text
            or "not in request.tools" in text
            or "failed_generation" in text
            or "missing required property" in text
            or "tool_call" in text
            or "tool call" in text
            or (status == 400 and ("tool" in text or "schema" in text or "property" in text or "invalid_request" in text))
            or ("badrequest" in cls_name and ("tool" in text or "property" in text))
        ):
            return "tool_validation", None

    for err in chain:
        cls_name = err.__class__.__name__.lower()
        text = str(err).lower()
        if (
            isinstance(err, (TimeoutError, asyncio.TimeoutError, ConnectionError, OSError))
            or "timeout" in cls_name
            or "connection" in cls_name
            or "timed out" in text
            or "connection error" in text
            or "connecterror" in text
        ):
            return "network", None

    for err in chain:
        status = getattr(err, "status_code", None)
        text = str(err).lower()
        if (
            (isinstance(status, int) and status >= 500)
            or "service unavailable" in text
            or "internal server error" in text
            or "bad gateway" in text
            or "gateway timeout" in text
            or "overloaded" in text
        ):
            return "provider_outage", None

    return "unknown", None


def _trim_chat_context(
    chat_ctx: llm.ChatContext,
    *,
    allowed_tool_names: Optional[set[str]] = None,
) -> llm.ChatContext:
    items = list(getattr(chat_ctx, "items", []) or [])
    if not items:
        return chat_ctx

    system_items: list[Any] = []
    conv_items: list[Any] = []
    for item in items:
        item_type = getattr(item, "type", None)
        role = getattr(item, "role", None)
        if item_type == "message" and role in ("system", "developer"):
            system_items.append(item)
        else:
            conv_items.append(item)

    turn_groups: list[list[Any]] = []
    for item in conv_items:
        item_type = getattr(item, "type", None)
        role = getattr(item, "role", None)
        if item_type == "message" and role == "user":
            turn_groups.append([item])
        elif turn_groups:
            turn_groups[-1].append(item)

    kept_groups = turn_groups[-MAX_HISTORY_USER_TURNS:]
    kept_items = [item for group in kept_groups for item in group]

    fc_call_to_name: dict[Any, str] = {}
    fco_ids: set[Any] = set()
    for item in kept_items:
        item_type = getattr(item, "type", None)
        call_id = getattr(item, "call_id", None)
        if item_type == "function_call" and call_id is not None:
            fc_call_to_name[call_id] = str(getattr(item, "name", ""))
        elif item_type == "function_call_output" and call_id is not None:
            fco_ids.add(call_id)

    valid_call_ids: set[Any] = set()
    for call_id, name in fc_call_to_name.items():
        if call_id not in fco_ids:
            continue
        if allowed_tool_names is not None and name not in allowed_tool_names:
            continue
        valid_call_ids.add(call_id)

    sanitized_items: list[Any] = []
    for item in kept_items:
        item_type = getattr(item, "type", None)
        if item_type in ("function_call", "function_call_output"):
            if getattr(item, "call_id", None) not in valid_call_ids:
                continue
        sanitized_items.append(item)

    try:
        return llm.ChatContext(items=system_items + sanitized_items)
    except Exception:
        return chat_ctx


def _tool_name(tool: Any) -> str:
    info = getattr(tool, "info", None)
    if info is not None and hasattr(info, "name"):
        return str(info.name)
    return str(getattr(tool, "__name__", ""))


def _collapse_repeated_clauses(sentence: str) -> str:
    cleaned = sentence.strip()
    if not cleaned:
        return ""
    return re.sub(r"\b([A-Za-z0-9_]+)(?:\s+\1\b)+", r"\1", cleaned, flags=re.IGNORECASE)


# ------------------------------------------------------------------------------
# VoiceFlags Agent with LiveKit 1.8.0 Function Tools
# ------------------------------------------------------------------------------

class VoiceFlagsAgent(Agent):
    def __init__(
        self,
        session_data: VoiceFlagsSessionData,
        is_closing: Callable[[], bool],
        on_assistant_sentence: Optional[Callable[[str], None]] = None,
    ):
        super().__init__(instructions=SYSTEM_PROMPT)
        self._session_data = session_data
        self._is_closing = is_closing
        self._on_assistant_sentence = on_assistant_sentence
        self._last_tts_completed_cleanly = False
        self._pending_speech_to_verify: Optional[PendingAction] = None

    def _safe_session(self) -> Optional[AgentSession]:
        try:
            return self.session
        except RuntimeError:
            return None

    # ------------------------------------------------------------------
    # Committed Turn Tracking + Echo Filtering (LiveKit Agents 1.8.0)
    # ------------------------------------------------------------------

    async def on_user_turn_completed(
        self,
        turn_ctx: llm.ChatContext,
        new_message: llm.ChatMessage,
    ) -> None:
        text = _extract_message_text(new_message)

        if _is_likely_echo(text, self._session_data):
            self._session_data.turn_is_echo = True
            logger.info("🔇 Ignored echoed assistant audio: %r", text)
            items = getattr(turn_ctx, "items", None)
            if isinstance(items, list) and items:
                if items[-1] is new_message or _extract_message_text(items[-1]) == text:
                    items.pop()
            return

        self._session_data.turn_is_echo = False
        if self._session_data.last_committed_user_text:
            self._session_data.prev_committed_user_text = self._session_data.last_committed_user_text
            self._session_data.prev_committed_user_at = time.monotonic()

        self._session_data.turn_id += 1
        self._session_data.last_committed_user_text = text
        self._session_data.deterministic_reply = None
        self._session_data.deterministic_reply_action = None

        logger.info(
            "🧭 COMMITTED TURN #%d: %r",
            self._session_data.turn_id,
            text,
        )

    # ------------------------------------------------------------------
    # Internal Staging, Clarification & Verified Execution Helpers
    # ------------------------------------------------------------------

    def _attach_confirmation_delivery_verification(
        self,
        pending: PendingAction,
    ) -> None:
        pending.presented_to_user = False
        pending.presented_at = None
        self._pending_speech_to_verify = pending

        current_session = self._safe_session()
        speech_handle = getattr(current_session, "current_speech", None) if current_session else None
        if speech_handle is None or not hasattr(speech_handle, "add_done_callback"):
            return

        def _on_speech_done(done_handle: Any) -> None:
            if self._pending_speech_to_verify is pending:
                self._pending_speech_to_verify = None
            self._session_data.assistant_speaking = False
            self._session_data.assistant_speech_ended_at = time.monotonic()

            if self._is_closing():
                return

            interrupted = bool(getattr(done_handle, "interrupted", False))
            if interrupted or not self._last_tts_completed_cleanly:
                logger.info(
                    "⚠️ Confirmation prompt incomplete/interrupted (interrupted=%s, clean_tts=%s): %s",
                    interrupted,
                    self._last_tts_completed_cleanly,
                    pending.summary,
                )
                return

            now = time.monotonic()
            if (
                self._session_data.pending_action is pending
                and not pending.executed
                and not pending.is_expired(now)
            ):
                pending.presented_to_user = True
                pending.presented_at = now
                pending.expires_at = now + PENDING_ACTION_TIMEOUT_SECONDS
                logger.info(
                    "📢 Confirmation prompt delivered cleanly (expires in %.0fs): %s",
                    PENDING_ACTION_TIMEOUT_SECONDS,
                    pending.summary,
                )

        speech_handle.add_done_callback(_on_speech_done)

    def _reject_staging(
        self,
        userdata: VoiceFlagsSessionData,
        spoken_message: str,
        *,
        log_reason: Optional[str] = None,
    ) -> dict[str, Any]:
        userdata.rejected_staging_turn_id = userdata.turn_id
        userdata.deterministic_reply = spoken_message
        userdata.deterministic_reply_action = None
        if log_reason:
            logger.warning("🛡️ Staging rejected on turn #%d: %s", userdata.turn_id, log_reason)
        return {"status": "rejected", "error": spoken_message}

    def _resolve_effective_write_source(
        self,
        userdata: VoiceFlagsSessionData,
        action_type: str,
        current_text: str,
    ) -> str:
        """
        Return `current_text` if it carries explicit write intent for `action_type`.
        If the LLM asked a plain-text clarification on the prior turn without
        calling a staging tool and the user just supplied a short follow-up answer,
        safely combine the recent explicit write turn + current follow-up so
        multi-turn context is never lost.
        """
        ok, _ = _has_explicit_write_intent(current_text, action_type)
        if ok:
            return current_text

        prev = userdata.prev_committed_user_text
        if (
            prev
            and (time.monotonic() - userdata.prev_committed_user_at) <= PENDING_ACTION_TIMEOUT_SECONDS
            and _strip_clarification_fillers(current_text) is not None
        ):
            prev_ok, _ = _has_explicit_write_intent(prev, action_type)
            if prev_ok:
                return f"{prev} {current_text}".strip()

        return current_text

    def _validate_core_write_preconditions(
        self,
        userdata: VoiceFlagsSessionData,
        source_user_text: str,
        action_type: str,
        *,
        feature: Optional[str] = None,
        value: Optional[str] = None,
    ) -> Optional[dict[str, Any]]:
        if userdata.rejected_staging_turn_id == userdata.turn_id:
            return self._reject_staging(
                userdata,
                "That request could not be staged. Please restate your command.",
                log_reason="duplicate staging attempt after same-turn rejection",
            )

        allowed, reason = _has_explicit_write_intent(
            source_user_text,
            action_type,
            feature=feature,
            environment=None,
            value=value,
        )
        if not allowed:
            return self._reject_staging(
                userdata,
                f"I cannot stage that change: {reason}",
                log_reason=f"{action_type} ({source_user_text!r}): {reason}",
            )

        existing = userdata.pending_action
        if existing is not None:
            if existing.is_expired():
                userdata.pending_action = None
            elif existing.staged_turn_id == userdata.turn_id:
                return self._reject_staging(
                    userdata,
                    f"A change is already awaiting confirmation: {existing.summary}.",
                    log_reason="duplicate staging attempt on same turn",
                )
            else:
                userdata.pending_action = None

        return None

    async def _stage_action(
        self,
        userdata: VoiceFlagsSessionData,
        *,
        action_type: str,
        source_user_text: str,
        feature: Optional[str] = None,
        environment: Optional[str] = None,
        value: Optional[str] = None,
        default_enabled: bool = False,
        initial_value: Optional[str] = None,
        description: str = "",
        project: Optional[str] = None,
        clarified_project: Optional[dict[str, Any]] = None,
        clarified_feature: Optional[str] = None,
        clarified_environment: Optional[dict[str, Any]] = None,
        clarified_value: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Unified staging pipeline for direct commands and multi-turn clarifications.
        Resolves environments by longest match against actual Flagsmith names and
        normalizes spoken feature names against actual Flagsmith features.
        """
        effective_source = (
            source_user_text
            if (clarified_project or clarified_feature or clarified_environment or clarified_value is not None)
            else self._resolve_effective_write_source(userdata, action_type, source_user_text)
        )

        cleaned_feature = clarified_feature or _clean_optional_str(feature)
        cleaned_env = _clean_optional_str(environment)
        cleaned_project = _clean_optional_str(project)
        cleaned_value = clarified_value if clarified_value is not None else _clean_optional_str(value)
        cleaned_initial = _clean_optional_str(initial_value)
        cleaned_desc = _clean_optional_str(description) or ""

        feature_to_check = None
        if clarified_feature is None and cleaned_feature is not None:
            if _feature_matches_utterance(effective_source, cleaned_feature):
                feature_to_check = cleaned_feature
            else:
                cleaned_feature = None

        value_to_check = None
        if clarified_value is None and action_type == "update_feature_flag_value" and cleaned_value is not None:
            if _value_matches_utterance(effective_source, cleaned_value):
                value_to_check = cleaned_value
            else:
                cleaned_value = None
        elif action_type == "create_feature_flag" and cleaned_initial is not None:
            value_to_check = cleaned_initial

        rejection = self._validate_core_write_preconditions(
            userdata,
            effective_source,
            action_type,
            feature=feature_to_check,
            value=value_to_check,
        )
        if rejection is not None:
            return rejection

        client = _get_client(userdata)
        now = time.monotonic()

        # 1. Project resolution (auto-resolve single project; clarify if multiple).
        if clarified_project is not None:
            resolved_proj = clarified_project
            all_projects = [clarified_project]
        else:
            resolved_proj, all_projects = await _resolve_project_auto(
                client,
                userdata,
                cleaned_project,
            )

        if resolved_proj is None:
            userdata.pending_clarification = PendingClarification(
                missing_field="project",
                action_type=action_type,
                original_user_text=effective_source,
                feature=cleaned_feature,
                environment=cleaned_env,
                value=cleaned_value,
                default_enabled=bool(default_enabled),
                initial_value=cleaned_initial,
                description=cleaned_desc,
                project_options=all_projects,
                created_turn_id=userdata.turn_id,
                expires_at=now + PENDING_ACTION_TIMEOUT_SECONDS,
            )
            proj_names = ", ".join(str(p.get("name", p.get("id"))) for p in all_projects)
            userdata.deterministic_reply = f"Which project should I use? Options: {proj_names}."
            userdata.deterministic_reply_action = None
            logger.info("❓ Project clarification requested (turn #%d): %s", userdata.turn_id, proj_names)
            return {"status": "clarification_required", "missing_field": "project"}

        project_envs = await asyncio.to_thread(
            client.list_environments,
            project=resolved_proj["id"],
        )

        # 2. Missing feature name clarification.
        if not cleaned_feature:
            explicit_env_obj: Optional[dict[str, Any]] = clarified_environment
            if explicit_env_obj is None:
                mentioned = _find_environments_in_text(effective_source, project_envs)
                if len(mentioned) == 1:
                    explicit_env_obj = mentioned[0]

            feature_options: list[str] = []
            if action_type != "create_feature_flag":
                feature_options = await _list_project_feature_names(
                    client,
                    project_id=resolved_proj["id"],
                    environment=explicit_env_obj["id"] if explicit_env_obj else None,
                )

            userdata.pending_clarification = PendingClarification(
                missing_field="feature",
                action_type=action_type,
                original_user_text=effective_source,
                feature=None,
                environment=explicit_env_obj["name"] if explicit_env_obj else None,
                value=cleaned_value,
                default_enabled=bool(default_enabled),
                initial_value=cleaned_initial,
                description=cleaned_desc,
                project_id=resolved_proj["id"],
                project_name=resolved_proj["name"],
                environment_options=project_envs,
                feature_options=feature_options,
                created_turn_id=userdata.turn_id,
                expires_at=now + PENDING_ACTION_TIMEOUT_SECONDS,
            )
            if action_type == "create_feature_flag":
                userdata.deterministic_reply = "What name should I use for the new feature flag?"
            else:
                verb = {
                    "enable_feature_flag": "enable",
                    "disable_feature_flag": "disable",
                    "update_feature_flag_value": "update",
                }.get(action_type, "update")
                options_hint = (
                    f" Available flags: {', '.join(feature_options)}."
                    if 0 < len(feature_options) <= 6
                    else ""
                )
                userdata.deterministic_reply = f"Which feature flag should I {verb}?{options_hint}"
            userdata.deterministic_reply_action = None
            logger.info("❓ Feature clarification requested (turn #%d, action=%s)", userdata.turn_id, action_type)
            return {"status": "clarification_required", "missing_field": "feature"}

        normalized_feature = (
            _normalize_flag_name(cleaned_feature)
            if action_type == "create_feature_flag"
            else _strip_feature_articles(_normalize_spoken_underscores(cleaned_feature))
        )
        if not normalized_feature:
            return self._reject_staging(
                userdata,
                "Please specify a valid feature flag name.",
                log_reason="empty normalized feature name",
            )

        # 3. Create feature flag (project-wide across all environments).
        if action_type == "create_feature_flag":
            env_names = ", ".join(e["name"] for e in project_envs if e.get("name")) or "all environments"
            extras: list[str] = []
            if default_enabled:
                extras.append("enabled by default")
            if cleaned_initial is not None:
                extras.append(f"value {cleaned_initial}")
            extra_clause = f" ({', '.join(extras)})" if extras else ""

            requested_change = f"create feature flag{extra_clause}"
            summary = f"{resolved_proj['name']} ({env_names}): create {normalized_feature}{extra_clause}"
            confirmation_prompt = (
                f"Confirm: create {normalized_feature}{extra_clause} in "
                f"{resolved_proj['name']} ({env_names})? Say yes or no."
            )
            pending = PendingAction(
                action_type="create_feature_flag",
                project_name=resolved_proj["name"],
                environment_name=f"all environments ({env_names})",
                feature_name=normalized_feature,
                requested_change=requested_change,
                summary=summary,
                confirmation_prompt=confirmation_prompt,
                params={
                    "name": normalized_feature,
                    "project": resolved_proj["id"],
                    "default_enabled": bool(default_enabled),
                    "initial_value": cleaned_initial,
                    "description": cleaned_desc,
                },
                staged_turn_id=userdata.turn_id,
                created_at=now,
                expires_at=now + PENDING_ACTION_TIMEOUT_SECONDS,
            )
            userdata.pending_action = pending
            userdata.deterministic_reply = pending.confirmation_prompt
            userdata.deterministic_reply_action = pending
            logger.info("📝 STAGED ACTION (turn #%d): %s", userdata.turn_id, pending.summary)
            return {"status": "staged"}

        # 4. Dynamic longest-match environment resolution (never guesses!).
        target_env: Optional[dict[str, Any]] = clarified_environment
        if target_env is None:
            mentioned_envs = _find_environments_in_text(effective_source, project_envs)

            if len(mentioned_envs) == 0:
                feature_info = await _inspect_flag_resolved(
                    client,
                    normalized_feature,
                    environment=None,
                    project_id=resolved_proj["id"],
                )
                canonical_feature = feature_info["name"]

                if not project_envs:
                    return self._reject_staging(
                        userdata,
                        f"No environments were found in project {resolved_proj['name']}.",
                        log_reason="no environments in project",
                    )

                userdata.pending_clarification = PendingClarification(
                    missing_field="environment",
                    action_type=action_type,
                    original_user_text=effective_source,
                    feature=canonical_feature,
                    environment=None,
                    value=cleaned_value,
                    project_id=resolved_proj["id"],
                    project_name=resolved_proj["name"],
                    environment_options=project_envs,
                    created_turn_id=userdata.turn_id,
                    expires_at=now + PENDING_ACTION_TIMEOUT_SECONDS,
                )
                env_list = ", ".join(str(e.get("name", "")) for e in project_envs if e.get("name"))
                action_phrase = {
                    "enable_feature_flag": f"enable {canonical_feature}",
                    "disable_feature_flag": f"disable {canonical_feature}",
                    "update_feature_flag_value": (
                        f"set {canonical_feature} to {cleaned_value}"
                        if cleaned_value is not None
                        else f"update {canonical_feature}"
                    ),
                }.get(action_type, f"update {canonical_feature}")
                userdata.deterministic_reply = (
                    f"Which environment should I use to {action_phrase}? Options: {env_list}."
                )
                userdata.deterministic_reply_action = None
                logger.info(
                    "❓ Environment clarification requested (turn #%d, action=%s, feature=%s)",
                    userdata.turn_id,
                    action_type,
                    canonical_feature,
                )
                return {"status": "clarification_required", "missing_field": "environment"}

            if len(mentioned_envs) > 1:
                env_list = ", ".join(str(e.get("name", "")) for e in mentioned_envs if e.get("name"))
                return self._reject_staging(
                    userdata,
                    f"You mentioned multiple environments ({env_list}). Please specify one environment.",
                    log_reason=f"genuinely ambiguous multiple environments: {env_list}",
                )

            user_env = mentioned_envs[0]
            if cleaned_env is not None:
                llm_matches = _find_environments_in_text(cleaned_env, project_envs)
                if len(llm_matches) == 1 and llm_matches[0].get("id") != user_env.get("id"):
                    llm_env_name = str(llm_matches[0].get("name", ""))
                    user_env_name = str(user_env.get("name", ""))
                    if _is_overlapping_shorter_env_name(llm_env_name, user_env_name):
                        logger.info(
                            "🔧 Corrected LLM truncated environment '%s' -> '%s'.",
                            llm_env_name,
                            user_env_name,
                        )
                    else:
                        return self._reject_staging(
                            userdata,
                            f"Environment '{cleaned_env}' did not match your request for {user_env_name}. Please restate your command.",
                            log_reason=f"LLM env={llm_env_name!r} contradicts user env={user_env_name!r}",
                        )

            target_env = user_env

        # 5. Inspect live feature state using dynamic Flagsmith feature name matching.
        info = await _inspect_flag_resolved(
            client,
            normalized_feature,
            environment=target_env["id"],
            project_id=resolved_proj["id"],
        )
        env_state = info["environments"][0]

        # 6. Missing remote configuration value clarification.
        if action_type == "update_feature_flag_value" and cleaned_value is None:
            userdata.pending_clarification = PendingClarification(
                missing_field="value",
                action_type=action_type,
                original_user_text=effective_source,
                feature=info["name"],
                environment=env_state["environment_name"],
                value=None,
                project_id=info["project_id"],
                project_name=info["project_name"],
                environment_options=[target_env],
                created_turn_id=userdata.turn_id,
                expires_at=now + PENDING_ACTION_TIMEOUT_SECONDS,
            )
            userdata.deterministic_reply = (
                f"What value should I set for {info['name']} in {env_state['environment_name']}?"
            )
            userdata.deterministic_reply_action = None
            logger.info(
                "❓ Value clarification requested (turn #%d, feature=%s, env=%s)",
                userdata.turn_id,
                info["name"],
                env_state["environment_name"],
            )
            return {"status": "clarification_required", "missing_field": "value"}

        # Re-verify canonical feature and value when not supplied via clarification.
        resolved_ok, resolved_reason = _has_explicit_write_intent(
            effective_source,
            action_type,
            feature=None if clarified_feature is not None else info["name"],
            environment=None,
            value=(
                None
                if clarified_value is not None or action_type != "update_feature_flag_value"
                else cleaned_value
            ),
        )
        if not resolved_ok:
            return self._reject_staging(
                userdata,
                f"I cannot stage that change: {resolved_reason}",
                log_reason=f"resolved target mismatch: {resolved_reason}",
            )

        if action_type == "enable_feature_flag":
            if env_state["enabled"] is True:
                userdata.deterministic_reply = (
                    f"{info['name']} is already enabled in {env_state['environment_name']} "
                    f"({info['project_name']})."
                )
                userdata.deterministic_reply_action = None
                return {"status": "no_change_needed"}

            requested_change = "enable"
            summary = f"{info['project_name']} / {env_state['environment_name']}: enable {info['name']}"
            confirmation_prompt = (
                f"Confirm: enable {info['name']} in {env_state['environment_name']} "
                f"({info['project_name']})? Say yes or no."
            )
            params = {
                "feature": info["feature_id"],
                "environment": env_state["environment_id"],
                "project": info["project_id"],
            }
        elif action_type == "disable_feature_flag":
            if env_state["enabled"] is False:
                userdata.deterministic_reply = (
                    f"{info['name']} is already disabled in {env_state['environment_name']} "
                    f"({info['project_name']})."
                )
                userdata.deterministic_reply_action = None
                return {"status": "no_change_needed"}

            requested_change = "disable"
            summary = f"{info['project_name']} / {env_state['environment_name']}: disable {info['name']}"
            confirmation_prompt = (
                f"Confirm: disable {info['name']} in {env_state['environment_name']} "
                f"({info['project_name']})? Say yes or no."
            )
            params = {
                "feature": info["feature_id"],
                "environment": env_state["environment_id"],
                "project": info["project_id"],
            }
        elif action_type == "update_feature_flag_value":
            assert cleaned_value is not None
            requested_change = f"set value to {cleaned_value}"
            summary = (
                f"{info['project_name']} / {env_state['environment_name']}: "
                f"set {info['name']} to {cleaned_value}"
            )
            confirmation_prompt = (
                f"Confirm: set {info['name']} to {cleaned_value} in "
                f"{env_state['environment_name']} ({info['project_name']})? Say yes or no."
            )
            params = {
                "feature": info["feature_id"],
                "value": cleaned_value,
                "environment": env_state["environment_id"],
                "project": info["project_id"],
            }
        else:
            return self._reject_staging(
                userdata,
                f"Unsupported action type: {action_type}.",
                log_reason=f"unknown action_type={action_type}",
            )

        pending = PendingAction(
            action_type=action_type,
            project_name=info["project_name"],
            environment_name=env_state["environment_name"],
            feature_name=info["name"],
            requested_change=requested_change,
            summary=summary,
            confirmation_prompt=confirmation_prompt,
            params=params,
            staged_turn_id=userdata.turn_id,
            created_at=now,
            expires_at=now + PENDING_ACTION_TIMEOUT_SECONDS,
        )
        userdata.pending_action = pending
        userdata.deterministic_reply = pending.confirmation_prompt
        userdata.deterministic_reply_action = pending
        logger.info("📝 STAGED ACTION (turn #%d): %s", userdata.turn_id, pending.summary)
        return {"status": "staged"}

    async def _execute_confirmed_action(
        self,
        userdata: VoiceFlagsSessionData,
        pending: PendingAction,
    ) -> str:
        """
        Execute a validated PendingAction via FlagsmithClient and report success
        ONLY when the API operation succeeds AND read-back verification confirms it.
        """
        pending.executed = True
        userdata.pending_action = None
        userdata.last_confirmed_turn_id = userdata.turn_id

        try:
            client = _get_client(userdata)
            action = pending.action_type
            params = pending.params

            logger.info(
                "✅ EXECUTING CONFIRMED ACTION (turn #%d, user=%r): %s",
                userdata.turn_id,
                userdata.last_committed_user_text,
                pending.summary,
            )

            if action == "create_feature_flag":
                result = await asyncio.to_thread(
                    client.create_feature_flag,
                    name=params["name"],
                    project=params["project"],
                    default_enabled=params["default_enabled"],
                    initial_value=params["initial_value"],
                    description=params["description"],
                )
                if (
                    not isinstance(result, dict)
                    or result.get("verified") is not True
                    or result.get("name") != params["name"]
                ):
                    return (
                        f"Could not verify creation of {params['name']} in Flagsmith. "
                        "Please check the Flagsmith dashboard."
                    )
                return f"Done. Created {result['name']} in {result['project_name']}."

            if action == "enable_feature_flag":
                result = await asyncio.to_thread(
                    client.enable_feature_flag,
                    feature=params["feature"],
                    environment=params["environment"],
                    project=params["project"],
                )
                if (
                    not isinstance(result, dict)
                    or result.get("verified") is not True
                    or result.get("enabled") is not True
                ):
                    return (
                        f"Could not verify that {pending.feature_name} was enabled in "
                        f"{pending.environment_name}."
                    )
                return (
                    f"Done. {result['name']} is now enabled in "
                    f"{result['environment_name']} ({result['project_name']})."
                )

            if action == "disable_feature_flag":
                result = await asyncio.to_thread(
                    client.disable_feature_flag,
                    feature=params["feature"],
                    environment=params["environment"],
                    project=params["project"],
                )
                if (
                    not isinstance(result, dict)
                    or result.get("verified") is not True
                    or result.get("enabled") is not False
                ):
                    return (
                        f"Could not verify that {pending.feature_name} was disabled in "
                        f"{pending.environment_name}."
                    )
                return (
                    f"Done. {result['name']} is now disabled in "
                    f"{result['environment_name']} ({result['project_name']})."
                )

            if action == "update_feature_flag_value":
                result = await asyncio.to_thread(
                    client.update_feature_flag_value,
                    feature=params["feature"],
                    value=params["value"],
                    environment=params["environment"],
                    project=params["project"],
                )
                verified_value = result.get("value") if isinstance(result, dict) else None
                if (
                    not isinstance(result, dict)
                    or result.get("verified") is not True
                    or not FlagsmithClient._values_match(verified_value, params["value"])
                ):
                    return (
                        f"Could not verify that {pending.feature_name} was updated to "
                        f"{params['value']} in {pending.environment_name}."
                    )
                return (
                    f"Done. {result['name']} is now set to {verified_value} in "
                    f"{result['environment_name']} ({result['project_name']})."
                )

            return f"Could not execute unknown action type {action}."
        except (FlagsmithAPIError, Exception) as exc:
            safe_err = _sanitize_error(exc)
            logger.error("Confirmed action failed (%s): %s", pending.summary, safe_err)
            return f"Flagsmith could not apply the change: {safe_err}"

    async def _handle_deterministic_turn(self) -> Optional[tuple[str, Optional[PendingAction]]]:
        """
        Handle tool-prepared replies, multi-turn clarifications (project, feature,
        environment, value), confirmations, cancellations, ambiguous replies,
        expirations, and standalone confirm/cancel without extra Groq calls.
        """
        async with self._session_data.action_lock:
            userdata = self._session_data

            # 1. Deliver any deterministic reply queued by a tool on this turn.
            if userdata.deterministic_reply is not None:
                reply = userdata.deterministic_reply
                action_to_verify = userdata.deterministic_reply_action
                userdata.deterministic_reply = None
                userdata.deterministic_reply_action = None
                return reply, action_to_verify

            user_text = userdata.last_committed_user_text

            # 2. Handle an active structured clarification from a previous turn.
            clarification = userdata.pending_clarification
            if clarification is not None and clarification.created_turn_id < userdata.turn_id:
                if clarification.is_expired():
                    userdata.pending_clarification = None
                    if (
                        _classify_confirmation(user_text) in ("affirmative", "negative", "ambiguous")
                        or _strip_clarification_fillers(user_text) is not None
                    ):
                        return (
                            f"That incomplete command expired after {int(PENDING_ACTION_TIMEOUT_SECONDS)} "
                            "seconds. Please restate your command."
                        ), None
                else:
                    if _classify_confirmation(user_text) == "negative":
                        userdata.pending_clarification = None
                        return "Cancelled. No changes were made.", None

                    clarified_proj = (
                        {"id": clarification.project_id, "name": clarification.project_name}
                        if clarification.project_id is not None and clarification.project_name
                        else None
                    )
                    clarified_env_existing = None
                    if clarification.environment and clarification.environment_options:
                        for env_opt in clarification.environment_options:
                            if str(env_opt.get("name", "")).lower() == clarification.environment.lower():
                                clarified_env_existing = env_opt
                                break

                    if clarification.missing_field == "project":
                        matched_proj, status = _match_project_from_clarification(
                            user_text,
                            clarification.project_options,
                        )
                        if status == "matched" and matched_proj is not None:
                            userdata.pending_clarification = None
                            try:
                                outcome = await self._stage_action(
                                    userdata,
                                    action_type=clarification.action_type,
                                    source_user_text=clarification.original_user_text,
                                    feature=clarification.feature,
                                    environment=clarification.environment,
                                    value=clarification.value,
                                    default_enabled=clarification.default_enabled,
                                    initial_value=clarification.initial_value,
                                    description=clarification.description,
                                    clarified_project=matched_proj,
                                    clarified_feature=clarification.feature,
                                    clarified_value=clarification.value,
                                )
                            except (FlagsmithAPIError, Exception) as exc:
                                return f"Could not stage that change: {_sanitize_error(exc)}", None

                            if userdata.deterministic_reply is not None:
                                reply = userdata.deterministic_reply
                                action_to_verify = userdata.deterministic_reply_action
                                userdata.deterministic_reply = None
                                userdata.deterministic_reply_action = None
                                return reply, action_to_verify
                            return outcome.get("error", "Could not stage that modification."), None

                        if status in ("default_vague", "ambiguous", "unknown_short"):
                            proj_names = ", ".join(
                                str(p.get("name", p.get("id")))
                                for p in clarification.project_options
                            )
                            return f"Please say one project name: {proj_names}, or say cancel.", None

                        userdata.pending_clarification = None

                    elif clarification.missing_field == "feature":
                        candidate_feature, status = _extract_feature_from_clarification(
                            user_text,
                            is_create=(clarification.action_type == "create_feature_flag"),
                        )
                        if status == "matched" and candidate_feature:
                            userdata.pending_clarification = None
                            try:
                                outcome = await self._stage_action(
                                    userdata,
                                    action_type=clarification.action_type,
                                    source_user_text=clarification.original_user_text,
                                    feature=candidate_feature,
                                    environment=clarification.environment,
                                    value=clarification.value,
                                    default_enabled=clarification.default_enabled,
                                    initial_value=clarification.initial_value,
                                    description=clarification.description,
                                    clarified_project=clarified_proj,
                                    clarified_feature=candidate_feature,
                                    clarified_environment=clarified_env_existing,
                                    clarified_value=clarification.value,
                                )
                            except (FlagsmithAPIError, Exception) as exc:
                                return _sanitize_error(exc), None

                            if userdata.deterministic_reply is not None:
                                reply = userdata.deterministic_reply
                                action_to_verify = userdata.deterministic_reply_action
                                userdata.deterministic_reply = None
                                userdata.deterministic_reply_action = None
                                return reply, action_to_verify
                            return outcome.get("error", "Could not stage that modification."), None

                        if status == "unknown_short":
                            return "Please say the feature flag name, or say cancel.", None

                        userdata.pending_clarification = None

                    elif clarification.missing_field == "environment":
                        matched_env, status = _match_environment_from_clarification(
                            user_text,
                            clarification.environment_options,
                        )
                        if status == "matched" and matched_env is not None:
                            userdata.pending_clarification = None
                            try:
                                outcome = await self._stage_action(
                                    userdata,
                                    action_type=clarification.action_type,
                                    source_user_text=clarification.original_user_text,
                                    feature=clarification.feature,
                                    environment=matched_env["name"],
                                    value=clarification.value,
                                    default_enabled=clarification.default_enabled,
                                    initial_value=clarification.initial_value,
                                    description=clarification.description,
                                    clarified_project=clarified_proj,
                                    clarified_feature=clarification.feature,
                                    clarified_environment=matched_env,
                                    clarified_value=clarification.value,
                                )
                            except (FlagsmithAPIError, Exception) as exc:
                                return f"Could not stage that change: {_sanitize_error(exc)}", None

                            if userdata.deterministic_reply is not None:
                                reply = userdata.deterministic_reply
                                action_to_verify = userdata.deterministic_reply_action
                                userdata.deterministic_reply = None
                                userdata.deterministic_reply_action = None
                                return reply, action_to_verify
                            return outcome.get("error", "Could not stage that modification."), None

                        if status in ("ambiguous", "unknown_short"):
                            env_names = ", ".join(
                                str(e.get("name", ""))
                                for e in clarification.environment_options
                                if e.get("name")
                            )
                            return f"Please choose one environment: {env_names}, or say cancel.", None

                        userdata.pending_clarification = None

                    elif clarification.missing_field == "value":
                        extracted_val, status = _extract_value_from_clarification(user_text)
                        if status == "matched" and extracted_val is not None:
                            userdata.pending_clarification = None
                            try:
                                outcome = await self._stage_action(
                                    userdata,
                                    action_type=clarification.action_type,
                                    source_user_text=clarification.original_user_text,
                                    feature=clarification.feature,
                                    environment=clarification.environment,
                                    value=extracted_val,
                                    clarified_project=clarified_proj,
                                    clarified_feature=clarification.feature,
                                    clarified_environment=clarified_env_existing,
                                    clarified_value=extracted_val,
                                )
                            except (FlagsmithAPIError, Exception) as exc:
                                return f"Could not stage that change: {_sanitize_error(exc)}", None

                            if userdata.deterministic_reply is not None:
                                reply = userdata.deterministic_reply
                                action_to_verify = userdata.deterministic_reply_action
                                userdata.deterministic_reply = None
                                userdata.deterministic_reply_action = None
                                return reply, action_to_verify
                            return outcome.get("error", "Could not stage that modification."), None

                        if status == "unknown_short":
                            return "Please say the value you want to set, or say cancel.", None

                        userdata.pending_clarification = None

            # 3. Handle an active PendingAction from a previous turn.
            pending = userdata.pending_action
            if pending is not None and not pending.executed:
                if pending.is_expired():
                    logger.info(
                        "⏱️ Pending action expired after %.0fs; clearing: %s",
                        PENDING_ACTION_TIMEOUT_SECONDS,
                        pending.summary,
                    )
                    userdata.pending_action = None
                    if _classify_confirmation(user_text) in ("affirmative", "negative", "ambiguous"):
                        return (
                            f"The pending change expired after {int(PENDING_ACTION_TIMEOUT_SECONDS)} "
                            "seconds and was cancelled. Please restate your command."
                        ), None
                    return None

                if userdata.turn_id <= pending.staged_turn_id:
                    return None

                classification = _classify_confirmation(user_text)

                if classification == "negative":
                    logger.info("🚫 CANCELLED ACTION (turn #%d): %s", userdata.turn_id, pending.summary)
                    userdata.pending_action = None
                    return f"Cancelled. No changes were made to {pending.feature_name}.", None

                if classification == "ambiguous":
                    logger.info("🛡️ Ambiguous confirmation (%r) for: %s", user_text, pending.summary)
                    return f"Please say yes to confirm or no to cancel: {pending.summary}.", None

                if classification == "affirmative":
                    if not pending.presented_to_user:
                        logger.warning(
                            "🛡️ Confirmation blocked because prompt was interrupted/incomplete: %s",
                            pending.summary,
                        )
                        pending.staged_turn_id = userdata.turn_id
                        return f"Repeating confirmation. {pending.confirmation_prompt}", pending

                    if userdata.turn_id == userdata.last_confirmed_turn_id:
                        return "That confirmation was already processed.", None

                    spoken_result = await self._execute_confirmed_action(userdata, pending)
                    return spoken_result, None

                logger.info(
                    "🧹 Cleared stale pending action (new_request=%r) on turn #%d: %s",
                    user_text,
                    userdata.turn_id,
                    pending.summary,
                )
                userdata.pending_action = None
                return None

            # 4. Standalone confirmation or cancellation when nothing is pending.
            if userdata.pending_action is None and userdata.pending_clarification is None:
                if _classify_confirmation(user_text) == "affirmative":
                    return "There is no pending change to confirm.", None
                if _is_standalone_cancel(user_text):
                    return "There is no pending change to cancel.", None

            return None

    # ------------------------------------------------------------------
    # Read-Only Flagsmith Tools (Dynamic Environment & Feature Resolution)
    # ------------------------------------------------------------------

    @function_tool()
    async def list_organisations(
        self,
        context: RunContext[VoiceFlagsSessionData],
    ) -> dict[str, Any]:
        """Read-only: list Flagsmith organisations."""
        try:
            client = _get_client(context.userdata)
            orgs = await asyncio.to_thread(client.list_organisations)
            return {
                "status": "ok",
                "organisations": [{"id": o.get("id"), "name": o.get("name")} for o in orgs],
            }
        except (FlagsmithAPIError, Exception) as exc:
            return {"status": "error", "error": _sanitize_error(exc)}

    @function_tool()
    async def list_projects(
        self,
        context: RunContext[VoiceFlagsSessionData],
        organisation: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Read-only: list Flagsmith projects.

        Args:
            organisation: Organisation name or null if unspecified.
        """
        try:
            client = _get_client(context.userdata)
            cleaned_org = _clean_optional_str(organisation)
            if cleaned_org is None:
                projects = await _get_projects_cached(client, context.userdata, force_refresh=True)
            else:
                projects = await asyncio.to_thread(
                    client.list_projects,
                    organisation=cleaned_org,
                )
            return {
                "status": "ok",
                "projects": [{"id": p.get("id"), "name": p.get("name")} for p in projects],
            }
        except (FlagsmithAPIError, Exception) as exc:
            return {"status": "error", "error": _sanitize_error(exc)}

    @function_tool()
    async def list_environments(
        self,
        context: RunContext[VoiceFlagsSessionData],
        project: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Read-only: list environments for one or all projects.

        Args:
            project: Project name or null to list environments across all projects.
        """
        try:
            client = _get_client(context.userdata)
            cleaned_proj = _clean_optional_str(project)

            if cleaned_proj is not None:
                resolved_proj, all_projects = await _resolve_project_auto(
                    client,
                    context.userdata,
                    cleaned_proj,
                )
                target_projects = [resolved_proj] if resolved_proj else all_projects
            else:
                target_projects = await _get_projects_cached(client, context.userdata)

            safe_envs: list[dict[str, Any]] = []
            seen_ids: set[Any] = set()
            for proj in target_projects:
                envs = await asyncio.to_thread(
                    client.list_environments,
                    project=proj["id"],
                )
                for env in envs:
                    env_id = env.get("id")
                    if env_id in seen_ids:
                        continue
                    seen_ids.add(env_id)
                    safe_envs.append({"name": env.get("name"), "project": proj.get("name")})

            return {"status": "ok", "environments": safe_envs}
        except (FlagsmithAPIError, Exception) as exc:
            return {"status": "error", "error": _sanitize_error(exc)}

    @function_tool()
    async def list_feature_flags(
        self,
        context: RunContext[VoiceFlagsSessionData],
        environment: str,
        project: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Read-only: list all feature flags in an environment.

        Args:
            environment: Full environment name (e.g. DataFlow Development or Production).
            project: Project name or null if unspecified.
        """
        try:
            client = _get_client(context.userdata)
            proj, all_projects = await _resolve_project_auto(client, context.userdata, project)
            if proj is None:
                return {"status": "clarification_needed", "projects": [p["name"] for p in all_projects]}

            project_envs = await asyncio.to_thread(client.list_environments, project=proj["id"])
            resolved_env = _resolve_environment_argument(
                environment,
                project_envs,
                user_text=context.userdata.last_committed_user_text,
            )

            flags = await asyncio.to_thread(
                client.list_feature_flags,
                environment=resolved_env["id"],
                project=proj["id"],
            )
            safe_flags = [
                {"name": f["name"], "enabled": f["enabled"], "value": f["value"]}
                for f in flags
                if not f.get("is_archived")
            ]
            return {
                "status": "ok",
                "project": proj["name"],
                "environment": resolved_env["name"],
                "flags": safe_flags,
            }
        except (FlagsmithAPIError, Exception) as exc:
            return {"status": "error", "error": _sanitize_error(exc)}

    @function_tool()
    async def inspect_feature_flag(
        self,
        context: RunContext[VoiceFlagsSessionData],
        feature: str,
        environment: Optional[str] = None,
        project: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Read-only: inspect one feature flag across one or all environments.

        Args:
            feature: Feature flag name.
            environment: Full environment name or null to check all environments.
            project: Project name or null if unspecified.
        """
        try:
            client = _get_client(context.userdata)
            proj, all_projects = await _resolve_project_auto(client, context.userdata, project)
            if proj is None:
                return {"status": "clarification_needed", "projects": [p["name"] for p in all_projects]}

            resolved_env_id: Optional[int] = None
            cleaned_env = _clean_optional_str(environment)
            if cleaned_env is not None:
                project_envs = await asyncio.to_thread(client.list_environments, project=proj["id"])
                resolved_env = _resolve_environment_argument(
                    cleaned_env,
                    project_envs,
                    user_text=context.userdata.last_committed_user_text,
                )
                resolved_env_id = resolved_env["id"]

            info = await _inspect_flag_resolved(
                client,
                feature,
                environment=resolved_env_id,
                project_id=proj["id"],
            )
            return {
                "status": "ok",
                "project": info["project_name"],
                "name": info["name"],
                "environments": [
                    {
                        "environment": env["environment_name"],
                        "enabled": env["enabled"],
                        "value": env["value"],
                    }
                    for env in info["environments"]
                ],
            }
        except (FlagsmithAPIError, Exception) as exc:
            return {"status": "error", "error": _sanitize_error(exc)}

    @function_tool()
    async def compare_environments(
        self,
        context: RunContext[VoiceFlagsSessionData],
        environment_a: str,
        environment_b: str,
        project: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Read-only: compare feature flags between two environments.

        Args:
            environment_a: First environment name.
            environment_b: Second environment name.
            project: Project name or null if unspecified.
        """
        try:
            client = _get_client(context.userdata)
            proj, all_projects = await _resolve_project_auto(client, context.userdata, project)
            if proj is None:
                return {"status": "clarification_needed", "projects": [p["name"] for p in all_projects]}

            project_envs = await asyncio.to_thread(client.list_environments, project=proj["id"])
            resolved_a = _resolve_environment_argument(environment_a, project_envs)
            resolved_b = _resolve_environment_argument(environment_b, project_envs)

            comparison = await asyncio.to_thread(
                client.compare_environments,
                environment_a=resolved_a["id"],
                environment_b=resolved_b["id"],
                project=proj["id"],
            )
            return {
                "status": "ok",
                "project": comparison["project_name"],
                "environment_a": comparison["environment_a"],
                "environment_b": comparison["environment_b"],
                "total_flags": comparison["total_flags"],
                "differences": comparison["differences"],
                "matching_count": len(comparison["matching"]),
            }
        except (FlagsmithAPIError, Exception) as exc:
            return {"status": "error", "error": _sanitize_error(exc)}

    # ------------------------------------------------------------------
    # Write Staging Tools (Pass null for Missing Fields; Never Guess)
    # ------------------------------------------------------------------

    @function_tool()
    async def request_create_feature_flag(
        self,
        context: RunContext[VoiceFlagsSessionData],
        name: Optional[str] = None,
        default_enabled: Optional[bool] = None,
        initial_value: Optional[str] = None,
        description: Optional[str] = None,
        project: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Stage creating a new feature flag (explicit user request only).

        Args:
            name: Feature flag name or null if unspecified.
            default_enabled: Initial enabled boolean or null (defaults to false).
            initial_value: Initial string value or null if unspecified.
            description: Short description or null if unspecified.
            project: Project name or null if unspecified.
        """
        async with context.userdata.action_lock:
            try:
                return await self._stage_action(
                    context.userdata,
                    action_type="create_feature_flag",
                    source_user_text=context.userdata.last_committed_user_text,
                    feature=name,
                    default_enabled=bool(default_enabled) if default_enabled is not None else False,
                    initial_value=initial_value,
                    description=description or "",
                    project=project,
                )
            except (FlagsmithAPIError, Exception) as exc:
                return self._reject_staging(
                    context.userdata,
                    _sanitize_error(exc),
                    log_reason=f"create_feature_flag error: {_sanitize_error(exc)}",
                )

    @function_tool()
    async def request_enable_feature_flag(
        self,
        context: RunContext[VoiceFlagsSessionData],
        feature: Optional[str] = None,
        environment: Optional[str] = None,
        project: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Stage enabling a feature flag in an environment (explicit user request only).

        Args:
            feature: Feature flag name or null if unspecified.
            environment: Full environment name or null if unspecified (never guess).
            project: Project name or null if unspecified.
        """
        async with context.userdata.action_lock:
            try:
                return await self._stage_action(
                    context.userdata,
                    action_type="enable_feature_flag",
                    source_user_text=context.userdata.last_committed_user_text,
                    feature=feature,
                    environment=environment,
                    project=project,
                )
            except (FlagsmithAPIError, Exception) as exc:
                return self._reject_staging(
                    context.userdata,
                    _sanitize_error(exc),
                    log_reason=f"enable_feature_flag error: {_sanitize_error(exc)}",
                )

    @function_tool()
    async def request_disable_feature_flag(
        self,
        context: RunContext[VoiceFlagsSessionData],
        feature: Optional[str] = None,
        environment: Optional[str] = None,
        project: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Stage disabling a feature flag in an environment (explicit user request only).

        Args:
            feature: Feature flag name or null if unspecified.
            environment: Full environment name or null if unspecified (never guess).
            project: Project name or null if unspecified.
        """
        async with context.userdata.action_lock:
            try:
                return await self._stage_action(
                    context.userdata,
                    action_type="disable_feature_flag",
                    source_user_text=context.userdata.last_committed_user_text,
                    feature=feature,
                    environment=environment,
                    project=project,
                )
            except (FlagsmithAPIError, Exception) as exc:
                return self._reject_staging(
                    context.userdata,
                    _sanitize_error(exc),
                    log_reason=f"disable_feature_flag error: {_sanitize_error(exc)}",
                )

    @function_tool()
    async def request_update_feature_flag_value(
        self,
        context: RunContext[VoiceFlagsSessionData],
        feature: Optional[str] = None,
        value: Optional[str] = None,
        environment: Optional[str] = None,
        project: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Stage updating a feature flag's remote configuration value (explicit user request only).

        Args:
            feature: Feature flag name or null if unspecified.
            value: New value or null if unspecified (never guess).
            environment: Full environment name or null if unspecified (never guess).
            project: Project name or null if unspecified.
        """
        async with context.userdata.action_lock:
            try:
                return await self._stage_action(
                    context.userdata,
                    action_type="update_feature_flag_value",
                    source_user_text=context.userdata.last_committed_user_text,
                    feature=feature,
                    value=value,
                    environment=environment,
                    project=project,
                )
            except (FlagsmithAPIError, Exception) as exc:
                return self._reject_staging(
                    context.userdata,
                    _sanitize_error(exc),
                    log_reason=f"update_feature_flag_value error: {_sanitize_error(exc)}",
                )

    # ------------------------------------------------------------------
    # LLM Node: Consistent Tool Set, Deterministic Fast-Path & 429 Handling
    # ------------------------------------------------------------------

    async def llm_node(
        self,
        chat_ctx: llm.ChatContext,
        tools: list[llm.FunctionTool],
        model_settings,
    ):
        if self._session_data.turn_is_echo:
            self._session_data.turn_is_echo = False
            return

        deterministic = await self._handle_deterministic_turn()
        if deterministic is not None:
            reply_text, pending_to_verify = deterministic
            if pending_to_verify is not None:
                self._attach_confirmation_delivery_verification(pending_to_verify)
            yield reply_text
            return

        userdata = self._session_data

        now = time.monotonic()
        if now < userdata.rate_limit_until:
            wait_secs = max(1, int(round(userdata.rate_limit_until - now)))
            logger.warning("⏳ Skipping Groq call during active 429 cooldown (%ds remaining)", wait_secs)
            yield (
                f"The language model is temporarily rate limited. "
                f"Please try again in about {wait_secs} seconds."
            )
            return

        # Keep all registered tools consistently available so the LLM never
        # refuses valid write requests or trips on missing tool schemas;
        # Python-level guards inside request_* strictly block unrequested writes.
        active_tools = [] if userdata.rejected_staging_turn_id == userdata.turn_id else tools
        allowed_names = {_tool_name(t) for t in active_tools}
        trimmed_ctx = _trim_chat_context(chat_ctx, allowed_tool_names=allowed_names)

        for attempt in range(2):
            yielded_any = False
            try:
                async for chunk in Agent.default.llm_node(
                    self,
                    trimmed_ctx,
                    active_tools,
                    model_settings,
                ):
                    yielded_any = True
                    yield chunk
                return
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                category, delay = _classify_llm_error(exc)
                safe_err = _sanitize_error(exc)

                if category == "rate_limit" and delay is not None:
                    userdata.rate_limit_until = time.monotonic() + delay
                    logger.warning(
                        "⚠️ Groq HTTP 429 rate limit (attempt %d, retry_in=%.2fs): %s",
                        attempt + 1,
                        delay,
                        safe_err,
                    )
                    if attempt == 0 and not yielded_any and delay <= MAX_INLINE_RATE_LIMIT_RETRY_SECONDS:
                        await asyncio.sleep(delay + 0.15)
                        continue
                    if not yielded_any:
                        wait_secs = max(1, int(round(delay)))
                        yield (
                            f"The language model is temporarily rate limited. "
                            f"Please try again in about {wait_secs} seconds."
                        )
                    return

                if category == "tool_validation":
                    logger.warning("⚠️ Tool schema/validation error (no retry): %s", safe_err)
                    if not yielded_any:
                        yield (
                            "I could not match that to a valid Flagsmith tool call. "
                            "Please restate the flag and environment."
                        )
                    return

                if category == "network":
                    logger.error("⚠️ Network error contacting LLM: %s", safe_err)
                    if not yielded_any:
                        yield "I had a network issue reaching the language model. Please try again."
                    return

                if category == "provider_outage":
                    logger.error("⚠️ LLM provider outage: %s", safe_err)
                    if not yielded_any:
                        yield "The language model provider is temporarily unavailable. Please try again shortly."
                    return

                logger.error("Unexpected LLM error: %s", safe_err)
                if not yielded_any:
                    yield "Something went wrong while processing your request. Please try again."
                return

    # ------------------------------------------------------------------
    # TTS Node (Deduplicated Sentences + Playback Tracking + Rime HTTP)
    # ------------------------------------------------------------------

    async def tts_node(
        self,
        text: AsyncIterable[str],
        model_settings,
    ):
        self._last_tts_completed_cleanly = False
        self._session_data.assistant_speaking = True
        yielded_any_frame = False
        last_emitted_norm = ""

        async def cleaned_text_stream() -> AsyncIterable[str]:
            nonlocal last_emitted_norm
            buffer = ""

            def _prepare_sentence(raw_sentence: str) -> Optional[tuple[str, str]]:
                nonlocal last_emitted_norm
                ui_text = _collapse_repeated_clauses(_clean_for_ui(raw_sentence))
                tts_text = _collapse_repeated_clauses(_clean_for_tts(raw_sentence))
                if not tts_text:
                    return None
                norm = _normalize_for_target_match(tts_text)
                if not norm or norm == last_emitted_norm:
                    logger.debug("Dropped duplicate consecutive sentence: %r", ui_text)
                    return None
                last_emitted_norm = norm
                return ui_text, tts_text

            async for chunk in text:
                buffer += chunk
                while True:
                    match = _SENTENCE_BOUNDARY_RE.search(buffer)
                    if not match:
                        break
                    idx = match.end()
                    raw_sentence = buffer[:idx]
                    buffer = buffer[idx:]
                    prepared = _prepare_sentence(raw_sentence)
                    if prepared is None:
                        continue
                    ui_text, tts_text = prepared
                    _record_assistant_utterance(self._session_data, ui_text)
                    logger.info("🤖 ASSISTANT: %s", ui_text)
                    if self._on_assistant_sentence:
                        self._on_assistant_sentence(ui_text)
                    yield tts_text + " "

            if buffer.strip():
                prepared = _prepare_sentence(buffer)
                if prepared is not None:
                    ui_text, tts_text = prepared
                    _record_assistant_utterance(self._session_data, ui_text)
                    logger.info("🤖 ASSISTANT: %s", ui_text)
                    if self._on_assistant_sentence:
                        self._on_assistant_sentence(ui_text)
                    yield tts_text

        tts_stream = Agent.default.tts_node(
            self,
            cleaned_text_stream(),
            model_settings,
        )
        try:
            async for audio_frame in tts_stream:
                yielded_any_frame = True
                yield audio_frame
            self._last_tts_completed_cleanly = yielded_any_frame

            current_session = self._safe_session()
            pending = self._pending_speech_to_verify
            if (
                pending is not None
                and yielded_any_frame
                and not self._is_closing()
                and (current_session is None or getattr(current_session, "current_speech", None) is None)
            ):
                now = time.monotonic()
                if (
                    self._session_data.pending_action is pending
                    and not pending.executed
                    and not pending.is_expired(now)
                ):
                    pending.presented_to_user = True
                    pending.presented_at = now
                    pending.expires_at = now + PENDING_ACTION_TIMEOUT_SECONDS
                self._pending_speech_to_verify = None
        finally:
            try:
                await tts_stream.aclose()
            except Exception:
                pass

            current_session = self._safe_session()
            speech_handle = getattr(current_session, "current_speech", None) if current_session else None
            if speech_handle is not None and hasattr(speech_handle, "add_done_callback"):
                def _mark_playback_done(_handle: Any) -> None:
                    self._session_data.assistant_speaking = False
                    self._session_data.assistant_speech_ended_at = time.monotonic()

                speech_handle.add_done_callback(_mark_playback_done)
            else:
                self._session_data.assistant_speaking = False
                self._session_data.assistant_speech_ended_at = time.monotonic()


# ------------------------------------------------------------------------------
# Environment Validation
# ------------------------------------------------------------------------------

def _warn_missing_env() -> None:
    required = [
        "LIVEKIT_URL",
        "LIVEKIT_API_KEY",
        "LIVEKIT_API_SECRET",
        "DEEPGRAM_API_KEY",
        "GROQ_API_KEY",
        "RIME_API_KEY",
        "FLAGSMITH_API_URL",
        "FLAGSMITH_API_TOKEN",
    ]
    missing = [
        key for key in required
        if not os.getenv(key, "").strip() or os.getenv(key, "").startswith("your_")
    ]
    if missing:
        logger.warning(
            "Missing or placeholder environment variables in .env: %s",
            ", ".join(missing),
        )


# ------------------------------------------------------------------------------
# LiveKit Worker Entrypoint
# ------------------------------------------------------------------------------

async def entrypoint(ctx: agents.JobContext):
    _warn_missing_env()
    logger.info("Connecting to room: %s", ctx.room.name)

    half_duplex = _env_bool("VOICEFLAGS_HALF_DUPLEX", True)
    echo_cooldown = _env_float("VOICEFLAGS_ECHO_COOLDOWN_SECONDS", 0.35)
    logger.info(
        "Audio duplex mode: %s (echo_cooldown=%.2fs)",
        "half-duplex" if half_duplex else "full-duplex",
        echo_cooldown,
    )

    session_data = VoiceFlagsSessionData(
        half_duplex=half_duplex,
        echo_cooldown_seconds=echo_cooldown,
    )
    try:
        session_data.client = FlagsmithClient()
    except FlagsmithAPIError as exc:
        session_data.client_init_error = _sanitize_error(exc)
        logger.error(
            "FlagsmithClient initialization failed: %s",
            session_data.client_init_error,
        )

    if session_data.client is not None:
        try:
            projects = await _get_projects_cached(session_data.client, session_data, force_refresh=True)
            logger.info("Discovered %d Flagsmith project(s).", len(projects))
        except Exception as exc:
            logger.warning("Initial project discovery skipped: %s", _sanitize_error(exc))

    session_closing = False
    background_tasks: set[asyncio.Task[Any]] = set()

    def _cancel_background_tasks() -> None:
        for task in list(background_tasks):
            if not task.done():
                task.cancel()

    def publish_ui_event(payload: dict[str, Any], reliable: bool = True) -> None:
        if session_closing:
            return
        local_participant = getattr(ctx.room, "local_participant", None)
        if local_participant is None:
            return

        async def _send() -> None:
            try:
                await local_participant.publish_data(
                    json.dumps(payload).encode("utf-8"),
                    reliable=reliable,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                if not session_closing:
                    logger.warning("Failed to publish data message: %s", _sanitize_error(exc))

        task = asyncio.create_task(_send())
        background_tasks.add(task)
        task.add_done_callback(background_tasks.discard)

    @ctx.room.on("disconnected")
    def _on_room_disconnected(*_args: Any) -> None:
        nonlocal session_closing
        session_closing = True
        _cancel_background_tasks()

    @ctx.room.on("participant_disconnected")
    def _on_participant_disconnected(_participant: rtc.RemoteParticipant) -> None:
        nonlocal session_closing
        if len(ctx.room.remote_participants) == 0:
            session_closing = True
            _cancel_background_tasks()

    await ctx.connect(auto_subscribe=agents.AutoSubscribe.AUDIO_ONLY)

    # Silero VAD tuned to keep multi-clause commands together and resist soft speaker echo.
    vad = await asyncio.to_thread(
        silero.VAD.load,
        min_silence_duration=0.85,
        min_speech_duration=0.25,
        prefix_padding_duration=0.15,
        activation_threshold=0.58,
    )

    # Turn handling (LiveKit Agents 1.8.0):
    # - Half-duplex disables barge-in interruption so speaker output cannot trigger false cuts.
    # - Preemptive generation remains disabled for deterministic confirmation safety.
    turn_handling = TurnHandlingOptions(
        turn_detection="stt",
        endpointing={
            "mode": "fixed",
            "min_delay": 0.70,
            "max_delay": 1.8,
        },
        interruption={
            "enabled": not half_duplex,
            "mode": "vad",
            "min_duration": 0.45,
            "min_words": 2,
            "false_interruption_timeout": 1.6,
            "resume_false_interruption": True,
        },
        preemptive_generation={
            "enabled": False,
            "preemptive_tts": False,
        },
    )

    # Rime Coda HTTP synthesis (avoids WebSocket closing-transport errors).
    tts_engine = rime.TTS(
        model="coda",
        speaker="luna",
        lang="en",
        sample_rate=22050,
        use_websocket=False,
        speed_alpha=1.0,
    )

    # Agent Session: Deepgram Nova-3 (English) + Groq GPT-OSS 20B + Rime Coda HTTP
    session = AgentSession[VoiceFlagsSessionData](
        userdata=session_data,
        stt=deepgram.STT(
            model="nova-3",
            language="en",
        ),
        llm=openai.LLM(
            model="openai/gpt-oss-20b",
            api_key=os.getenv("GROQ_API_KEY"),
            base_url="https://api.groq.com/openai/v1",
            temperature=0.2,
            max_completion_tokens=220,
            top_p=0.9,
            reasoning_effort="low",
        ),
        tts=tts_engine,
        vad=vad,
        turn_handling=turn_handling,
    )

    @session.on("agent_state_changed")
    def _on_agent_state_changed(event: Any) -> None:
        new_state = getattr(event, "new_state", None)
        old_state = getattr(event, "old_state", None)
        if new_state == "speaking":
            session_data.assistant_speaking = True
        elif old_state == "speaking" and new_state != "speaking":
            session_data.assistant_speaking = False
            session_data.assistant_speech_ended_at = time.monotonic()

    async def _shutdown_cleanup() -> None:
        nonlocal session_closing
        session_closing = True
        session_data.assistant_speaking = False
        session_data.pending_action = None
        session_data.pending_clarification = None

        _cancel_background_tasks()
        if background_tasks:
            try:
                await asyncio.wait_for(
                    asyncio.gather(*list(background_tasks), return_exceptions=True),
                    timeout=2.0,
                )
            except asyncio.TimeoutError:
                pass
            background_tasks.clear()

        if hasattr(tts_engine, "aclose"):
            try:
                await asyncio.wait_for(tts_engine.aclose(), timeout=5.0)
            except Exception:
                pass

        if session_data.client is not None:
            client_to_close = session_data.client
            session_data.client = None
            try:
                await asyncio.wait_for(
                    asyncio.to_thread(client_to_close.close),
                    timeout=3.0,
                )
            except Exception:
                pass

    ctx.add_shutdown_callback(_shutdown_cleanup)

    agent = VoiceFlagsAgent(
        session_data=session_data,
        is_closing=lambda: session_closing,
        on_assistant_sentence=lambda sentence: publish_ui_event(
            {
                "type": "assistant_transcript",
                "transcript": sentence,
            },
            reliable=True,
        ),
    )

    @session.on("user_input_transcribed")
    def on_user_input_transcribed(event: UserInputTranscribedEvent):
        if session_closing:
            return
        transcript = (event.transcript or "").strip()
        if not transcript:
            return

        if _is_likely_echo(transcript, session_data):
            logger.debug("🔇 Suppressed echo transcript from UI: %r", transcript)
            return

        logger.info(
            "🎤 USER: %s (final=%s, lang=%s)",
            transcript,
            event.is_final,
            event.language,
        )
        publish_ui_event(
            {
                "type": "transcript",
                "transcript": transcript,
                "is_final": event.is_final,
                "language": event.language or "en",
            },
            reliable=event.is_final,
        )

    await session.start(
        room=ctx.room,
        agent=agent,
        room_options=room_io.RoomOptions(),
    )

    # Deterministic startup greeting (0 Groq tokens, single spoken output).
    if not session_closing:
        try:
            session.say(
                "Hi! VoiceFlags is connected to Flagsmith and listening. "
                "What would you like to check or update?",
                allow_interruptions=not half_duplex,
                add_to_chat_ctx=True,
            )
        except asyncio.CancelledError:
            pass


if __name__ == "__main__":
    agents.cli.run_app(
        agents.WorkerOptions(entrypoint_fnc=entrypoint)
    )