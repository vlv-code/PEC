# Session Launch — Reference (Wave S, `manage-meta-project`)

One launch algorithm, three callers. It brings a role chat to life on this harness: creates it, makes the role confirm its identity, and records the result. The handoff packet stays the unit of work between roles; this reference changes nothing about that.

## Callers

| Caller | When | Writes a manage report |
| :--- | :--- | :--- |
| `manage-meta-project` Phase 5 | first deployment under `orchestrator-hosted` | yes, with the `launch` section |
| the relaunch flow | the owner replaces stale role chats | yes, with an empty `changes[]` |
| the intake dispatcher | a recorded role chat was lost | no — it reports to the user |

## Preconditions — refuse otherwise

1. The target installation's registry block reads `orchestration.dispatcher_binding: orchestrator-hosted` (`python scripts/inspect_meta_project.py --json`).
2. The role has an active binding on this installation and a generated `.agents/team/<role_id>/system_prompt.md`.
3. A model default exists for the role: `launch.models` of the latest manage report. A missing or disabled model is named to the user, never substituted silently.
4. No live chat is recorded for the role, or this is an explicit relaunch.
5. This session exposes the harness's session tools (ZCode: `ListProjects`, `ListModels`, `CreateSession`, `SendToSession`, `WaitSessions`, `ReadSession`, `InterruptSession`) and the user authorized the deployment.
6. Every stored prompt to be sent still carries every rule of the template: `python scripts/sync_templates.py --check --prompts` reports 0 drift. A drift is repaired by `python scripts/sync_templates.py --write --prompts` before the launch, never by hand; a prompt the mechanism refuses is the user's decision, and that role is launched as `skipped` until it is taken.

## Per role

1. Compose the prompt: the role's `system_prompt.md` verbatim, a blank line, then the activation block below with `<ACTOR_ID>` filled in. For the intake dispatcher append one line: `You are the entry point for this installation: the user sends requests here, and you route them by handoff packets through the zcode-session provider of relay-handoff.`
2. `ListProjects`, then `CreateSession(project, prompt, model = <the role's default>)`. A refusal such as `Model selection is missing or ambiguous` means the model id is not selectable on this host, even if `ListModels` lists it (observed 2026-12-07 for plan rows): record the role as `failed` with the refusal text and name the model to the user. Never pick another model for the role.
3. `RenameSession` to `[mp:<installation_id>] <Role title>` — findability only; never infer identity from a title.
4. `WaitSessions` on the returned operation: `timeoutMs` 300000, at most three rounds.
5. `ReadSession(view = "messages")` and take the last assistant message that has text. A line that starts with `ACTIVATED |` is success; anything else is not. The `summary` view carries no message text, and tool output is never visible to the launcher — the verdict line is the contract.
6. Not activated and the chat is idle: one `SendToSession(sessionId, "продолжай: <what is missing>")`, then step 4 again. Once.
7. `needs_attention`: stop. The chat waits for the user; list it under manual actions.

### Activation block

```
ACTIVATION (meta-project). Before any other work:
1. Read AGENTS.md and the knowledge slices (ground-meta-project).
2. Run: python scripts/verify_identity.py --check --actor <ACTOR_ID>
   and confirm that it resolves to your own actor_id.
3. Reply with exactly one line:
   ACTIVATED | <actor_id> | identity=<N> errors | state=<STATE> | session_tools=<comma-separated tool names, or none>
   or ACTIVATION_FAILED | <reason>.
4. Then wait for the first task. Do not start work. Do not write telemetry.
```

## Interaction mode at launch

`route` is the shipped loop and needs no evidence. `chain` is admitted only on capability this launch has seen — no role chat exists at init, so the check cannot live there.

1. Read the effective mode of the installation: the `interaction_mode` block of `python scripts/inspect_meta_project.py --json` (`mode`, `source`, `note`), never the raw registry key — the resolver has already turned a `chain` that cannot run into `route`. Under `route` go straight on; the verdict still carries the tools.
2. The activation verdict of every chat ends with `session_tools=` and the session tools that chat can see. Under `chain` all four must be named by every chat of the deployment, dispatcher and roles alike: `SendToSession`, `OpenSession`, `WaitSessions`, `ReadSession`.
3. All four everywhere: record `launch.interaction_mode: chain`. Any chat names fewer: the installation falls back to `route` — set `interaction_mode` back to `route` through `set_orchestration` (declared in `changes[]`), record `launch.interaction_mode: route`, name the chat and the missing tools under `remaining_manual_actions`, and tell the user explicitly that `chain` is unavailable on this installation until the capability is evidenced. The chat itself stays launched.

A self-report is a declaration, not a proof: the first refused peer send in a chain stops and escalates (`relay-handoff`); it never falls back silently.

A mode change on a live installation (`set_orchestration`) needs no relaunch — the stored prompt stores no mode. A task already in flight finishes under the mode it started with; the next launch under `chain` runs this check again.

## Rules

- The launcher must never approve a permission for another chat: the session tools cannot do it, and a role must not be hurried past a gate.
- One launch per role at a time. Every chat of a deployment is created by the agent running manage.
- Record every attempt: session id, model, verdict.
- The telemetry row `Role initialization | Role activated` in the profile stays what it always was — deployment paperwork written at materialization. The live fact of activation is the verdict line in the manage report.

## The `launch` section of the manage report

```json
"launch": {
  "binding": "orchestrator-hosted",
  "interaction_mode": "chain",
  "models": {"agent-intake-dispatcher": "<model id>", "agent-dev-lead": "<model id>"},
  "roles": {
    "agent-dev-lead": {
      "session_id": "sess_...",
      "model": "<model id>",
      "activation": "verified",
      "attempts": 1,
      "detail": "ACTIVATED | <actor_id> | identity=0 errors | state=HEALTHY_REGISTERED | session_tools=SendToSession, OpenSession, WaitSessions, ReadSession"
    }
  }
}
```

- `interaction_mode` is the mode actually launched, `route` or `chain`; it has to equal the effective mode the local registry resolves — `python scripts/manage_reports.py manage --action create` refuses a mismatch.
- `activation` is one of `verified`, `needs_attention`, `failed`, `skipped`. A `skipped` role carries no `session_id`.
- `models` and `roles` cover the same roles, each role's `model` equals its default, and every launched role is bound on the report's installation.
- `python scripts/manage_reports.py manage --action create` refuses a malformed section (`validate_launch_section` in `scripts/_report_models.py`).
- Session ids are host-local: verify that the chat still exists before using it.
- The latest report is the source of the model defaults: `python scripts/manage_reports.py latest --installation <installation_id> --type manage --json`.

## After the launch

Report to the user: a table of role, model, chat and status; the dispatcher chat as the entry point; every `needs_attention` chat as a manual action. Say which model ids (provider and plan names) the report now contains.
