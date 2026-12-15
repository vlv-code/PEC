#!/usr/bin/env python3
"""
Handoff Relay Inbox & Claude Code Channel Provider CLI Utility.
Zero-dependency utility (pure Python 3.10+ standard library).

Provides a transport-independent local inbox of structured Handoff Packets
under ``<repo>/.agents/handoffs/<role_id>/{inbox,delivered}/`` plus an MCP
stdio channel provider (``serve``) declaring ``experimental["claude/channel"]``
for pushing packets into an interactive Claude Code session.

Commands:
    send    Queue a validated handoff packet into a target role's inbox.
    list    List pending (and optionally delivered) packets for a role.
    read    Print the body of a packet (the whole packet with --json).
    ack     Move a pending packet from inbox/ to delivered/.
    delivered  Sender-side: mark a packet the sender itself delivered.
    serve   Run the stdio JSON-RPC 2.0 channel provider for a role.
    doctor  Inspect relay policy, print registration snippet, and self-test.

Wave S: ``delivered`` is the sender-side counterpart of ``ack`` for a provider
that pushes the packet text into the receiver's session itself
(``zcode-session``). A packet is sent before it is delivered (at-least-once).

Wave U: the chain protocol (``skills/relay-handoff/references/
chain-protocol.md``). ``send --kind handoff|escalation|rework`` names the kind
of a packet; ``--attempt`` is its fix round inside a budget of three;
``--roster`` names the launched role chats of the task; ``--mode`` is the
interaction mode the recorded dispatcher sets on its first packet. A packet
that names none of them is the Wave S packet. ``read --json`` prints the
whole packet and ``doctor`` states the effective interaction mode.

Fail-closed policy: every command except ``doctor`` requires a valid
``.agents/meta-project.json`` registry with ``scenario.handoff_relay`` set
to ``"enabled"``, valid role identifiers, and (where applicable) an admitted
active actor binding. On refusal, nothing is written and exit code is 2.

Exit codes: 0 ok; 2 refusal; 1 unexpected error.
"""

from __future__ import annotations

import argparse
import datetime
import json
import math
import os
import queue
import re
import secrets
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, TextIO, Tuple

try:  # shared helpers (ADR #22): package-style import
    from scripts._common import (
        DISPATCHER_ROLE_ID,
        VALID_DISPATCHER_BINDINGS,
        VALID_INTERACTION_MODES,
    )
    from scripts._common import _error_envelope
    from scripts._report_intake import find_latest_report
    from scripts.verify_identity import (
        evaluate_actor_admission,
        load_registry,
        resolve_handoff_relay_policy,
        resolve_interaction_mode,
        validate_identity_registry,
    )
except ImportError:  # direct script execution: python scripts/handoff_channel.py
    from _common import (
        DISPATCHER_ROLE_ID,
        VALID_DISPATCHER_BINDINGS,
        VALID_INTERACTION_MODES,
    )
    from _common import _error_envelope
    from _report_intake import find_latest_report
    from verify_identity import (
        evaluate_actor_admission,
        load_registry,
        resolve_handoff_relay_policy,
        resolve_interaction_mode,
        validate_identity_registry,
    )

SCHEMA_VERSION = "1.0.0"
DEFAULT_REGISTRY_REL = Path(".agents/meta-project.json")
HANDOFFS_REL = Path(".agents/handoffs")
REGISTRY_REF = ".agents/meta-project.json"
HANDOFFS_REF = ".agents/handoffs"
REFUSED_CODE = "HANDOFF_RELAY_REFUSED"

ROLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
FACT_KEY_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
PACKET_ID_RE = re.compile(r"^h-[0-9a-f]{12}$")

# Wave S: providers through which the SENDER itself pushes the packet text
# into the receiver's session and then marks the packet delivered. The
# receiver's ``ack`` and the Claude channel server are the other two ways a
# packet reaches ``delivered/``.
SENDER_DELIVERY_PROVIDERS = ("zcode-session",)

# Wave U: the chain protocol. A verdict allows at most FIX_ROUNDS fix
# rounds; the round after them is an escalation to the intake dispatcher.
PACKET_KINDS = ("handoff", "escalation", "rework")
FIX_ROUNDS = 3
ROSTER_ENTRY_FIELDS = frozenset({"role", "session_id"})

MAX_SUBJECT_LEN = 200
MAX_BODY_LEN = 16384
MAX_CHANNEL_CONTENT_LEN = 12000
TRUNCATION_MARKER = "... [truncated]"

DEFAULT_PROTOCOL_VERSION = "2025-06-18"
SERVER_INFO = {"name": "meta-project-handoff", "version": "1.0.0"}

INSTRUCTIONS = (
    "Handoff packets from other meta-project roles arrive as "
    "notifications/claude/channel events carrying meta fields packet_id, "
    "from_role, skill, and authority (plus plan_ref when present). "
    "Obey authority strictly: notify_only = summarize and do not act until "
    "the user approves; approved_plan = act within the referenced plan; "
    "autonomous = act within your role boundaries. "
    "When finished, call handoff_reply with the packet_id, summary text, "
    "and verdict (pass, fail, or info)."
)

HANDOFF_REPLY_TOOL: Dict[str, Any] = {
    "name": "handoff_reply",
    "description": "Send the verdict back to the role that handed off a packet",
    "inputSchema": {
        "type": "object",
        "properties": {
            "packet_id": {
                "type": "string",
                "description": "Packet ID of the handoff being answered",
            },
            "text": {
                "type": "string",
                "description": "Summary or verdict body to deliver back",
            },
            "verdict": {
                "type": "string",
                "enum": ["pass", "fail", "info"],
                "description": "Optional verdict classification",
            },
        },
        "required": ["packet_id", "text"],
        "additionalProperties": False,
    },
}


class HandoffRelayRefusal(Exception):
    """Fail-closed refusal carrying the ADR error envelope fields (exit code 2)."""

    def __init__(
        self,
        file_ref: str,
        reason: str,
        expected: str,
        actual: str,
        next_step: str,
        details: Optional[List[str]] = None,
    ) -> None:
        super().__init__(reason)
        self.file_ref = file_ref
        self.reason = reason
        self.expected = expected
        self.actual = actual
        self.next_step = next_step
        self.details = details or []


# ---------------------------------------------------------------------------
# Repository, registry, and identity helpers
# ---------------------------------------------------------------------------
def resolve_repo_root(explicit: Optional[str]) -> Optional[Path]:
    """Resolve --repo-root or walk upward from cwd for .agents/meta-project.json."""
    if explicit:
        return Path(explicit).resolve()
    current = Path.cwd().resolve()
    while True:
        if (current / DEFAULT_REGISTRY_REL).is_file():
            return current
        if current.parent == current:
            return None
        current = current.parent


def locate_binding(
    registry: Dict[str, Any], actor_id: str
) -> Optional[Tuple[Dict[str, Any], str, str]]:
    """Locate the binding whose actor_id equals `actor_id`.
    Returns (binding, role_id, installation_id) or None."""
    roles = registry.get("roles") or {}
    if not isinstance(roles, dict):
        return None
    for role_id, role_data in roles.items():
        if not isinstance(role_data, dict):
            continue
        bindings = role_data.get("bindings") or {}
        if not isinstance(bindings, dict):
            continue
        for inst_id, binding in bindings.items():
            if isinstance(binding, dict) and binding.get("actor_id") == actor_id:
                return binding, str(role_id), str(inst_id)
    return None


def _require_repo_root(explicit: Optional[str]) -> Path:
    repo_root = resolve_repo_root(explicit)
    if repo_root is None:
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            "identity registry is missing or unreadable",
            f"{REGISTRY_REF} at or above the current directory",
            "no .agents/meta-project.json found on the upward walk",
            "run inside the repository or pass --repo-root explicitly",
        )
    return repo_root


def _load_and_validate_registry(repo_root: Path) -> Dict[str, Any]:
    registry, load_error = load_registry(repo_root)
    if load_error or registry is None:
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            "identity registry is missing or unreadable",
            f"readable JSON registry at {REGISTRY_REF}",
            load_error or "registry is None",
            "initialize or repair the registry via init-meta-project, then re-run",
        )
    valid, errors = validate_identity_registry(repo_root)
    if not valid:
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            "identity registry validation failed",
            "a schema-valid registry in sync with role profiles",
            f"{len(errors)} validation issue(s) detected",
            "repair the registry/profiles per the issues listed below, then re-run",
            details=[f"  * {error}" for error in errors],
        )
    return registry


def _require_relay_enabled(registry: Dict[str, Any]) -> None:
    policy_info = resolve_handoff_relay_policy(registry)
    if policy_info["policy"] != "enabled":
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            "handoff relay is not enabled in the scenario",
            "scenario.handoff_relay == 'enabled'",
            f"policy={policy_info['policy']} (source={policy_info['source']})",
            "set scenario.handoff_relay to 'enabled' in .agents/meta-project.json",
        )


def _require_admitted_actor(
    registry: Dict[str, Any], actor_id: str
) -> Tuple[Dict[str, Any], str, str]:
    actor_clean = actor_id.strip()
    located = locate_binding(registry, actor_clean)
    if located is None:
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            "unknown actor_id",
            f"'{actor_clean}' present as a binding in {REGISTRY_REF}",
            f"no roles.<role>.bindings.<installation> entry matches '{actor_clean}'",
            "fix --from-actor or register the binding via manage-meta-project",
        )
    binding, role_id, inst_id = located
    denial = evaluate_actor_admission(registry, dict(binding, installation_id=inst_id))
    if denial:
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            denial,
            "an 'active' binding on an 'active' installation",
            f"admission denied for '{actor_clean}'",
            "activate the binding/installation via manage-meta-project, then re-run",
        )
    return binding, role_id, inst_id


def _require_valid_role(
    registry: Dict[str, Any], role_id: str, flag_name: str
) -> str:
    if not role_id or not ROLE_ID_RE.match(role_id):
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            f"invalid role identifier for {flag_name}",
            "role id matching ^[a-z0-9][a-z0-9_-]*$",
            f"{flag_name}={role_id!r}",
            "pass a valid role id declared in .agents/meta-project.json",
        )
    roles = registry.get("roles") or {}
    if role_id not in roles:
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            f"unknown role for {flag_name}",
            f"a role key declared under roles in {REGISTRY_REF}",
            f"role '{role_id}' not found in registry",
            "use a registered role id or add the role via manage-meta-project",
        )
    return role_id


def _declared_dispatcher_binding(
    registry: Dict[str, Any], installation_id: str
) -> Tuple[str, str]:
    """Wave S: the dispatcher binding declared on an installation, read the
    way the inspector reads it (inspect_meta_project.resolve_orchestration).
    Returns (binding, source): 'orchestrator-hosted' or 'standalone' with the
    source 'registry' (declared) or 'default' (absent block, explicit null or
    an unsupported value); ('invalid', 'invalid') when the block is not an
    object."""
    installations = registry.get("installations")
    entry = installations.get(installation_id) if isinstance(installations, dict) else None
    block = entry.get("orchestration") if isinstance(entry, dict) else None
    if block is None:
        return "standalone", "default"
    if not isinstance(block, dict):
        return "invalid", "invalid"
    binding = block.get("dispatcher_binding")
    if binding not in VALID_DISPATCHER_BINDINGS:
        return "standalone", "default"
    return binding, "registry"


def _require_provider_allowed(
    registry: Dict[str, Any], via: str, from_inst: str
) -> None:
    """A sender-side provider may mark a packet delivered only where its own
    preconditions hold. ``zcode-session`` drives role chats, which exist only
    under the ``orchestrator-hosted`` dispatcher binding."""
    if via == "zcode-session":
        binding, source = _declared_dispatcher_binding(registry, from_inst)
        if binding != "orchestrator-hosted":
            raise HandoffRelayRefusal(
                REGISTRY_REF,
                f"delivery provider '{via}' requires dispatcher binding "
                "'orchestrator-hosted'",
                f"installations.{from_inst}.orchestration.dispatcher_binding "
                "== 'orchestrator-hosted'",
                f"binding={binding} (source: {source})",
                "the provider drives role chats that only manage launches "
                "under that binding; use hook-inbox, or enable the binding "
                "via manage-meta-project",
            )


def _validate_skill(repo_root: Path, skill: Optional[str]) -> Optional[str]:
    if skill is None:
        return None
    if (
        not skill
        or "/" in skill
        or "\\" in skill
        or ".." in skill
        or "\x00" in skill
        or skill in (".", "..")
    ):
        raise HandoffRelayRefusal(
            "skills",
            "invalid --skill directory name",
            "an existing skill directory name under skills/ or .agents/skills/",
            f"--skill={skill!r}",
            "pass an existing skill directory name without path separators",
        )
    root = repo_root.resolve()
    candidates = [
        (root / "skills", (root / "skills" / skill).resolve()),
        (root / ".agents" / "skills", (root / ".agents" / "skills" / skill).resolve()),
    ]
    for base, resolved in candidates:
        base_resolved = base.resolve()
        if resolved.parent == base_resolved and resolved.is_dir():
            return skill
    raise HandoffRelayRefusal(
        "skills",
        f"unknown skill '{skill}'",
        "an existing directory under <repo>/skills/ or <repo>/.agents/skills/",
        f"skill directory '{skill}' does not exist",
        "check available skills under skills/ or .agents/skills/ and re-run",
    )


def resolve_authority(registry: Dict[str, Any], plan_ref: Optional[str]) -> str:
    """Derive packet authority from scenario.delegation_level and plan_ref."""
    scenario = registry.get("scenario")
    delegation = scenario.get("delegation_level") if isinstance(scenario, dict) else None
    if delegation == "autonomous":
        return "autonomous"
    if delegation == "controlled":
        return "approved_plan" if plan_ref else "notify_only"
    return "notify_only"


# ---------------------------------------------------------------------------
# Input validation & packet storage helpers
# ---------------------------------------------------------------------------
def _validate_subject(raw: Optional[str]) -> str:
    if raw is None:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--subject is required",
            "single-line text of 1..200 characters",
            "missing --subject",
            "re-run with --subject <text>",
        )
    if "\r" in raw or "\n" in raw or "\x00" in raw:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--subject cannot contain line breaks or null bytes",
            "single-line text of 1..200 characters",
            "--subject contains a line break or null byte",
            "collapse --subject to a single line and re-run",
        )
    text = raw.strip()
    if len(text) < 1 or len(text) > MAX_SUBJECT_LEN:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            f"--subject length must be 1..{MAX_SUBJECT_LEN} characters",
            f"1..{MAX_SUBJECT_LEN} characters",
            f"length {len(text)}",
            f"provide a subject between 1 and {MAX_SUBJECT_LEN} characters",
        )
    return text


def _validate_plan_ref(raw: Optional[str]) -> Optional[str]:
    if raw is None:
        return None
    if "\r" in raw or "\n" in raw or "\x00" in raw:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--plan-ref cannot contain line breaks or null bytes",
            "single-line plan reference",
            "--plan-ref contains a line break or null byte",
            "pass a single-line --plan-ref",
        )
    text = raw.strip()
    if not text:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--plan-ref cannot be empty",
            "non-empty plan reference or omit the flag",
            "empty --plan-ref",
            "provide a non-empty --plan-ref or omit it",
        )
    return text


def _normalize_body_text(raw: str, source_ref: str) -> str:
    if "\x00" in raw:
        raise HandoffRelayRefusal(
            source_ref,
            "packet body cannot contain null bytes",
            "UTF-8 text without null bytes",
            "null byte detected in body",
            "remove null bytes from the body and re-run",
        )
    body = raw.replace("\r\n", "\n").replace("\r", "\n")
    if len(body) < 1 or not body.strip():
        raise HandoffRelayRefusal(
            source_ref,
            "packet body cannot be empty",
            f"1..{MAX_BODY_LEN} characters of text",
            "empty body",
            "provide non-empty text via --body or --body-file",
        )
    if len(body) > MAX_BODY_LEN:
        raise HandoffRelayRefusal(
            source_ref,
            f"packet body exceeds {MAX_BODY_LEN} character cap",
            f"1..{MAX_BODY_LEN} characters",
            f"length {len(body)}",
            f"shorten the body to at most {MAX_BODY_LEN} characters",
        )
    return body


def _resolve_body(body_arg: Optional[str], body_file_arg: Optional[str]) -> str:
    if body_arg is not None and body_file_arg is not None:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "specify exactly one of --body or --body-file, not both",
            "either --body or --body-file",
            "both --body and --body-file were provided",
            "drop one of --body or --body-file and re-run",
        )
    if body_arg is None and body_file_arg is None:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "one of --body or --body-file is required",
            "either --body or --body-file",
            "neither --body nor --body-file was provided",
            "re-run with --body <text> or --body-file <path>",
        )
    if body_file_arg is not None:
        path = Path(body_file_arg)
        if not path.is_file():
            raise HandoffRelayRefusal(
                str(body_file_arg),
                "--body-file not found",
                "existing UTF-8 text file",
                f"file does not exist: {body_file_arg}",
                "verify the --body-file path and re-run",
            )
        try:
            with open(path, "r", encoding="utf-8", newline="") as fh:
                raw = fh.read()
        except (OSError, UnicodeDecodeError) as exc:
            raise HandoffRelayRefusal(
                str(body_file_arg),
                "--body-file is not readable UTF-8 text",
                "readable UTF-8 file",
                f"read/decode error: {exc}",
                "ensure the body file is valid UTF-8 and re-run",
            ) from exc
        return _normalize_body_text(raw, str(body_file_arg))
    assert body_arg is not None
    return _normalize_body_text(body_arg, HANDOFFS_REF)


def _parse_facts(facts_arg: Optional[str]) -> Dict[str, str]:
    if facts_arg is None:
        return {}
    raw_text = facts_arg
    is_file = False
    try:
        candidate = Path(facts_arg)
        is_file = candidate.is_file()
    except OSError:
        is_file = False
    if is_file:
        try:
            raw_text = Path(facts_arg).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            raise HandoffRelayRefusal(
                str(facts_arg),
                "--facts-json file is not readable UTF-8",
                "valid UTF-8 JSON object file",
                f"read/decode error: {exc}",
                "fix the facts file encoding/permissions and re-run",
            ) from exc
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--facts-json is not valid JSON",
            "a JSON object mapping safe keys to scalar values",
            f"JSON decode error: {exc}",
            "pass a valid JSON object string or path to a JSON file",
        ) from exc
    if not isinstance(parsed, dict):
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--facts-json must be a JSON object",
            "a JSON object (dict)",
            f"got {type(parsed).__name__}",
            "pass a JSON object like '{\"key\": \"value\"}'",
        )
    facts: Dict[str, str] = {}
    for key, value in parsed.items():
        if not isinstance(key, str) or not FACT_KEY_RE.match(key):
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                f"invalid fact key {key!r}",
                "keys matching ^[A-Za-z0-9_.-]+$",
                f"key={key!r}",
                "rename the fact key to use only ASCII letters, digits, '_', '.', '-'",
            )
        if isinstance(value, bool):
            facts[key] = "true" if value else "false"
        elif isinstance(value, str):
            facts[key] = value
        elif isinstance(value, (int, float)):
            if isinstance(value, float) and not math.isfinite(value):
                raise HandoffRelayRefusal(
                    HANDOFFS_REF,
                    f"non-finite numeric fact value for '{key}'",
                    "finite scalar value (string, number, or boolean)",
                    f"{key}={value!r}",
                    "use a finite number or string value",
                )
            facts[key] = str(value)
        else:
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                f"fact '{key}' must be a scalar value (no nested objects, arrays, or null)",
                "string, number, or boolean",
                f"got {type(value).__name__} for '{key}'",
                "flatten or stringify non-scalar fact values and re-run",
            )
    return facts


def _recorded_dispatcher_actor(
    registry: Dict[str, Any], installation_id: str
) -> Optional[str]:
    """Wave U: the actor the registry binds to the intake dispatcher role on
    an installation by an active binding — the only sender whose ``--mode``
    counts (rule T2: a mode named anywhere else is not a mode switch)."""
    role = (registry.get("roles") or {}).get(DISPATCHER_ROLE_ID)
    bindings = role.get("bindings") if isinstance(role, dict) else None
    binding = bindings.get(installation_id) if isinstance(bindings, dict) else None
    if not isinstance(binding, dict) or binding.get("status") != "active":
        return None
    actor_id = binding.get("actor_id")
    return actor_id if isinstance(actor_id, str) and actor_id else None


def _launch_record(
    repo_root: Path, installation_id: str
) -> Tuple[Optional[Path], Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """Wave U: the latest manage report of an installation and its ``launch``
    section — the record of the role chats manage launched. Returns
    (path, report, launch): ``path`` is None without a report, ``report`` is
    None when the latest attempt is unreadable, ``launch`` is None when a
    valid report records no launched role."""
    try:
        report_path, report = find_latest_report(repo_root, installation_id, "manage")
    except (ValueError, OSError):
        return None, None, None
    if report is None:
        return report_path, None, None
    launch = report.get("launch")
    roles = launch.get("roles") if isinstance(launch, dict) else None
    # find_latest_report returns validated reports only: a present launch
    # section has the closed shape of Wave S (dict roles, dict records).
    if not isinstance(roles, dict) or not roles:
        return report_path, report, None
    return report_path, report, launch


def _read_json_document(raw: str, flag: str) -> Any:
    """A JSON argument given inline or as a path to a UTF-8 file."""
    text = raw
    try:
        is_file = Path(raw).is_file()
    except OSError:
        is_file = False
    if is_file:
        try:
            text = Path(raw).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            raise HandoffRelayRefusal(
                raw,
                f"{flag} file is not readable UTF-8",
                "a UTF-8 JSON file",
                f"read/decode error: {exc}",
                "fix the file encoding/permissions and re-run",
            ) from exc
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            f"{flag} is not valid JSON",
            "a JSON document",
            f"JSON decode error: {exc}",
            f"pass a valid JSON string or a path to a JSON file to {flag}",
        ) from exc


def _require_roster_launched(
    roster: List[Dict[str, str]], repo_root: Path, from_inst: str
) -> None:
    """Every roster entry is a role chat manage launched on the sender's
    installation and names the session its launch recorded (a stale session
    id is refused, never re-pointed)."""
    report_path, report, launch = _launch_record(repo_root, from_inst)
    recorded = launch.get("roles") if launch is not None else None
    if not isinstance(recorded, dict):
        if report_path is None:
            actual = f"no manage report for installation {from_inst}"
        elif report is None:
            actual = f"the latest manage report is unreadable: {report_path}"
        else:
            actual = "the latest manage report records no launch"
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--roster needs a manage report with a launch record",
            f"a manage report of installation {from_inst} with launch.roles",
            actual,
            "launch the role chats via manage-meta-project, then re-run",
        )
    for entry in roster:
        record = recorded.get(entry["role"])
        session_id = record.get("session_id") if isinstance(record, dict) else None
        if not session_id or session_id != entry["session_id"]:
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                "--roster session id differs from the launch record",
                f"the session id launch.roles.{entry['role']}.session_id records",
                f"role '{entry['role']}' recorded {session_id!r}, "
                f"roster names {entry['session_id']!r}",
                "copy the roster from the latest manage report; a stale chat "
                "is relaunched by relaunch-team, never re-pointed by hand",
            )


def _parse_roster(
    roster_arg: Optional[str],
    registry: Dict[str, Any],
    repo_root: Path,
    from_inst: str,
) -> Optional[List[Dict[str, str]]]:
    """Wave U: ``--roster`` — the role chats of a task under ``chain``, the
    peers a role may send to. Each entry is a registered, launched role."""
    if roster_arg is None:
        return None
    parsed = _read_json_document(roster_arg, "--roster")
    if not isinstance(parsed, list) or not parsed:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--roster must be a non-empty JSON array of {role, session_id} objects",
            'a non-empty JSON array like [{"role": "...", "session_id": "..."}]',
            f"got {type(parsed).__name__}"
            + (" without entries" if isinstance(parsed, list) else ""),
            "pass the roster inline or as a path to a JSON file",
        )
    roster: List[Dict[str, str]] = []
    for index, entry in enumerate(parsed):
        if (
            not isinstance(entry, dict)
            or set(entry) != ROSTER_ENTRY_FIELDS
            or not all(isinstance(entry[field], str) for field in ROSTER_ENTRY_FIELDS)
        ):
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                f"--roster entry {index} must be an object with exactly the keys "
                "role and session_id, both strings",
                '{"role": "<role id>", "session_id": "<session id>"}',
                f"entry {index} = {json.dumps(entry, ensure_ascii=False)}",
                "drop every other key and give both values as strings",
            )
        role_id = _require_valid_role(registry, entry["role"], f"--roster entry {index}")
        if any(item["role"] == role_id for item in roster):
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                f"--roster names role '{role_id}' twice",
                "every role once",
                f"entry {index} repeats '{role_id}'",
                "keep one entry per role chat",
            )
        roster.append({"role": role_id, "session_id": entry["session_id"]})
    _require_roster_launched(roster, repo_root, from_inst)
    return roster


def _parse_attempt(attempt_arg: Optional[str], kind: str) -> Optional[int]:
    """Wave U: ``--attempt`` — the fix round a packet belongs to. The first
    packet of a task is no fix round, so the flag is refused on a handoff.
    A rework carries its round and stays inside FIX_ROUNDS; an escalation
    reports the round after the budget, so it carries any round from one."""
    if attempt_arg is None:
        if kind == "rework":
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                "--kind rework requires --attempt",
                f"--attempt 1..{FIX_ROUNDS}",
                "no --attempt on a rework",
                "name the fix round the rework belongs to",
            )
        return None
    if kind == "handoff":
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--attempt rides a rework or an escalation",
            "no --attempt on a handoff",
            f"--attempt={attempt_arg!r} on a handoff",
            "drop --attempt: the first packet of a task is not a fix round",
        )
    text = attempt_arg.strip()
    if not re.fullmatch(r"[0-9]+", text) or int(text) < 1:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--attempt must be a positive integer",
            "a positive integer",
            f"--attempt={attempt_arg!r}",
            "pass the fix round as 1, 2, 3, ...",
        )
    attempt = int(text)
    if attempt > FIX_ROUNDS and kind != "escalation":
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            f"--attempt exceeds the fix budget of {FIX_ROUNDS} rounds",
            f"--attempt 1..{FIX_ROUNDS} on a {kind} packet",
            f"--attempt={attempt} on a {kind} packet",
            f"stop reworking: send an escalation to {DISPATCHER_ROLE_ID} "
            f"--kind escalation --attempt {attempt}",
        )
    return attempt


def _parse_mode(
    mode_arg: Optional[str],
    kind: str,
    registry: Dict[str, Any],
    from_role: str,
    from_actor: str,
    from_inst: str,
    roster: Optional[List[Dict[str, str]]],
) -> Optional[str]:
    """Wave U: ``--mode`` — the interaction mode of a task. Only the actor
    the registry binds to the intake dispatcher on the sender's installation
    may set it (rule T2), on a handoff packet only, and ``chain`` only where
    it can run: the ``orchestrator-hosted`` binding (the relay is already
    required) and a roster of launched peers (rule T3)."""
    if mode_arg is None:
        return None
    if kind != "handoff":
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--mode rides a handoff packet",
            "--mode on --kind handoff only",
            f"--kind {kind}",
            "drop --mode: the mode is set once, by the dispatcher's first packet",
        )
    recorded = _recorded_dispatcher_actor(registry, from_inst)
    if recorded != from_actor:
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            "--mode is admitted from the recorded dispatcher only",
            f"the actor bound to {DISPATCHER_ROLE_ID} on installation {from_inst}",
            f"sender {from_actor} (role '{from_role}')"
            + ("" if recorded else f"; {DISPATCHER_ROLE_ID} has no active binding there"),
            "drop --mode: a role reads the mode of a task from the dispatcher's "
            "first packet; a mode named anywhere else is not a mode switch",
        )
    if mode_arg == "chain":
        binding, source = _declared_dispatcher_binding(registry, from_inst)
        if binding != "orchestrator-hosted":
            raise HandoffRelayRefusal(
                REGISTRY_REF,
                "--mode chain requires dispatcher binding 'orchestrator-hosted'",
                f"installations.{from_inst}.orchestration.dispatcher_binding "
                "== 'orchestrator-hosted'",
                f"binding={binding} (source: {source})",
                "send the task as --mode route, or enable the binding via "
                "manage-meta-project",
            )
        if not roster:
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                "--mode chain requires --roster",
                "the launched role chats of the task",
                "no --roster on a chain packet",
                "pass --roster with the role chats of the task",
            )
    return mode_arg


def _generate_packet_id() -> str:
    return f"h-{secrets.token_hex(6)}"


def _build_packet(
    *,
    kind: str,
    packet_id: str,
    in_reply_to: Optional[str],
    from_role: str,
    from_actor: str,
    from_installation: str,
    to_role: str,
    skill: Optional[str],
    authority: str,
    plan_ref: Optional[str],
    subject: str,
    body: str,
    facts: Dict[str, str],
    now: Optional[datetime.datetime] = None,
    roster: Optional[List[Dict[str, str]]] = None,
    attempt: Optional[int] = None,
    mode: Optional[str] = None,
) -> Tuple[Dict[str, Any], str]:
    """The packet and its file name. The Wave U fields (``roster``,
    ``attempt``, ``mode``) are written only when supplied: a packet that
    names none of them is the Wave S packet, key for key."""
    ts = now if now is not None else datetime.datetime.now(datetime.timezone.utc)
    created_at = ts.strftime("%Y-%m-%dT%H:%M:%SZ")
    file_prefix = ts.strftime("%Y%m%dT%H%M%SZ")
    filename = f"{file_prefix}-{packet_id}.json"
    packet: Dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "kind": kind,
        "packet_id": packet_id,
        "in_reply_to": in_reply_to,
        "from": {
            "role": from_role,
            "actor_id": from_actor,
            "installation": from_installation,
        },
        "to": {"role": to_role},
        "skill": skill,
        "authority": authority,
        "plan_ref": plan_ref,
        "subject": subject,
        "body": body,
        "facts": facts,
        "created_at": created_at,
    }
    if mode is not None:
        packet["mode"] = mode
    if attempt is not None:
        packet["attempt"] = attempt
    if roster is not None:
        packet["roster"] = roster
    return packet, filename


def _role_dirs(repo_root: Path, role_id: str) -> Tuple[Path, Path]:
    role_root = repo_root / HANDOFFS_REL / role_id
    return role_root / "inbox", role_root / "delivered"


def _atomic_write_packet(inbox_dir: Path, filename: str, packet: Dict[str, Any]) -> Path:
    inbox_dir.mkdir(parents=True, exist_ok=True)
    target = inbox_dir / filename
    serialized = json.dumps(packet, indent=2, ensure_ascii=False) + "\n"
    tmp_path: Optional[str] = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="\n",
            dir=str(inbox_dir),
            prefix=".tmp-",
            suffix=".json",
            delete=False,
        ) as fh:
            tmp_path = fh.name
            fh.write(serialized)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return target


def _iter_packet_files(directory: Path) -> List[Path]:
    if not directory.is_dir():
        return []
    return sorted(
        (
            p
            for p in directory.iterdir()
            if p.is_file() and p.suffix == ".json" and not p.name.startswith(".")
        ),
        key=lambda p: p.name,
    )


def _read_packet_file(path: Path) -> Optional[Dict[str, Any]]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _find_packet(
    directory: Path, packet_id: str
) -> Optional[Tuple[Path, Dict[str, Any]]]:
    for path in _iter_packet_files(directory):
        pkt = _read_packet_file(path)
        if pkt is not None and pkt.get("packet_id") == packet_id:
            return path, pkt
    return None


# ---------------------------------------------------------------------------
# Subcommand: send / list / read / ack
# ---------------------------------------------------------------------------
def _cmd_send(args: argparse.Namespace) -> int:
    repo_root = _require_repo_root(args.repo_root)
    registry = _load_and_validate_registry(repo_root)
    _require_relay_enabled(registry)
    _, from_role, from_inst = _require_admitted_actor(registry, args.from_actor)
    to_role = _require_valid_role(registry, args.to_role, "--to-role")
    skill = _validate_skill(repo_root, args.skill)
    subject = _validate_subject(args.subject)
    body = _resolve_body(args.body, args.body_file)
    facts = _parse_facts(args.facts_json)
    plan_ref = _validate_plan_ref(args.plan_ref)

    # Wave U: kind, roster, attempt and mode of a packet (chain-protocol.md).
    kind = args.kind
    roster = None
    if kind == "escalation":
        if to_role != DISPATCHER_ROLE_ID:
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                "--kind escalation addresses the intake dispatcher only",
                f"--to-role {DISPATCHER_ROLE_ID}",
                f"--to-role {to_role}",
                f"address the escalation to {DISPATCHER_ROLE_ID}, or send a "
                "--kind handoff",
            )
        if args.roster is not None:
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                "--kind escalation carries no roster",
                "no --roster on an escalation",
                "--roster given",
                "drop --roster: the escalation reaches the dispatcher's own chat",
            )
    else:
        roster = _parse_roster(args.roster, registry, repo_root, from_inst)
        if roster is not None and to_role not in {entry["role"] for entry in roster}:
            raise HandoffRelayRefusal(
                HANDOFFS_REF,
                "--to-role is not a member of --roster",
                "the target role named by one --roster entry",
                f"--to-role {to_role}",
                "add the target's launch record to --roster, or send to a "
                "member role",
            )
    attempt = _parse_attempt(args.attempt, kind)
    if kind == "rework" and from_role != DISPATCHER_ROLE_ID and roster is None:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--kind rework from a role that is not the dispatcher requires --roster",
            "--roster naming the launched role chats of the task",
            "no --roster on a rework between roles",
            "pass --roster: a role sends only to its roster peers",
        )
    mode = _parse_mode(
        args.mode, kind, registry, from_role, args.from_actor.strip(), from_inst, roster
    )
    # An escalation is a stop signal: it never carries execute authority.
    authority = (
        "notify_only" if kind == "escalation" else resolve_authority(registry, plan_ref)
    )

    packet_id = _generate_packet_id()
    packet, filename = _build_packet(
        kind=kind,
        packet_id=packet_id,
        in_reply_to=None,
        from_role=from_role,
        from_actor=args.from_actor.strip(),
        from_installation=from_inst,
        to_role=to_role,
        skill=skill,
        authority=authority,
        plan_ref=plan_ref,
        subject=subject,
        body=body,
        facts=facts,
        roster=roster,
        attempt=attempt,
        mode=mode,
    )
    inbox_dir, _ = _role_dirs(repo_root, to_role)
    target_path = inbox_dir / filename

    if args.dry_run:
        if args.json:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "dry_run": True,
                        "packet_id": packet_id,
                        "path": str(target_path),
                        "authority": authority,
                        "to_role": to_role,
                        "kind": kind,
                        "packet": packet,
                    },
                    ensure_ascii=False,
                )
            )
        else:
            print(f"[DRY-RUN] Target path: {target_path}")
            print(json.dumps(packet, indent=2, ensure_ascii=False))
        return 0

    written_path = _atomic_write_packet(inbox_dir, filename, packet)
    if args.json:
        result: Dict[str, Any] = {
            "ok": True,
            "packet_id": packet_id,
            "path": str(written_path),
            "authority": authority,
            "to_role": to_role,
            "kind": kind,
        }
        if mode is not None:
            result["mode"] = mode
        if attempt is not None:
            result["attempt"] = attempt
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(
            f"[OK] Packet {packet_id} queued for {to_role} ({authority}): {written_path}"
        )
    return 0


def _format_list_line(packet: Dict[str, Any], delivered: bool) -> str:
    packet_id = str(packet.get("packet_id") or "-")
    kind = str(packet.get("kind") or "-")
    from_info = packet.get("from")
    from_role = str(from_info.get("role") or "-") if isinstance(from_info, dict) else "-"
    skill = packet.get("skill")
    skill_str = str(skill) if skill else "-"
    authority = str(packet.get("authority") or "-")
    subject = str(packet.get("subject") or "")
    line = f"{packet_id}  {kind}  {from_role}  {skill_str}  {authority}  {subject}"
    if delivered:
        line += "  [delivered]"
    return line


def _cmd_list(args: argparse.Namespace) -> int:
    repo_root = _require_repo_root(args.repo_root)
    registry = _load_and_validate_registry(repo_root)
    _require_relay_enabled(registry)
    role_id = _require_valid_role(registry, args.role, "--role")

    inbox_dir, delivered_dir = _role_dirs(repo_root, role_id)
    entries: List[Tuple[Dict[str, Any], bool]] = []
    for path in _iter_packet_files(inbox_dir):
        pkt = _read_packet_file(path)
        if pkt is not None:
            entries.append((pkt, False))
    if args.include_delivered:
        for path in _iter_packet_files(delivered_dir):
            pkt = _read_packet_file(path)
            if pkt is not None:
                entries.append((pkt, True))

    if args.json:
        print(json.dumps([pkt for pkt, _ in entries], ensure_ascii=False))
    else:
        for pkt, is_delivered in entries:
            print(_format_list_line(pkt, is_delivered))
    return 0


def _cmd_read(args: argparse.Namespace) -> int:
    repo_root = _require_repo_root(args.repo_root)
    registry = _load_and_validate_registry(repo_root)
    _require_relay_enabled(registry)
    role_id = _require_valid_role(registry, args.role, "--role")
    packet_id = (args.packet or "").strip()

    inbox_dir, delivered_dir = _role_dirs(repo_root, role_id)
    found = _find_packet(inbox_dir, packet_id) or _find_packet(delivered_dir, packet_id)
    if found is None:
        raise HandoffRelayRefusal(
            f"{HANDOFFS_REF}/{role_id}",
            f"unknown packet '{packet_id}'",
            f"a packet with packet_id '{packet_id}' in inbox/ or delivered/",
            "packet not found",
            "run 'list --include-delivered' to inspect available packet ids",
        )
    _, packet = found
    if args.json:
        # Wave U: the whole packet — the roster, the attempt and the mode a
        # role reads from the envelope before it acts on the body.
        print(json.dumps(packet, indent=2, ensure_ascii=False))
        return 0
    body = str(packet.get("body") or "")
    sys.stdout.write(body if body.endswith("\n") else body + "\n")
    return 0


def _cmd_ack(args: argparse.Namespace) -> int:
    repo_root = _require_repo_root(args.repo_root)
    registry = _load_and_validate_registry(repo_root)
    _require_relay_enabled(registry)
    role_id = _require_valid_role(registry, args.role, "--role")
    packet_id = (args.packet or "").strip()

    inbox_dir, delivered_dir = _role_dirs(repo_root, role_id)
    found_pending = _find_packet(inbox_dir, packet_id)
    if found_pending is None:
        found_delivered = _find_packet(delivered_dir, packet_id)
        if found_delivered is not None:
            raise HandoffRelayRefusal(
                f"{HANDOFFS_REF}/{role_id}/delivered",
                f"packet '{packet_id}' is not pending (already delivered)",
                f"a pending packet '{packet_id}' in inbox/",
                "packet is already in delivered/",
                "no further ack is needed",
            )
        raise HandoffRelayRefusal(
            f"{HANDOFFS_REF}/{role_id}/inbox",
            f"unknown packet '{packet_id}'",
            f"a pending packet '{packet_id}' in inbox/",
            "packet not found",
            "run 'list' to see pending packet ids",
        )
    src_path, _ = found_pending
    delivered_dir.mkdir(parents=True, exist_ok=True)
    dest_path = delivered_dir / src_path.name
    os.replace(src_path, dest_path)
    print(f"[OK] Packet {packet_id} acknowledged: {dest_path}")
    return 0


def _cmd_delivered(args: argparse.Namespace) -> int:
    """Wave S: the sender marks its own packet delivered after a sender-side
    provider pushed the text into the receiver's session. Same gates as
    ``send``; the packet file moves unchanged."""
    repo_root = _require_repo_root(args.repo_root)
    registry = _load_and_validate_registry(repo_root)
    _require_relay_enabled(registry)
    actor_id = args.from_actor.strip()
    _, _, from_inst = _require_admitted_actor(registry, actor_id)
    role_id = _require_valid_role(registry, args.role, "--role")

    via = (args.via or "").strip()
    if via not in SENDER_DELIVERY_PROVIDERS:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "unsupported delivery provider for --via",
            "one of: " + ", ".join(SENDER_DELIVERY_PROVIDERS),
            f"--via={via!r}",
            "name the provider that pushed the packet into the role's session",
        )
    _require_provider_allowed(registry, via, from_inst)

    packet_id = (args.packet or "").strip()
    inbox_dir, delivered_dir = _role_dirs(repo_root, role_id)
    found_pending = _find_packet(inbox_dir, packet_id)
    if found_pending is None:
        found_delivered = _find_packet(delivered_dir, packet_id)
        if found_delivered is not None:
            raise HandoffRelayRefusal(
                f"{HANDOFFS_REF}/{role_id}/delivered",
                f"packet '{packet_id}' is not pending (already delivered)",
                f"a pending packet '{packet_id}' in inbox/",
                "packet is already in delivered/",
                "no further delivery is needed",
            )
        raise HandoffRelayRefusal(
            f"{HANDOFFS_REF}/{role_id}/inbox",
            f"unknown packet '{packet_id}'",
            f"a pending packet '{packet_id}' in inbox/",
            "packet not found",
            "run 'list' to see pending packet ids",
        )
    src_path, packet = found_pending
    addressee = packet.get("to") if isinstance(packet.get("to"), dict) else {}
    sender = packet.get("from") if isinstance(packet.get("from"), dict) else {}
    if addressee.get("role") != role_id or sender.get("actor_id") != actor_id:
        raise HandoffRelayRefusal(
            f"{HANDOFFS_REF}/{role_id}",
            "only the sender can mark a packet delivered",
            f"a packet addressed to '{role_id}' and sent by '{actor_id}'",
            f"addressed to '{addressee.get('role')}', sent by "
            f"'{sender.get('actor_id')}'",
            "the receiver acks its own packets; relay the original packet "
            "unchanged or send a new one",
        )
    delivered_dir.mkdir(parents=True, exist_ok=True)
    dest_path = delivered_dir / src_path.name
    os.replace(src_path, dest_path)
    if args.json:
        print(
            json.dumps(
                {
                    "ok": True,
                    "packet_id": packet_id,
                    "via": via,
                    "path": str(dest_path),
                },
                ensure_ascii=False,
            )
        )
    else:
        print(f"[OK] Packet {packet_id} delivered via {via}: {dest_path}")
    return 0


# ---------------------------------------------------------------------------
# Subcommand: serve — Claude Code MCP Channel Provider
# ---------------------------------------------------------------------------
def _truncate_channel_content(subject: str, body: str) -> str:
    content = f"{subject}\n\n{body}"
    if len(content) <= MAX_CHANNEL_CONTENT_LEN:
        return content
    keep = MAX_CHANNEL_CONTENT_LEN - len(TRUNCATION_MARKER)
    return content[:keep] + TRUNCATION_MARKER


def _build_channel_meta(packet: Dict[str, Any]) -> Dict[str, str]:
    from_info = packet.get("from") if isinstance(packet.get("from"), dict) else {}
    to_info = packet.get("to") if isinstance(packet.get("to"), dict) else {}
    meta: Dict[str, str] = {
        "packet_id": str(packet.get("packet_id") or ""),
        "kind": str(packet.get("kind") or ""),
        "from_role": str(from_info.get("role") or ""),
        "from_actor": str(from_info.get("actor_id") or ""),
        "authority": str(packet.get("authority") or "notify_only"),
        "to_role": str(to_info.get("role") or ""),
    }
    skill = packet.get("skill")
    if skill is not None and str(skill):
        meta["skill"] = str(skill)
    plan_ref = packet.get("plan_ref")
    if plan_ref is not None and str(plan_ref):
        meta["plan_ref"] = str(plan_ref)
    return meta


class ChannelServer:
    """Newline-delimited JSON-RPC 2.0 MCP server declaring claude/channel."""

    def __init__(
        self,
        repo_root: Path,
        role_id: str,
        actor_id: str,
        installation_id: str,
        registry: Dict[str, Any],
        in_stream: TextIO,
        out_stream: TextIO,
        err_stream: TextIO,
        poll_ms: int = 1000,
    ) -> None:
        self.repo_root = repo_root
        self.role_id = role_id
        self.actor_id = actor_id
        self.installation_id = installation_id
        self.registry = registry
        self.in_stream = in_stream
        self.out_stream = out_stream
        self.err_stream = err_stream
        self.poll_interval = max(poll_ms, 1) / 1000.0

        self._write_lock = threading.Lock()
        self._poll_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._poller: Optional[threading.Thread] = None
        self._bad_files: set[str] = set()

    def _log(self, message: str) -> None:
        try:
            self.err_stream.write(f"[handoff-channel] {message}\n")
            self.err_stream.flush()
        except OSError:
            pass

    def _send_json(self, payload: Dict[str, Any]) -> None:
        line = json.dumps(payload, ensure_ascii=False) + "\n"
        with self._write_lock:
            self.out_stream.write(line)
            self.out_stream.flush()

    def _send_result(self, req_id: Any, result: Dict[str, Any]) -> None:
        self._send_json({"jsonrpc": "2.0", "id": req_id, "result": result})

    def _send_error(self, req_id: Any, code: int, message: str) -> None:
        self._send_json(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": code, "message": message},
            }
        )

    def _start_poller(self) -> None:
        with self._poll_lock:
            if self._poller is not None:
                return
            self._poller = threading.Thread(
                target=self._poll_loop, name="handoff-poller", daemon=True
            )
            self._poller.start()

    def _deliver_pending(self) -> None:
        inbox_dir, delivered_dir = _role_dirs(self.repo_root, self.role_id)
        for path in _iter_packet_files(inbox_dir):
            if self._stop_event.is_set():
                return
            if path.name in self._bad_files:
                continue
            packet = _read_packet_file(path)
            if packet is None:
                self._bad_files.add(path.name)
                self._log(f"skipping unreadable/malformed packet file: {path.name}")
                continue
            subject = str(packet.get("subject") or "")
            body = str(packet.get("body") or "")
            notification = {
                "jsonrpc": "2.0",
                "method": "notifications/claude/channel",
                "params": {
                    "content": _truncate_channel_content(subject, body),
                    "meta": _build_channel_meta(packet),
                },
            }
            delivered_dir.mkdir(parents=True, exist_ok=True)
            dest = delivered_dir / path.name
            # At-least-once: send first, mark afterwards. A crash between the two
            # re-sends the packet on the next start (the receiver de-duplicates by
            # packet_id); the reverse order could lose a packet silently.
            try:
                self._send_json(notification)
            except OSError as exc:
                self._log(f"stdout write failed while delivering {path.name}: {exc}")
                self._stop_event.set()
                return
            try:
                os.replace(path, dest)
            except FileNotFoundError:
                continue
            except OSError as exc:
                # Sent but still pending on disk: stop instead of re-sending it
                # on every poll; the receiver can `ack` it by hand.
                self._log(f"sent but not moved to delivered/: {path.name}: {exc}")
                self._stop_event.set()
                return

    def _poll_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self._deliver_pending()
            except Exception as exc:  # keep poller alive on unexpected fs glitches
                self._log(f"poller error: {exc}")
            self._stop_event.wait(self.poll_interval)

    def _handle_handoff_reply(self, arguments: Any) -> Dict[str, Any]:
        if not isinstance(arguments, dict):
            return {
                "content": [{"type": "text", "text": "arguments must be an object"}],
                "isError": True,
            }
        allowed_keys = {"packet_id", "text", "verdict"}
        extra = set(arguments.keys()) - allowed_keys
        if extra:
            return {
                "content": [
                    {
                        "type": "text",
                        "text": f"unexpected argument(s): {', '.join(sorted(extra))}",
                    }
                ],
                "isError": True,
            }
        packet_id = arguments.get("packet_id")
        text = arguments.get("text")
        verdict = arguments.get("verdict")
        if not isinstance(packet_id, str) or not packet_id.strip():
            return {
                "content": [{"type": "text", "text": "packet_id must be a non-empty string"}],
                "isError": True,
            }
        if not isinstance(text, str) or not text.strip():
            return {
                "content": [{"type": "text", "text": "text must be a non-empty string"}],
                "isError": True,
            }
        body = text.replace("\r\n", "\n").replace("\r", "\n")
        if len(body) > MAX_BODY_LEN or "\x00" in body:
            return {
                "content": [
                    {
                        "type": "text",
                        "text": f"text must be <= {MAX_BODY_LEN} chars without null bytes",
                    }
                ],
                "isError": True,
            }
        if verdict is not None and verdict not in ("pass", "fail", "info"):
            return {
                "content": [
                    {
                        "type": "text",
                        "text": f"invalid verdict {verdict!r}; expected pass, fail, or info",
                    }
                ],
                "isError": True,
            }

        packet_id = packet_id.strip()
        inbox_dir, delivered_dir = _role_dirs(self.repo_root, self.role_id)
        # The poller may still be moving the file inbox -> delivered right
        # after the notification went out (at-least-once order): look in both
        # places and give the move a moment instead of reporting "unknown".
        found = None
        for _ in range(25):
            found = _find_packet(delivered_dir, packet_id) or _find_packet(inbox_dir, packet_id)
            if found is not None:
                break
            time.sleep(0.02)
        if found is None:
            return {
                "content": [
                    {
                        "type": "text",
                        "text": f"Unknown packet_id '{packet_id}' in {self.role_id} delivered/ or inbox/",
                    }
                ],
                "isError": True,
            }
        _, original = found
        orig_from = original.get("from")
        target_role = orig_from.get("role") if isinstance(orig_from, dict) else None
        if (
            not isinstance(target_role, str)
            or not ROLE_ID_RE.match(target_role)
            or target_role not in (self.registry.get("roles") or {})
        ):
            return {
                "content": [
                    {
                        "type": "text",
                        "text": f"Original packet sender role {target_role!r} is not a valid registered role",
                    }
                ],
                "isError": True,
            }

        orig_subject = str(original.get("subject") or "").replace("\r", " ").replace("\n", " ")
        reply_subject = f"Re: {orig_subject}"[:MAX_SUBJECT_LEN]
        reply_facts: Dict[str, str] = {"verdict": str(verdict)} if verdict is not None else {}
        new_id = _generate_packet_id()
        reply_packet, filename = _build_packet(
            kind="reply",
            packet_id=new_id,
            in_reply_to=packet_id,
            from_role=self.role_id,
            from_actor=self.actor_id,
            from_installation=self.installation_id,
            to_role=target_role,
            skill=None,
            authority="notify_only",
            plan_ref=None,
            subject=reply_subject,
            body=body,
            facts=reply_facts,
        )
        target_inbox, _ = _role_dirs(self.repo_root, target_role)
        written = _atomic_write_packet(target_inbox, filename, reply_packet)
        return {
            "content": [
                {
                    "type": "text",
                    "text": f"Reply {new_id} queued for {target_role}: {written}",
                }
            ],
            "isError": False,
        }

    def _handle_message(self, msg: Any) -> None:
        if not isinstance(msg, dict):
            self._log(f"ignoring non-object JSON-RPC payload: {type(msg).__name__}")
            return
        method = msg.get("method")
        has_id = "id" in msg
        req_id = msg.get("id")
        params = msg.get("params")

        if method == "notifications/initialized":
            self._start_poller()
            return

        if not has_id:
            # Other notifications are ignored per contract.
            return

        if method == "initialize":
            client_version = None
            if isinstance(params, dict):
                pv = params.get("protocolVersion")
                if isinstance(pv, str) and pv.strip():
                    client_version = pv.strip()
            self._send_result(
                req_id,
                {
                    "protocolVersion": client_version or DEFAULT_PROTOCOL_VERSION,
                    "capabilities": {
                        "experimental": {"claude/channel": {}},
                        "tools": {},
                    },
                    "serverInfo": SERVER_INFO,
                    "instructions": INSTRUCTIONS,
                },
            )
            return

        if method == "ping":
            self._send_result(req_id, {})
            return

        if method == "tools/list":
            self._send_result(req_id, {"tools": [HANDOFF_REPLY_TOOL]})
            return

        if method == "tools/call":
            if not isinstance(params, dict):
                self._send_error(req_id, -32602, "tools/call params must be an object")
                return
            tool_name = params.get("name")
            if tool_name != "handoff_reply":
                self._send_error(req_id, -32602, f"Unknown tool: {tool_name!r}")
                return
            result = self._handle_handoff_reply(params.get("arguments", {}))
            self._send_result(req_id, result)
            return

        self._send_error(req_id, -32601, f"Method not found: {method!r}")

    def run(self) -> int:
        try:
            while not self._stop_event.is_set():
                line = self.in_stream.readline()
                if line == "":
                    break
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    msg = json.loads(stripped)
                except json.JSONDecodeError as exc:
                    self._log(f"malformed JSON line ignored: {exc}")
                    continue
                self._handle_message(msg)
        finally:
            self._stop_event.set()
            with self._poll_lock:
                poller = self._poller
            if poller is not None and poller.is_alive():
                poller.join(timeout=2.0)
        return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    if args.poll_ms is not None and args.poll_ms < 1:
        raise HandoffRelayRefusal(
            HANDOFFS_REF,
            "--poll-ms must be a positive integer",
            "--poll-ms >= 1",
            f"--poll-ms={args.poll_ms}",
            "pass a positive millisecond polling interval",
        )
    repo_root = _require_repo_root(args.repo_root)
    registry = _load_and_validate_registry(repo_root)
    _require_relay_enabled(registry)
    role_id = _require_valid_role(registry, args.role, "--role")
    _, actor_role, actor_inst = _require_admitted_actor(registry, args.from_actor)
    if actor_role != role_id:
        raise HandoffRelayRefusal(
            REGISTRY_REF,
            "--from-actor role does not match --role",
            f"an admitted binding for role '{role_id}'",
            f"--from-actor resolves to role '{actor_role}'",
            "pass the actor_id belonging to --role",
        )

    server = ChannelServer(
        repo_root=repo_root,
        role_id=role_id,
        actor_id=args.from_actor.strip(),
        installation_id=actor_inst,
        registry=registry,
        in_stream=sys.stdin,
        out_stream=sys.stdout,
        err_stream=sys.stderr,
        poll_ms=args.poll_ms,
    )
    return server.run()


# ---------------------------------------------------------------------------
# Subcommand: doctor (with in-process protocol self-test)
# ---------------------------------------------------------------------------
class _QueueStream:
    """In-memory line stream backed by queue.Queue for in-process self-test."""

    def __init__(self) -> None:
        self._q: queue.Queue[Optional[str]] = queue.Queue()
        self._closed = False

    def write(self, data: str) -> int:
        if not self._closed:
            self._q.put(data)
        return len(data)

    def flush(self) -> None:
        return None

    def readline(self, timeout: float = 5.0) -> str:
        try:
            item = self._q.get(timeout=timeout)
        except queue.Empty:
            return ""
        if item is None:
            return ""
        return item

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            self._q.put(None)


def _check_path_writable_readonly(target: Path) -> Tuple[bool, Path]:
    """Check whether `target` (or its nearest existing ancestor) is writable
    without creating any files or directories."""
    probe = target
    while not probe.exists() and probe.parent != probe:
        probe = probe.parent
    return os.access(probe, os.W_OK), probe


def _run_protocol_self_test() -> None:
    """Exercise ChannelServer end-to-end inside an isolated temp directory."""
    with tempfile.TemporaryDirectory(prefix="handoff_selftest_") as tmpdir:
        tmp_root = Path(tmpdir).resolve()
        sender_actor = "selftest/app::claude-code::cc-main::role-sender"
        receiver_actor = "selftest/app::claude-code::cc-main::role-receiver"
        registry: Dict[str, Any] = {
            "schema_version": "1.1.0",
            "project_id": "selftest/app",
            "installations": {
                "cc-main": {"harness_id": "claude-code", "status": "active"}
            },
            "roles": {
                "role-sender": {
                    "bindings": {
                        "cc-main": {"actor_id": sender_actor, "status": "active"}
                    }
                },
                "role-receiver": {
                    "bindings": {
                        "cc-main": {"actor_id": receiver_actor, "status": "active"}
                    }
                },
            },
            "scenario": {"profile": "active_development", "handoff_relay": "enabled"},
        }

        c2s = _QueueStream()
        s2c = _QueueStream()
        err = _QueueStream()
        server = ChannelServer(
            repo_root=tmp_root,
            role_id="role-receiver",
            actor_id=receiver_actor,
            installation_id="cc-main",
            registry=registry,
            in_stream=c2s,  # type: ignore[arg-type]
            out_stream=s2c,  # type: ignore[arg-type]
            err_stream=err,  # type: ignore[arg-type]
            poll_ms=20,
        )
        srv_thread = threading.Thread(target=server.run, daemon=True)
        srv_thread.start()

        try:
            # 1. initialize
            c2s.write(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {"protocolVersion": "2025-06-18"},
                    }
                )
                + "\n"
            )
            init_resp = json.loads(s2c.readline(timeout=3.0))
            if (
                init_resp.get("result", {})
                .get("capabilities", {})
                .get("experimental", {})
                .get("claude/channel")
                != {}
            ):
                raise RuntimeError("self-test: initialize missing claude/channel capability")

            # 2. notifications/initialized + deliver one packet
            pkt_id = _generate_packet_id()
            pkt, fname = _build_packet(
                kind="handoff",
                packet_id=pkt_id,
                in_reply_to=None,
                from_role="role-sender",
                from_actor=sender_actor,
                from_installation="cc-main",
                to_role="role-receiver",
                skill=None,
                authority="notify_only",
                plan_ref=None,
                subject="Doctor self-test",
                body="Self-test packet body.",
                facts={},
            )
            recv_inbox, recv_delivered = _role_dirs(tmp_root, "role-receiver")
            _atomic_write_packet(recv_inbox, fname, pkt)

            c2s.write(
                json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n"
            )
            notif = json.loads(s2c.readline(timeout=3.0))
            if notif.get("method") != "notifications/claude/channel":
                raise RuntimeError(f"self-test: expected channel notification, got {notif!r}")
            if notif.get("params", {}).get("meta", {}).get("packet_id") != pkt_id:
                raise RuntimeError("self-test: notification packet_id mismatch")
            # At-least-once delivery: the notification goes out first and the
            # move to delivered/ follows immediately; give it a moment.
            moved = False
            for _ in range(300):
                if (recv_delivered / fname).is_file():
                    moved = True
                    break
                time.sleep(0.01)
            if not moved:
                raise RuntimeError("self-test: packet was not moved to delivered/")

            # 3. tools/list
            c2s.write(
                json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}) + "\n"
            )
            tools_resp = json.loads(s2c.readline(timeout=3.0))
            tools = tools_resp.get("result", {}).get("tools", [])
            if len(tools) != 1 or tools[0].get("name") != "handoff_reply":
                raise RuntimeError(f"self-test: unexpected tools/list response: {tools_resp!r}")

            # 4. tools/call (handoff_reply)
            c2s.write(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "tools/call",
                        "params": {
                            "name": "handoff_reply",
                            "arguments": {
                                "packet_id": pkt_id,
                                "text": "Self-test reply ok.",
                                "verdict": "pass",
                            },
                        },
                    }
                )
                + "\n"
            )
            call_resp = json.loads(s2c.readline(timeout=3.0))
            if call_resp.get("result", {}).get("isError") is not False:
                raise RuntimeError(f"self-test: handoff_reply failed: {call_resp!r}")
            sender_inbox, _ = _role_dirs(tmp_root, "role-sender")
            if len(_iter_packet_files(sender_inbox)) != 1:
                raise RuntimeError("self-test: reply packet missing from sender inbox/")
        finally:
            c2s.close()
            srv_thread.join(timeout=3.0)


def _recorded_chats_lines(repo_root: Path, installation_id: str) -> List[str]:
    """Wave S: the role chats manage launched on an installation — the
    ``launch.roles`` of its latest manage report. ``doctor`` only states them;
    an unreadable report is reported, never raised."""
    none = "Recorded chats: none"
    try:
        report_path, report = find_latest_report(repo_root, installation_id, "manage")
    except (ValueError, OSError):
        return [f"{none} (the manage report directory is unreadable)"]
    if report_path is None:
        return [f"{none} (no manage report for installation {installation_id})"]
    if report is None:
        return [f"{none} (the latest manage report is unreadable: {report_path})"]
    # find_latest_report returns validated reports only: a present launch
    # section has the closed shape of Wave S (dict roles, dict records).
    launch = report.get("launch")
    roles = launch.get("roles") if isinstance(launch, dict) else None
    if not isinstance(roles, dict) or not roles:
        return [f"{none} (the latest manage report records no launch)"]
    lines = [f"Recorded chats (latest manage report, installation {installation_id}):"]
    for role_id in sorted(roles, key=str):
        record = roles[role_id]
        session_id = record.get("session_id")
        if session_id:
            lines.append(f"  {role_id}  {session_id}  {record.get('activation')}")
        else:
            lines.append(f"  {role_id}  (no chat: {record.get('activation')})")
    return lines


def _launch_record_lines(
    repo_root: Path, installation_id: str, effective: Dict[str, str]
) -> List[str]:
    """Wave U: the interaction mode of the latest launch record next to the
    effective mode of the installation. Stated when it matters — under
    chain, or when the two differ. A difference is reported, never repaired:
    the registry and the launch record keep their values."""
    report_path, report, launch = _launch_record(repo_root, installation_id)
    if launch is not None:
        # A validated report names a mode or no key; absent means route.
        recorded = launch.get("interaction_mode", "route")
        head = (
            f"Launch record: {recorded} (run {report.get('run_id')}, "
            f"installation {installation_id})"
        )
        if recorded == effective["mode"]:
            return [f"{head} - matches the effective mode"]
        return [
            f"{head} - DIFFERS from the effective mode {effective['mode']}: the role "
            "chats were launched under another mode; relaunch the team "
            "(relaunch-team) or change the mode through manage-meta-project"
        ]
    if effective["mode"] != "chain":
        return []
    if report_path is None:
        why = f"no manage report for installation {installation_id}"
    elif report is None:
        why = f"the latest manage report is unreadable: {report_path}"
    else:
        why = "the latest manage report records no launch"
    return [f"Launch record: none ({why}) - chain needs role chats launched under chain"]


def _native_provider_lines(
    repo_root: Optional[Path],
    registry: Optional[Dict[str, Any]],
    located: Optional[Tuple[Dict[str, Any], str, str]],
) -> List[str]:
    """Wave S: what ``doctor`` states about native sessions — the dispatcher
    binding of the actor's installation, the provider it enables, and the
    chats manage launched on it. Wave U adds the effective interaction mode
    (resolved the way the inspector resolves it, never the raw registry key)
    and the mode of the latest launch record. Read-only in every state."""
    if located is None or registry is None:
        context = "actor unresolved" if registry is not None else "no registry"
        return [
            f"Dispatcher binding: unknown ({context})",
            f"Interaction mode: unknown ({context})",
            f"Native session provider: none ({context})",
            f"Recorded chats: none ({context})",
        ]
    _, _, inst_id = located
    binding, source = _declared_dispatcher_binding(registry, inst_id)
    if binding == "orchestrator-hosted":
        provider = "zcode-session (delivers into a launched role chat)"
    else:
        provider = "none (the dispatcher binding is not orchestrator-hosted)"
    mode = resolve_interaction_mode(registry, inst_id)
    mode_line = (
        f"Interaction mode: {mode['mode']} (installation {inst_id}, source: {mode['source']})"
    )
    if mode["note"]:
        mode_line += f" - {mode['note']}"
    lines = [
        f"Dispatcher binding: {binding} (installation {inst_id}, source: {source})",
        mode_line,
        f"Native session provider: {provider}",
    ]
    if repo_root is None:
        lines.append("Recorded chats: none (no repository)")
    else:
        lines.extend(_recorded_chats_lines(repo_root, inst_id))
        lines.extend(_launch_record_lines(repo_root, inst_id, mode))
    return lines


def _cmd_doctor(args: argparse.Namespace) -> int:
    repo_root = resolve_repo_root(args.repo_root)
    if repo_root is None:
        print("Repository root: not found (.agents/meta-project.json missing)")
        print("Relay policy: disabled (source: default)")
        for line in _native_provider_lines(None, None, None):
            print(line)
        return 0

    registry, load_error = load_registry(repo_root)
    if load_error or registry is None:
        print(f"Repository root: {repo_root}")
        print(f"Registry status: error ({load_error})")
        print("Relay policy: disabled (source: default)")
        for line in _native_provider_lines(repo_root, None, None):
            print(line)
        return 0

    policy_info = resolve_handoff_relay_policy(registry)
    inbox_root = repo_root / HANDOFFS_REL
    writable, checked_ancestor = _check_path_writable_readonly(inbox_root)

    actor_id = args.from_actor.strip()
    located = locate_binding(registry, actor_id)
    if located is not None:
        binding, role_id, inst_id = located
        denial = evaluate_actor_admission(registry, dict(binding, installation_id=inst_id))
        admission_status = "admitted" if denial is None else f"not admitted ({denial})"
        snippet_role = role_id
    else:
        role_id = "<unresolved>"
        admission_status = "unresolved"
        snippet_role = "<role_id>"

    script_abs = Path(__file__).resolve().as_posix()
    mcp_snippet = {
        "command": "python",
        "args": [
            script_abs,
            "serve",
            "--role",
            snippet_role,
            "--from-actor",
            actor_id,
            "--repo-root",
            str(repo_root),
        ],
    }

    print(f"Relay policy: {policy_info['policy']} (source: {policy_info['source']})")
    print(
        f"Inbox root: {inbox_root} "
        f"(writable: {'yes' if writable else 'no'}, checked: {checked_ancestor})"
    )
    print(f"Actor: {actor_id} -> role: {role_id} ({admission_status})")
    for line in _native_provider_lines(repo_root, registry, located):
        print(line)
    print("Claude Code .mcp.json entry:")
    print(json.dumps(mcp_snippet, indent=2, ensure_ascii=False))
    print("Caveats:")
    print("  - Claude Code channels are a research preview; the protocol may change.")
    print(
        "  - Start the session with the channel named in --channels "
        "(custom servers: --dangerously-load-development-channels server:<name>)."
    )
    print("  - Interactive sessions only (not available in non-interactive/headless runs).")

    if policy_info["policy"] != "enabled":
        print(
            "[INFO] Handoff relay is disabled; no files were created and "
            "live relay commands will refuse until enabled."
        )
        return 0

    _run_protocol_self_test()
    print("[OK] protocol self-test passed")
    return 0


# ---------------------------------------------------------------------------
# Argument parser and entrypoint
# ---------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Meta-project handoff packet inbox and Claude Code MCP channel provider."
        )
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_send = sub.add_parser("send", help="Queue a handoff packet for a target role")
    p_send.add_argument("--from-actor", required=True, help="Qualified sender actor_id")
    p_send.add_argument("--to-role", required=True, help="Target role id")
    p_send.add_argument("--skill", default=None, help="Optional skill directory name")
    p_send.add_argument("--subject", required=True, help="Single-line subject (1..200 chars)")
    p_send.add_argument("--body", default=None, help="Packet body text (1..16384 chars)")
    p_send.add_argument(
        "--body-file", default=None, help="UTF-8 file containing the packet body"
    )
    p_send.add_argument(
        "--facts-json",
        default=None,
        help="JSON object string or path to a JSON file of scalar facts",
    )
    p_send.add_argument("--plan-ref", default=None, help="Optional plan reference")
    # Wave U: the chain protocol (skills/relay-handoff/references/chain-protocol.md)
    p_send.add_argument(
        "--kind",
        default="handoff",
        choices=PACKET_KINDS,
        help="Packet kind: handoff (default), escalation or rework",
    )
    p_send.add_argument(
        "--roster",
        default=None,
        help=(
            "Launched role chats of the task: JSON array of {role, session_id} "
            "inline or as a path to a JSON file"
        ),
    )
    p_send.add_argument(
        "--attempt",
        default=None,
        help=f"Fix round of the packet, 1..{FIX_ROUNDS} (any round on an escalation)",
    )
    p_send.add_argument(
        "--mode",
        default=None,
        choices=VALID_INTERACTION_MODES,
        help=(
            "Interaction mode of the task; set by the recorded dispatcher on "
            "its first packet only"
        ),
    )
    p_send.add_argument("--repo-root", default=None, help="Repository root path")
    p_send.add_argument(
        "--dry-run", action="store_true", help="Print packet and target path without writing"
    )
    p_send.add_argument("--json", action="store_true", help="Emit JSON output")

    p_list = sub.add_parser("list", help="List handoff packets for a role")
    p_list.add_argument("--role", required=True, help="Role id")
    p_list.add_argument(
        "--include-delivered",
        action="store_true",
        help="Include delivered packets after pending ones",
    )
    p_list.add_argument("--repo-root", default=None, help="Repository root path")
    p_list.add_argument("--json", action="store_true", help="Emit JSON array")

    p_read = sub.add_parser("read", help="Print the body of a handoff packet")
    p_read.add_argument("--role", required=True, help="Role id")
    p_read.add_argument("--packet", required=True, help="Packet id (h-...)")
    p_read.add_argument("--repo-root", default=None, help="Repository root path")
    p_read.add_argument(
        "--json", action="store_true", help="Print the whole packet, not only its body"
    )

    p_ack = sub.add_parser("ack", help="Move a pending packet from inbox/ to delivered/")
    p_ack.add_argument("--role", required=True, help="Role id")
    p_ack.add_argument("--packet", required=True, help="Packet id (h-...)")
    p_ack.add_argument("--repo-root", default=None, help="Repository root path")

    p_delivered = sub.add_parser(
        "delivered",
        help="Sender-side: move a packet the sender delivered to delivered/",
    )
    p_delivered.add_argument("--from-actor", required=True, help="Qualified sender actor_id")
    p_delivered.add_argument("--role", required=True, help="Role id the packet is addressed to")
    p_delivered.add_argument("--packet", required=True, help="Packet id (h-...)")
    p_delivered.add_argument(
        "--via",
        required=True,
        help="Sender-side provider that pushed the packet (zcode-session)",
    )
    p_delivered.add_argument("--repo-root", default=None, help="Repository root path")
    p_delivered.add_argument("--json", action="store_true", help="Emit JSON output")

    p_serve = sub.add_parser(
        "serve", help="Run the stdio JSON-RPC 2.0 Claude Code channel provider"
    )
    p_serve.add_argument("--role", required=True, help="Role id whose inbox to watch")
    p_serve.add_argument("--from-actor", required=True, help="Qualified actor_id for replies")
    p_serve.add_argument("--repo-root", default=None, help="Repository root path")
    p_serve.add_argument(
        "--poll-ms",
        type=int,
        default=1000,
        help="Inbox polling interval in milliseconds (default: 1000)",
    )

    p_doctor = sub.add_parser(
        "doctor", help="Inspect relay state, print registration snippet, and self-test"
    )
    p_doctor.add_argument("--from-actor", required=True, help="Qualified actor_id")
    p_doctor.add_argument("--repo-root", default=None, help="Repository root path")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else 1

    dispatch = {
        "send": _cmd_send,
        "list": _cmd_list,
        "read": _cmd_read,
        "ack": _cmd_ack,
        "delivered": _cmd_delivered,
        "serve": _cmd_serve,
        "doctor": _cmd_doctor,
    }
    try:
        return dispatch[args.command](args)
    except HandoffRelayRefusal as exc:
        envelope = _error_envelope(
            REFUSED_CODE,
            exc.file_ref,
            exc.reason,
            exc.expected,
            exc.actual,
            exc.next_step,
        )
        print(envelope, file=sys.stderr)
        for detail in exc.details:
            print(detail, file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"[ERROR] Unexpected handoff_channel failure: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
