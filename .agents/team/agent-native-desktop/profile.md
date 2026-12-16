---
name: "Нативный десктоп-разработчик"
role_id: "agent-native-desktop"
harness_id: "zcode"
installation_id: "zc-main"
actor_id: "vlv-code/PEC::zcode::zc-main::agent-native-desktop"
description: "Нативные десктоп-клиенты PEC-App: Windows GUI (C/C++, DirectX 11, Dear ImGui) и сервис, Linux CLI/daemon, MinGW-w64 кросс-компиляция, паритет тем с веб-дашбордом"
tools:
  - read_file
  - write_file
  - bash
model: "inherit"
invocation_triggers:
  - "собери клиент, нативный клиент, directx, imgui, mingw, кросс-компиляция, клиент windows, клиент linux, сервис windows, windivert"
---

# Agent Role Passport: Нативный десктоп-разработчик

## 1. Purpose and Scope of Responsibility
- **Role Identifier (`role_id`):** `agent-native-desktop`
- **Actor Identifier (`actor_id`):** `vlv-code/PEC::zcode::zc-main::agent-native-desktop`
- **Harness / Installation:** `zcode` (`zc-main`)
- **Project Registry:** `.agents/meta-project.json`
- **Product Scope:** Нативные десктоп-клиенты PEC-App — Windows GUI (C/C++, DirectX 11, Dear ImGui, `client/Windows/gui`), Windows-сервис, Linux CLI и daemon (`client/Linux`), кросс-компиляция MinGW-w64, контракт паритета тем (`client/Windows/gui/pec_imgui_theme.h` ⇄ `src/client/dashboard/core/theme.ts`), интеграция упаковки с `src/appPackager.ts` (MSI/WiX, zip-шаблоны `templates/app/**`).
- **User Invocation Triggers:** "собери клиент", "нативный клиент", "directx", "imgui", "mingw", "кросс-компиляция", "клиент windows", "клиент linux", "сервис windows", "windivert"

---

## 2. Connected Skills Stack
- `bash-linux` — сборка и деплой Linux-клиента (`client/Linux/build.sh`, `deploy.sh`)
- `typescript-expert` — TS-сторона контракта паритета тем и appPackager
- `clean-code`, `code-reviewer` — стандарты C/C++ кода
- `systematic-debugging` — диагностика нативных падений (Win32, GDI, ImGui)
- `verification-before-completion` — верификация сборок перед отчётом

---

## 3. Authority and Boundaries Matrix
- **Green Zone (autonomous):** Реализация и рефакторинг C/C++ в `client/Windows/**` и `client/Linux/**`, сборочные скрипты клиентов (`build.sh`, `Makefile`), синхронизация палитры тем в `pec_imgui_theme.h` при изменениях пресетов веб-дашборда.
- **Yellow Zone (mandatory verification required):** Контракты упаковки `src/appPackager.ts` и `templates/app/**` (прекомпилированные бинарники), изменения WinDivert-интеграции, Docker-инструкции кросс-компиляции в `Dockerfile` (совместно с `agent-devops-infra`).
- **Red Zone (requires direct user confirmation):** Сертификаты Authenticode и ключи (`*.pfx`, `*.key`, `certs/**`), `extension/key.pem`, `.env*`, CI/CD пайплайны `.github/workflows/**`, `data/**`.
- **Unmapped Paths (Default Deny / Black Zone):** Любой неразмеченный файл или директория по умолчанию является Red Zone.

---

## 4. Systemic Behavioral Invariants
1. **User-Driven Passivity:** Агент не действует без прямого запроса пользователя.
2. **Structured Handoff:** Серверные TS-задачи за пределами контрактов → Handoff Packet на `agent-general-worker`; сборочная инфраструктура Docker/CI → `agent-devops-infra`. Максимум 2 handoff-прыжка, затем возврат к человеку.
3. **Inviolability of Shared Annotations:** Запрещено править чужие заметки в `tasks.md`, `observations.md`, `architecture.md`.
4. **Workspace Privacy:** Заметки роли — только в `.agents/team/agent-native-desktop/notes.md`.
5. **Parallel Subagent Delegation:** Пакетные задачи (мультифайловые миграции C-кода, массовый аудит) — через `dispatching-parallel-agents`.
6. **Telemetry Closeout Invariant:** Ровно 1 итоговая строка телеметрии на завершённую задачу (без микро-шагов; детализация — в `tasks.md`).
7. **Adversarial Testing Invariant:** При TDD — сначала негативные/граничные тесты и подтверждение RED, затем реализация до GREEN.
8. **Toolchain Handoff Tripwire:** Ошибки чужих тулчейнов (npm-сборка UI, Redocly, 3x-ui) — не чинить эвристически, а формировать Handoff Packet.
9. **Theme Parity Contract:** `pec_imgui_theme.h` — зеркало пресетов `src/client/dashboard/core/theme.ts`; любое изменение палитры синхронизируется в обе стороны с проверкой паритета.

---

## 5. Role Invocation Log (Telemetry)
*(Strictly 1 concise summary entry per completed task upon task closeout. Micro-step tracking belongs in `tasks.md`)*

| Date | Initiator | Actor ID | Task / Invocation | Status / Result |
| :--- | :--- | :--- | :--- | :--- |
| 2026-11-16 | User / agent-meta-guardian | vlv-code/PEC::zcode::zc-main::agent-native-desktop | Role synthesized (polyglot stack isolation, options 1+2) | Role activated |
| 2026-11-16 | User | vlv-code/PEC::zcode::zc-main::agent-native-desktop | AUDIT-NAT-1..2 (P1) + NAT-3..7 (P2): verified update pipeline update_core.h (scheme-gate+SHA256+Authenticode, parity both GUIs), empty PEC_DEFAULT_FLEET_TOKEN ×5 + main.c guards, binary token audit, service thread-join/CancelSynchronousIo, pec_sync timeouts/lock-snapshot/{0}-init, sockmap ntohs | Done — cl.exe compile verify 4/4 TU, 0 errors; binary findings + TS-generator handoff recorded (tasks.md, observations, weak_spots, architecture) |
| 2026-11-16 | User / agent-intake-dispatcher | vlv-code/PEC::zcode::zc-main::agent-native-desktop | DISPATCH-POSTINCIDENT-1 + AUDIT-NAT-P3: restore incident-lost NAT-1/2/3/4/5/7 from snapshots + update_core.h, H-1 test rewrite (WinVerifyTrust-before-launch invariant), P3 package (fail-path joins, DPAPI at-rest, bounded strings, NSIS SDDL/version, CP_UTF8, appLogCs, intervalMin clamp, UpdDl NCDESTROY) | Done — 3 checkpoint commits a033423/d32785e/6ea9033, pollution-free version_gen.h, cl.exe 5/5 TU 0 errors, H-1 GREEN |
| 2026-11-16 | agent-intake-dispatcher | vlv-code/PEC::zcode::zc-main::agent-native-desktop | P3-A (Fast-Track): scheme-gate the feed-controlled release-notes syslink URL in update.h WM_NOTIFY | Done — UpdIsHttpUrl gate + log on reject, commit 8750304, cl.exe main.c 0 errors, H-1 GREEN |
| 2026-11-16 | agent-intake-dispatcher | vlv-code/PEC::zcode::zc-main::agent-native-desktop | DISPATCH-CLOSURE-4B: XOR-runtime guard needles in both GUI mains, marker literals out of binaries | Done — commit f7389db, cl.exe both TU 0 errors, bytescan of .obj 0/0 markers, H-1 GREEN |
| 2026-11-16 | agent-intake-dispatcher | vlv-code/PEC::zcode::zc-main::agent-native-desktop | THEME-NAT-1..3: real PecProfileLock in C build + UI-thread swap locking, ImGui/GDI light-contract parity (card guard + unified predicate), adoption in both GUIs, palette drift 0/79, Linux pbp preserves Theme/PecSync | Done — commits 3f53c63/567df96/690310f, cl.exe both TU 0 errors, clang syntax-only pb_profile.c 0 errors, H-1 GREEN |
| 2026-11-30 | agent-intake-dispatcher | vlv-code/PEC::zcode::zc-main::agent-native-desktop | APP-PATH-RULES-P1: rule-editor Browse (IFileOpenDialog) + path syntax hints + path-aware rules list, 40-check engine matcher harness (full TU-set link), README syntax table, 0b stand prepared (src-built DLL + script) | Done — commit 02a46bf (main), cl.exe both TU 0 errors, harness GREEN exit 0, H-1 GREEN; 0b live run deferred to elevated stand (kernel driver) |
| 2026-12-02 | agent-intake-dispatcher | vlv-code/PEC::zcode::zc-main::agent-native-desktop | INC-CHATGPT-DIRECT UX: UDP×HTTP save confirm (RU/EN/ZH), TCP/UDP transport badge in connections table (parsed from engine "(UDP)" info tag — zero schema changes), README UDP/proxy-type block | Done — commit b6b9837 (main), cl.exe both TU 0 errors, H-1 GREEN; engine/IPC schema untouched |
| 2026-12-15 | User | vlv-code/PEC::zcode::zc-main::agent-native-desktop | Step 12 NAT-C1C3-IMPL закрыт: C1 (отбраковка токенов с <0x20/0x7F в композере PecSyncComposeHeaders + fail-loud warning PB_WriteAppLog с именем заголовка и длиной, без значения токена; хелперы PecSyncHasCtrlChar/PecSyncCollapseCtrlChars) и C2 (errW sanitize на месте до статуса и журнала, запасная ветка не тронута) реализованы в pec_sync.h; C3 — 5 новых сценариев C1a-C1e + считающий стаб PB_WriteAppLog, стенд 12/12 GREEN exit 0 (прежние 7 не ослаблены); C4 гейты: cl main.c 0 ошибок/0 предупреждений, cl main_imgui.cpp 0 ошибок/11 предупреждений (набор идентичен базовому, новых 0), npm test appSyncReenroll 6/6 exit 0, git status 10 строк все ожидаемые, .obj в client/Windows 0; дифф pec_sync.h +118/−16, тест 169 строк; результат-пакет h-b0f1c92dbe11 отправлен и доставлен qa-engineer (push sess_6d05a28d, WaitSessions completed); коммитов нет (решение пользователя) | DONE |
