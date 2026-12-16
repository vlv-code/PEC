# Журнал изменений (CHANGELOG)

Все заметные изменения в проекте **PEC - Proxy Extension Corp** документируются в этом файле.

## [v1.0.10] - 2026-12-16

Десятый патч официального релиза (fixes-by-feedback): петля 401 нативного клиента после переустановки и зачистки реестра (INC-APP401-014).

### 🔧 Исправления
- **APP-REENROLL-CLIENT (be73ab0)**: нативный Windows-клиент (`pec_sync.h`) всегда отправляет `x-fleet-token`, когда он задан, и дополнительно `x-instance-token`; причина отказа сервера (HTTP 401/403) попадает в статус и журнал. Раньше при наличии instance-токена fleet-токен не отправлялся, и после удаления записи на сервере клиент оставался в постоянной петле 401. Токены с управляющими символами не отправляются (предупреждение в журнал без значения), текст ошибки сервера приводится к одной строке.
- **APP-REPAIR-POLICY-IMPL (998fb6a)**: перепривязка после переустановки — при валидном fleet-токене, том же пользователе, включённом AD и записи, молчащей дольше `APP_REPAIR_STALE_DAYS` (по умолчанию 7), сервер выдаёт новый instance-токен; лимит 3 перепривязки за 30 дней (свыше — 409), ручной отзыв не восстанавливается, аудит без полных токенов. Возвращена регистронезависимость сравнения пользователей (регрессия 028ccb2: `SEC-AD-2`, 403 вместо 200).
- **Guard-1**: удаление экземпляра, замеченного за последние 24 часа, возвращает 409 без `?force=1` — на всех трёх маршрутах (`DELETE /api/app/instances/:id`, `DELETE /api/instances/:id`, `POST /api/instances/bulk-delete`; в bulk живые пропускаются); в панели — отдельное подтверждение.
- **Guard-2**: пустой результат AD-синхронизации больше не затирает непустой список разрешённых пользователей (`lastSyncWarning` в `getLastSyncInfo`).
- **APP-SYNC-401-REASON (f13f647, a20a7ff)**: сервер логирует причину отказа 401/403 (`401 reason=…`, `403 reason=…`) без значений токенов.
- **APP-RECOVERY-DOMAIN-FIX (028ccb2)**: сравнение пользователей не зависит от доменного префикса.

### ✨ Добавлено
- **Stale-GC**: `POST /api/instances/gc-stale` (только администратор) удаляет записи с `lastSeen` старше `META_GC_STALE_DAYS` (по умолчанию 90), не более 500 за проход; записи без `lastSeen` не удаляются. Периодическая уборка выключена по умолчанию (`META_GC_SWEEP_ENABLED`).
- **Свежесть lastSeen**: `lastSeen` экземпляра сохраняется на диск (не чаще раза в 5 минут) в обоих путях heartbeat.
- **Env**: `APP_REPAIR_STALE_DAYS` (7, 1..365), `META_GC_STALE_DAYS` (90, 1..3650) — `.env.example`, оба compose, README на двух языках (86bfb5b); `docs/openapi.yaml`: `gc-stale`, параметр `force`, ответ 409.

### 🧪 Tests
- Новые сьюты: `test/appSyncReenroll.test.ts`, `test/appSyncMatrixTails.test.ts`, `test/instancesGuard.test.ts`, `test/adSyncZeroGuard.test.ts` (контракты перепривязки, матрица 401/403/400/429, оба гарда, zero-result AD). Стенд клиента `client/Windows/tests/test_pec_sync_headers.c` — 12 сценариев. Укреплены ассерты `test/openapi.test.ts`, `test/appSync.test.ts`, `test/devicesView.test.ts`, `test/fleetBulkActions.test.ts`.

### ⚠️ Известные ограничения
- Клиенты предыдущих версий при наличии instance-токена fleet-токен не отправляют и сами не восстанавливаются — нужен MSI, собранный обновлённым сервером, либо сброс локального instance-токена.
- Перепривязка требует включённого AD; запись, замеченная менее `APP_REPAIR_STALE_DAYS` назад, не перепривязывается (нужно удаление с `?force=1`).
- Сквозная проверка «живой клиент ↔ сервер» до релиза не выполнялась.

### 📚 Meta
- meta-project framework v1.0.0-beta.7 (180693d, 94805f1, be8214d, b636a39, 524a5ee); ledger и срезы знаний INC-APP401-014 (c727dbb).

## [v1.0.9] - 2026-12-08

Закрывающий поезд волны аудита (fixes-by-feedback).

### 🔒 Security
- **NAT64 + reserved-диапазоны в SSRF-валидации** (fd1d532): IPv6 NAT64-префикс `64:ff9b::/96` (+ RFC 8215/6052 variant) и RFC-зарезервированные диапазоны (`224.0.0.0/4`, `240.0.0.0/4`, `198.18.0.0/15`) декодируются и блокируются — закрыт class SSRF-обходов через IPv6-туннелирование и benchmark-пространства; PAC HMAC: fail-fast при `PAC_REQUIRE_SIGNATURE=true` без `PAC_SIGNING_SECRET`, подпись распространена на ВСЕ параметры URL, фикс «самозалечивания» profileId.
- **SSRF-консолидация** (b7fce8b): валидация извлечена в единый хелпер `fetchSsrfValidatedUrl` — один decode/validate-пайплайн для всех outbound-запросов вместо копий.

### 🧪 Tests
- **Изоляция 7 «грязных» сьютов + purity-guard `data/` + инварианты старта + 429-матрица** (963a91b): устранён класс перекрёстного загрязнения сторов в полном прогоне (EPERM/ETIMEDOUT-транзиенты из леджера).

### 🛠 Quality
- **i18n-parity CI-гейт + удаление legacy `public/dashboard.js` + фикс D-05** (58084ae): login больше не перезапускал дашборд; словари RU/EN проверяются гейтом.

### 📚 Meta
- Docs-волна 2 (1a9547d): headers truth, AD/IPC/system-секции, version sync.

## [v1.0.8] - 2026-12-03

Восьмой патч официального релиза (fixes-by-feedback).

### 🔧 Исправления
- **3XUI-SYNC-READONLY**: `POST /api/proxies/:id/sync` и кнопка «Синхронизировать» в таблице прокси больше не ротируют пароль по умолчанию (`rotatePassword: false`, ротация только при явном `rotatePassword: true`); в `sync3xuiInboundByTag` теперь корректно пробрасывается флаг `insecureTls` панели (или `insecureSkipVerify` из глобальных настроек ротации).
- **SCHEDULER-PANELS-GUARD**: фоновый планировщик ротации (`src/scheduler.ts`) пропускает тики автоматической ротации, если настроены 3x-ui панели и у всех из них `rotationEnabled=false` (добавлены 6 тестов в `test/schedulerPanels.test.ts`).
- **WIN-SYNC-SNAPSHOT**: в нативном Windows-клиенте (`pec_sync.h`, `main.c`, `main_imgui.cpp`) обновления от сервера теперь собираются на heap-снапшоте `syncProf` вместо прямой мутации живого `g_profile` до вызова `UnapplyProfile()` при `WM_APP_RELOAD_PROFILE` (устранена гонка обнуления `nativeIds` и рассинхрон правил при переключении узлов); при смене активного прокси сохраняется `slot0Id` на `cfg[0]`, чтобы корпоративные `PROXY`-правила следовали за выбранным основным шлюзом.

## [v1.0.7] - 2026-11-26

Седьмой патч официального релиза (fixes-by-feedback).

### ✨ Добавлено
- **COMPOSE-ENV-WIRING**: документированные env-переменные теперь реально пробрасываются в контейнер — `ALLOW_INTERNAL_PANEL` + семьи `AD_*` ×11, `CODE_SIGN_*` ×8, misc (LOG_LEVEL/FORMAT, PROXY_HOST/PORT, PROXY_ECHO_URL, PROBE_INSECURE_TLS, PEC_METRICS_PUBLIC, PEC_SYNC_INTERVAL_MIN, PEC_PRIVATE_KEY_PATH/PEM, APP_BUILD_CONFIG/INFO, UPDATE_CHECK_REPO, ADMIN_USERNAME) прокинуты в `environment:` обоих шаблонов (`${VAR:-default}`); HTTP_PORT/HTTPS_PORT помечены host-run only (nginx ports). README: правило двух мест (`.env` + compose `environment:`) с командами проверки проброса. Живой кейс: `ALLOW_INTERNAL_PANEL=true` из `.env` не доходил до контейнера.
- **GEOFILE-GC-DESIGN**: сборка мусора геофайлов — orphan cleanup с refcount-защитой (ссылочные слои защищены от удаления).

### 🔧 Исправления
- **INC-SOCKS5-CHECK**: socks5 probe зависал на keep-alive ответах — probe ждёт socket 'end', keep-alive никогда не закрывает сокет (данные отбрасывались по таймауту).
- **3XUI-SSRF-HINT**: ошибка SSRF в панели теперь содержит remedy-подсказку `ALLOW_INTERNAL_PANEL=true` (для закрытых контуров).

## [v1.0.6] - 2026-11-30

Шестой патч официального релиза (fixes-by-feedback).

### ✨ Добавлено
- **APP-PATH-RULES (фаза 1, P1 — восстановленная возможность ProxyBridge)**: per-app правила по **полному пути exe** — движок уже матчит полные пути (`match_process_pattern`: сепаратор в паттерне → матч по полному пути, иначе basename; wildcard; case-insensitive); GUI ImGui: кнопка «Обзор…» (IFileOpenDialog) в диалоге add/edit правила + hint синтаксиса («имя.exe — по всем; C:\путь\app.exe — только этот; * — wildcard») + отображение «имя (путь)» серым в списке; юнит-тесты match-логики.
- **QA-BUILDER-COVERAGE-TAILS**: мигрированный flat-пресет в конструкторе (UI-прогон GET после wrap), geo-badge пин, clean-server import — покрытие хвостов VERIFY-BUILDER-QA закрыто.

### 🔧 Исправления
- **SYNC-FREQ-P3**: временной гейт на MV3 boot sync — устранены пачки sync-пингов каждые 1–15 секунд после пере-установки (wake-driven SW); интервал соблюдается.

## [v1.0.5] - 2026-11-26

Пятый патч официального релиза (fixes-by-feedback). Полноценный редактор геобаз (GEO-BUILDER-UX-4).

### ✨ Добавлено
- **Полноэкранный редактор file-слоя**: манифест всех списков файла со счётчиками доменов и чекбоксами включённости; живой дедуп-счётчик «доменов попадёт в слой»; постраничный предпросмотр доменов списка; поиск по имени списка И по домену с показом «в каких списках найден» и инлайн-чекбоксами; «Сменить файл»; привязка снапшот-слоя.
- **Пер-слойные формы правки**: url / geo-tag / manual слои получили собственные формы вместо текстового дампа.
- **Новые эндпоинты** поверх geofiles-хранилища: manifest (манифест списков), lists-entries (домены списка с пагинацией), search (кросс-списковый поиск по домену).
- **Тесты**: +13 (geobaseEditorUi 8, geofilesEditor 5); регрессионный массив 28 GREEN.

## [v1.0.4] - 2026-11-25

Четвёртый патч официального релиза (fixes-by-feedback). Итерация 2 конструктора пресетов (GEO-BUILDER-UX-3).

### ✨ Добавлено
- **Серверное хранение геофайлов**: content-addressed `data/geofiles/<sha256>.dat` с дедупликацией — file-слои конструктора стали «живыми».
- **Инлайн-редактирование file-слоёв**: редактор тегов (чек-лист с поиском и счётчиками), кнопка «Сменить файл», ↻ перезагрузка источника.
- **Чистые origin-бейджи**: `файл:тег` / `url:x` / `гео:x` / `вручную` — компактная атрибуция происхождения записей.
- **Честные счётчики**: «всего по слоям / уникальных / дублей скрыто», поиск по всем записям (не только видимым).
- **Перегруппировка левой колонки**: секции СЛОИ / ДОБАВИТЬ ИСТОЧНИК (добавление — диалогами).
- **Экспорт file-слоя**: entries-снапшот (сам файл не переносится — задокументировано).

### 🔧 Исправления
- Фикс «+ № URL» (дублирующиеся нумерации url-слоёв), дубли кнопок «Выбор файла», confirm при массовом удалении.
- **QA-защита** (VERIFY-BUILDER-QA): 3 теста — orphaned-geofile fallback + PAC-корректность, PAC через `generatePacScript`, миграция flat→layers round-trip с бэкапом; типинг-фиксы.

## [v1.0.3] - 2026-11-25

Третий патч официального релиза (fixes-by-feedback).

### ✨ Добавлено
- **GEO-PRESET-UX-2 + CARD-MENU**: конструктор geo-пресетов переведён на слоевую модель (geo-tag / url / file / manual слои) с единой подстраницей конструктора (слои + состав с провенансом); действия карточки убраны за меню «⋮» (вне-клик/Escape закрывают); импорт = добавление слоя (.dat/.txt/URL/manual/геосписок/JSON); JSON export/import round-trip; идемпотентная миграция `routing_presets.json` (flat→layers, с бэкапом). **PAC-контракт без изменений.**
  - Behavior change: refresh обновляет только url/geo-tag слои — ручные записи переживают обновление (раньше затирались).

### 🔧 Исправления
- **CI-гигиена релизного поезда**: v1.0.2 уехала с расхождением бандла (Dashboard UI Bundle Drift — src изменены без build:ui) и TS2561 в waitFor — оба закрыты (78cbe6a, c88c9c1); правило: после каждой правки — пересборка и повторный прогон гейтов до тега.

## [v1.0.2] - 2026-11-25

Второй патч официального релиза (fixes-by-feedback).

### ✨ Добавлено
- **REL-OBS-1 (observability канала обновлений)**: закрывает час путаницы «собрал ≠ опубликовано ≠ установлено» (инцидент 1.0.19→1.0.20).
  - API `GET /api/releases/update-channel` (admin): версия из живого `/updates/updates.xml` (updatecheck-anchored parse — декларационный `version='1.0'` больше не матчится), `crxSha256`/`crxSize` из байт CRX на диске, `publishedAt`, `updatesXmlUrl` (+absolute), флаг `matchesRecorded` — сверка с записанным релизом (`releases_meta.json`, без дублирования источника).
  - Панель, вкладка Релизы: карточка «Канал обновлений расширения» — версия, дата публикации, SHA-256/размер CRX, curl-линк с копированием, MISMATCH-баннер + бейдж «matches recorded» (RU/EN).
  - Golden-тест `updateChannel.test.ts` 5/5: API-схема, mismatch/match, 401, DOM-карточка + i18n-паритет словарей.

### 🔧 Исправления
- **GEO-PRESET-EDIT-1(+1b)**: редактирование geo-пресетов — модальное окно редактирования, delete/confirm, remote refresh; инспектор delete-selected; покрытие тестами 5/5.
- **Документация GPO**: шпаргалка восстановления канала обновления в README-GPO (EXT-PREF-DEPLOY-1 part b/c/d) + Edge policy-channel наблюдение.

## [v1.0.1] - 2026-11-24

Первый патч официального релиза (fixes-by-feedback).

### 🔧 Исправления
- **AD-DX-1**: структурная классификация ошибок AD-контура — `testConnection`/`sync` возвращают `{phase: connect|bind|search, kind: network|ldap, code, data: AD-суффикс, hint}` (52e неверный пароль/политика, 533 учётная запись отключена, 532 истекла, 775 заблокирована, 525 не найдена); форма AD показывает phase/hint при ошибке; в LDAP-диагностику добавлены параметры запроса (base/scope/filter/attributes — без пароля).
- **EXT-PREF-DEPLOY-1**: deploy-скрипт PEC теперь создаёт/восстанавливает инсталляционную ветку `Edge|Chrome\Extensions\<id>\updateurl` (+WOW6432Node) — пере-деплой восстанавливает сломанный канал обновления; verify-проверка наличия ветки, корректная очистка при remove; шпаргалка в README-GPO.
- **MSI-FALLBACK-2**: on-demand MSI-путь канонизирован по критериям CLOSURE-4C — нейтральный `FLEET_TOKEN` Property без `@Value` (CNDL0006/wixl-паритет), scrub плейсхолдерных/тестовых fleet-токенов из профиля и wxs, единый источник версии (version_gen → PE → MSI ProductVersion), профиль без `127.0.0.1`-заглушки; `templates/app/windows/PEC-App.msi` задокументирован как намеренный токен-нейтральный emergency-fallback (`X-PEC-MSI-Source`).
- **Тест-пины**: `msiPackaging` маркап-ассерты обновлены под bare-Source/нейтральный-токен контракт MSI-SILENT-1/MSI-FALLBACK-2.

## [v1.0.0] - 2026-11-22 — Official Release

Первый официальный релиз платформы PEC. Активная разработка функциональности завершена; дальнейшая поддержка — исправления и улучшения по обратной связи пользователей.

### 🚀 Путь 0.9.x → 1.0.0 (сводка за 15 альфа-релизов, 2026-11-11 … 2026-11-22)

- **AUDIT-2026-11-16 (v0.9.1)**: устранение находок глубокого аудита (0×P0 / 3×P1 / 19×P2 / ~50×P3) — verified-pipeline обновлений `update_core.h` (схема-гейт → SHA-256 → WinVerifyTrust → единственный ShellExecuteW), пустой дефолт fleet-токена в 5×`version_gen.h`, SSRF TOCTOU-pinning (`createSsrfPinnedFetch`), подпись Authenticode без пароля в argv, транзакционная ротация, Kill-Switch-гейты расширения, токен-нейтральные бинарники (bytescan 0/0), OpenAPI по реальным эндпоинтам, AGPL-лицензия в спеке.
- **THEME-2026-11-16 (v0.9.2)**: E2E-тумблер синка тем (strict-boolean whitelist в оба builder-конфига), перцептивные luminance-клампы вместо leaky-регекса, конвергенция палитр к канону с hex-parity тестом, PecProfileLock в C-сборке, light-гвард ImGui↔GDI, три верификационные регрессии (popover-close, amber-chip, emerald-lightBg) пойманы новыми тестами до релиза.
- **THEME-SRC-2026-11-17 (v0.9.3–v0.9.5)**: dashboard-as-source — тема панели «Внешний вид» как источник тем для всех клиентов (`/api/server-theme`, admin-only стор, пуш из дашборда, dashboard-as-source на `/api/sync` + `/api/app/sync` + buildAppProfile без пересборки, extension-билд запекает панельную тему, boot-reconciliation, resolved theme на лочёных инпутах студии, приоритет серверного режима с source-маркером, корень «пересборка не меняет вставки» — гейт `!exists` устранён).
- **AD-контур (v0.9.7–v0.9.10)**: интеграция AD/LDAPS флота, честные user/identifier-счётчики, browser telemetry, Zero-Trust Kill-Switch auto-recovery & unrevoke (`POST /api/instances/:id/unrevoke-token`), фикс ECONNRESET (tlsOptions только для `ldaps://`, бисекция на проде).
- **Update-channel integrity (v0.9.6)**: невалидный JSON-escape в `managed_schema.json` (P1-блокер установки обновлений, воспроизведён на проде) устранён + новый гарант strict JSON.parse всех `.json`-артефактов CRX-зипа.
- **Multi-server rotation & Studio (v0.9.13–v0.9.14)**: per-panel ротация (`rotationEnabled`/`targetRemark`/`rotationIntervalMinutes`), CodeJar+Prism редактор в студии, превью App Studio водится панельной палитрой и рендерит resolved-тему (превью == артефакт).
- **GPO-канонизация (v0.9.11 + v0.9.15-pre)**: канонический деплой через чистые `.reg` + `ExtensionInstallAllowlist`/`ExtensionInstallSources` в GPMC (GPP XML и PS-скрипты удалены), indexed Allowlist/Sources.
- **CI/CD-гигиена**: drift-гейт `dashboard.min.js`, docker-build job, gitleaks SHA-пиннинг + PEC-правила (full-history 0 findings), version-proof npm audit гейт, корректная экстракция release-notes (heading-стили + portability).

### 📌 Совместимость и примечания
- Конфигурация через `.env` и `docker-compose` совместима с 0.9.x; все store-файлы `data/` наследуются без миграций.
- Инвариант детерминированного extension ID сохранён: `extension/key.pem` не менялся с первого релиза — GPO-политики и установленные расширения продолжают работать.
- Fleet-токен остаётся низкопривилегированным; двухтокенная модель и матрица доступов — см. [SECURITY.md](SECURITY.md).

## [0.9.15-alpha] - 2026-11-22
### Fixed
- **THEME-APP-PREVIEW-2** (layer 2 of THEME-APP-PREVIEW-1): preview now renders the RESOLVED build theme — preview == artifact:
  - Root cause (user evidence): the App Studio preview stayed purple (`#c084fc`, constructor Dark Obsidian era) while the panel was cyber — the locked inputs carried stale constructor hex and `updateAppLivePreview` painted from them, while the shipped artifacts resolve the panel theme via `applyDashboardThemeToClientConfig`.
  - `applyResolvedPanelThemeToAppInputs()` in `studio.ts`: while sync is ON, the locked Accent/Window-Background/Card inputs display the resolved panel surfaces (`APP_PALETTES[panel]`, panel mode drives the dark/light split); the preview-theme subscriber additionally re-resolves and repaints; the boot path `loadAppStudioConfig` resolves the panel theme.
  - Unlock safety: when sync is turned OFF, the inputs return to the saved constructor config values without loss; a config save during ON does not leak panel values into the constructor config.
  - Verified by vm-tests (`appPreviewResolvedTheme.test.ts` 5/5): user case ON+cyber against a `#c084fc` config → inputs `#38bdf8`/`#0b1120`/`#131d36`; light panel → light surfaces; OFF → constructor colors preserved; panel switch (cyber→emerald) re-resolves.

## [0.9.14-alpha] - 2026-11-22
### Fixed
- **THEME-APP-PREVIEW-1**: Panel palette/mode changes now drive the App Studio live preview:
  - Root cause (user-confirmed): a panel palette switch never poked the App Studio preview — `updateLivePreviewThemeAndLayout()` fired only from the locked studio editors (zero postMessages on a panel change).
  - Neutral preview-theme listener registry in `state.ts` (`registerPreviewThemeListener` / `notifyPreviewThemeChanged`): `theme.ts` publishes after applying the appearance, `studio.ts` subscribes at module scope — no theme↔studio import cycle; throwing subscribers are swallowed, duplicates collapse to one entry.
  - `setServerTheme` / `setServerThemeMode` publish after applying the appearance — panel palette and mode changes reach the preview immediately; no workaround needed.
  - App Studio card badge shows the panel preset (from `APP_PALETTES`) while the studio is locked, at both write sites.
  - Verified by vm-tests: sync ON + panel cyber → preview frame receives `UPDATE_STUDIO_THEME palette=cyber`; panel switch (nord→emerald) → repeat postMessage; mode rides along; sync OFF → constructor fallback without panel leakage.

## [0.9.13-alpha] - 2026-11-22
### Added
- **UI-LOGIC-ROTATION-CLEAN-1**: Multi-server 3x-ui rotation architecture, in-studio code editor, and dashboard logic hardening:
  - Multi-server rotation: `Panel3xuiConfig` extended with `rotationEnabled`, `targetRemark`, `rotationIntervalMinutes` — rotation scheduling and targeting are now configured per 3x-ui panel and persisted with the panel registry (`rotate.ts`, `rotationRoutes.ts`).
  - Built-in lightweight code editor in Extension Studio (micro-implementation of CodeJar + Prism.js): JS/HTML syntax highlighting, Tab handling, soft wrap, min-height 500px.
  - i18n parity for all new panels and actions (ru/en).
### Fixed
- **P0 UI-logic defects**: synchronized geo-import element ids between `routing.ts` and `dashboardView.ts`; inspector action wiring restored.
- **Fleet safety**: `pecConfirm` confirmation gates on studio-preset code generation and activation of generated code.
- **Cache-busting**: correct `navigator.language` handling for the Node.js test environment in `popup.js` / `popupJsTemplate.ts`; stylesheet and script cache-buster flows through the release version.
- **Tests**: dashboard markup pins made cache-buster-query-optional; assertions refreshed after the legacy «3x-ui API Credentials & Timing Scheduler» card was replaced by per-panel rotation modals (`8e9effb`).

## [0.9.12-alpha] - 2026-11-21
### Fixed
- **UI-PREVIEW-FLEET-CLEAN-1**: Fleet telemetry table and constructor preview studio overhaul:
  - Removed redundant desktop pairing badge («🔗 Десктоп») from the browser extensions fleet table, ensuring clean visual separation between extension and native desktop application tables.
  - Resolved 404 error loading `popupTheme.js` inside the sandboxed Extension Studio preview iframe by inlining the pre-paint theme bootstrap script directly.
  - Implemented reactive synchronization of Extension Studio preview state (`liveSimState`) with real fleet proxies (`availableProxies`, `activeProxyId`, host/port/protocol), active PAC routing presets, and permission checkboxes (`allowUserProxySwitch`, `allowUserBypass`) with two-way `SET_ACTIVE_PROXY` handler.
  - App Studio: eliminated hardcoded 30s sync timing in favor of dynamic `appSyncIntervalMinutes`, added reactive periodic log generation, and dynamic traffic interception generator reflecting `currentAppRules`.

## [0.9.11-alpha] - 2026-11-21
### Changed
- **GPO-CANONICAL-REG-1**: Canonicalized Active Directory GPO deployment to pure Windows Registry files (`pec-policy-user.reg`, `pec-policy-machine.reg`, `README-GPO.txt`) and direct GPMC configuration (3 standard parameters: `ExtensionInstallForcelist`, `ExtensionSettings`, `domainUser`).
- **GPO-CLEANUP**: Completely removed fragile Group Policy Preferences XML artifacts (`Registry.xml`, `/api/builder/registry-xml`) and helper PowerShell scripts (`deploy-pec-gpo.ps1`, `verify-pec-gpo.ps1`, `/api/builder/script/:name`).
- **DOCS-TRUTH-PARITY**: Synchronized `README.md`, `README.ru.md`, `docs/gpo-deployment-guide.md`, `docs/architecture-plan.md`, and `architecture.md` with the canonical GPO architecture.

## [0.9.10-alpha] - 2026-11-20
### Added
- **AD-RECOVERY-1**: Active Directory Kill-Switch Zero-Trust Auto-Recovery & Unrevoke:
  - Automatic unrevocation of browser extension and desktop client tokens on `/api/sync` and `/api/app/sync` heartbeats when a previously revoked user is re-allowed in the AD group.
  - Strict isolation: manual administrative revocations (`manual`) are preserved and cannot be bypassed by AD sync.
  - Administrative endpoint `POST /api/instances/:id/unrevoke-token` to explicitly restore revoked instances.
  - Interactive `🔄` ("Восстановить доступ") action button in the fleet telemetry table next to revoked instances.
  - Resilient extension client recovery: on 403 Forbidden with a revoked token, the extension clears its local memory token and seamlessly falls back to re-authenticating with the GPO-provisioned bootstrap token.

## [0.9.9-alpha] - 2026-11-20
### Changed
- **UI-TRUTH-PARITY-1**: Global UI truth parity overhaul across dashboard web panels:
  - Routing: corrected routing rule sync interval text from legacy 30s to real runtime 15m; added i18n for desktop rules and presets.
  - Active Directory & GPO: clarified Zero-Trust pull model (~5m sync or browser restart), extracted GPO guides to i18n, replaced hardcoded 1.2.0 version placeholder with "—".
  - App Studio & Builder: documented 5m extension sync interval and 6m STALE threshold, exposed `#bldToken` fleet bootstrap token field, added WinDivert admin / PECAppSvc notice.
  - Fleet Telemetry: added empty table onboarding instructions, status threshold tooltips (ONLINE <6m / STALE 6-15m / OFFLINE >15m), and monospace fixed-width ellipsis badge for AD domain users.
  - Audit & Security: added color-coded audit log status legend (SERVED, SYNCED, REJECTED_TOKEN, DISABLE_PROXY, REJECTED_SSRF) and Chromium SOCKS5 authentication warning.
  - Localization: achieved 100% dictionary parity between Russian and English in `i18n.ts`.

## [0.9.8-alpha] - 2026-11-19
### Added
- **FLEET-BROWSER-1**: Multi-browser telemetry detection (`Chrome`, `Edge`, `Yandex`, `Opera`, `Brave`, `Vivaldi`) in client extension, heartbeat recording, and dashboard fleet table tags.
- **GPO-REGXML-DL**: Direct `/api/builder/registry-xml` endpoint and button in GPO tab for downloading ready-to-import Group Policy Preferences `Registry.xml`.
- **GPO-UI-GUIDE**: Detailed in-dashboard step-by-step guidance for Tier-1 GPP deployment, PowerShell logon scripts, and manual GPMC registry configuration.
### Fixed
- **EXT-UA-TAG**: Fixed browser detection regex parsing issue in extension background service worker.
- **GPO-A11Y-1**: Resolved accessibility label target id for `domainUser` managed policy section.
- **FLEET-UI-PAIRING**: Restored paired desktop client badge in fleet user display column and included pairing in table signature dirty-diff.

## [0.9.7-alpha] - 2026-11-19
### Added
- **EXT-DOMAINUSER-1**: Automatic `domainUser` propagation in `deploy-pec-gpo.ps1` with fallback to `$env:USERDOMAIN\$env:USERNAME`, enabling seamless enterprise domain identity in fleet telemetry via Managed Storage.
- **AD-UX-2**: Honest AD metrics — distinct counts for unique AD user accounts vs. multi-attribute identifiers (`sAMAccountName`, `userPrincipalName`, `mail`) in the GPO tab and status API.
### Changed
- **FLEET-UI-1**: Fleet telemetry tables unified to fixed 420px height with sticky headers and distinct `Extensions` / `Applications` section titles.

## [v0.9.6-alpha] - 2026-11-18 — Patch: Managed Schema JSON Escape (Update-Channel Blocker)

**P1-блокер всего update-канала расширения**: `managed_schema.json` нёс невалидный JSON-escape (одиночный backslash вместо удвоенного в `DOMAIN+\\username` подстановке domainUser) — браузеры скачивали обновление и падали на парсе схемы (воспроизведено на живом проде: Edge загрузил пакет и отклонил установку).

### 🔧 Исправления
- **EXT-SCHEMA-ESCAPE-1** (a3b1282): `managedSchemaTemplate.ts` — учверённое экранирование в TS-литерале так, чтобы в артефакте было валидное `\\` (DOMAIN + 2 backslash + username); `extension/managed_schema.json` перегенерирован через `sync:templates` (strict JSON.parse OK).
- **Новый гарант** (`extensionArtifactJson.test.ts`): strict `JSON.parse` шиппимого `managed_schema.json` + всех генерируемых build-output `.json` + всех `.json`-entries упакованного CRX-зипа (AdmZip) — RED 0/4 на битом артефакте, GREEN 4/4 после фикса.
- **Аудит** остальных генерируемых `.json`/`.xml`: GPP Registry.xml/updates.xml не содержат unicode-escape класса (амперсанды экранированы, path-бэкслеши — легитимные XML-данные); backslash-u литералов в gpoTemplates/translations нет.

### 📌 После обновления
`git pull` → деплой → **пересборка расширения в студии** → публикация → управляемые машины обновятся автоматически (механизм подтверждён логом Edge).

## [v0.9.5-alpha] - 2026-11-18 — Patch: Popup Theme Priority & Stale-Bake Root Cause

Патч-релиз к v0.9.4-alpha: закрывает красную нить пользовательской диагностики попапа («значок и часть вставок остаются фиолетовыми ни от смены тем, ни от пересборки»). Полный сьют 851 тестов, lint/build зелёные.

### 🎨 Темы попапа (dashboard-as-source доводка)
- **Приоритет серверной темы с маркером источника** (3fb19d2, THEME-SRC-FIX-3): theme-блоки `/api/sync` и `/api/app/sync` несут `source: 'dashboard' | 'constructor'`; попап применяет `data-theme` сервера при активной панельной теме (sync ON), локальный тумблер режима продолжает работать оффлайн и при конструкторной теме; контракт задокументирован в tooltip переключателя (ru/en: при активной серверной теме панель перекроет выбор при следующей синхронизации).
- **Корень «пересборка не меняет вставки»** (132bb29, THEME-SRC-FIX-5): найден и устранён `writeGeneratedFile`-гейт — EXT-копии писались только при `!exists`, **первая сборка навсегда замораживала тему** артефактов (фиолетовые `#c084fc` вкладки/бейджи/кнопки из build-time конструкторной палитры переживали любые пересборки); packagePackage больше не копирует устаревшие EXT-файлы (manual edits защищены overriddenFiles-контрактом, тест перевёрнут); все поверхности попапа унифицированы на CSS-переменные (grep-тест: 0 inline-hex вне white-list), иконка запекается темой панели при sync ON (FIX-4 слит сюда, контракт решён пользователем).

### 🧪 Гигиена тестов и артефактов
- Observation [testing] (08a9b05): builder-сьют вне изоляции `npm test` может загрязнять реальные `extension/` артефакты — задокументировано.
- Resync артефактов (bbec4c8): `extension/` приведён к каноническому дефолт-рендеру после инцидента загрязнения.

## [v0.9.4-alpha] - 2026-11-17 — Patch: Theme Propagation Follow-ups & AD/LDAPS Fix

Патч-релиз к v0.9.3-alpha: два доводка dashboard-as-source (закрывают хвосты пользовательского сценария) и критичный фикс AD-интеграции. Полный сьют — 844/844, lint/build зелёные.

### 🎨 Темы (доводка dashboard-as-source)
- **Boot reconciliation** (30d764f, THEME-SRC-FIX-1): при загрузке дашборда `reconcileAppearanceWithServer()` единожды за сессию пушит текущее `{palette, mode, syncEnabled}` в `/api/server-theme` (fire-and-forget, идемпотентно) — закрыт класс «стор разошёлся с панелью» (деплой фичи, очистка `data/`, второй админ-браузер). RED-тест: пустой стор + nord/light в localStorage → `/api/sync` отдаёт тему панели без ручных действий.
- **Запекание темы панели в extension-билд** (360e95c, THEME-SRC-FIX-2): при `syncEnabled=true` и непустом сторе пакетировщик применяет тему панели к артефактам (popup `data-palette`/`--primary`, `getThemeStyles`, иконки; студийный live-preview — тот же контракт); при OFF/пустом сторе — конструкторная конфигурация. Красная нить пользователя: «собрал расширение при синей панели — попап фиолетовый» — теперь ON-билд несёт панельную тему даже до первой синхронизации.

### 🔧 AD / LDAP
- **AD-TLS-OPT-1** (0439aa9, P1-блокер AD-функциональности): `adSync.ts` передаёт `tlsOptions` только для `ldaps://` (helper `buildClientOptions`, применён в `testConnection` и `sync`; гвард версии ldapts@9.2.0). Причина: ldapts при передаче `tlsOptions` на `ldap://` вызывает ECONNRESET до LDAP-диалога — воспроизведено на проде трёхвариантной бисекцией, observation записана. После обновления: `git pull` + `docker compose build/up` + «Синхронизировать сейчас».

## [v0.9.3-alpha] - 2026-11-17 — THEME-SRC-2026-11-17: Dashboard-as-Source Theme Propagation

Дашборд «Внешний вид» становится источником тем для клиентов при включённом тумблере синка (устранение пользовательского репорта «у расширения фиолетовый акцент» при синей палитре панели). Нативные клиенты не затронуты (payload `/api/app/sync` и `.pbprofile` неизменны — меняется источник значений на сервере). Независимая верификация — **THEME-SRC-VERIFY-SEC PASS** + **THEME-SRC-QA GREEN** (полный сьют 842/842, lint/build зелёные).

### ✨ Новая функциональность
- **Серверный стор темы панели** (030ce62, THEME-SRC-1): `data/server_theme.json` (`{palette, mode, syncEnabled}`) через `writeJsonAtomic`; `GET/POST /api/server-theme` строго за adminAuth (fleet-токен — 401 на запись и чтение); whitelist palette (6) / mode (2) + strict-boolean coercion **на чтении и записи**; `SERVER_THEME_PATH` для тест-изоляции; регистры `PALETTE_TO_APP_STYLE` + `APP_STYLE_SURFACES` (hex-parity с EXTENSION_STYLES_MAP закреплена тестом); `resolveThemeSyncEnabled` (глобальный wins → legacy per-config → дефолт true).
- **Пуш темы из дашборда** (fdd6888, THEME-SRC-2): `setServerTheme` / `setServerThemeMode` / `setThemeSyncEnabled` пушат appearance-патч в `/api/server-theme` (fire-and-forget, toast при неудаче); localStorage остаётся мгновенным UI-состоянием дашборда; legacy per-config пуш THEME-WEB-1 заменён глобальным.
- **Dashboard-as-source на всех каналах** (0afd199, THEME-SRC-3): тумблер ON → тема панели доставляется в `/api/sync` (extension: additive theme-block `{palette, preset, mode, primary, background, card}` + `colorPalette`), `/api/app/sync` (app-пресет с THEME-WEB-3 клампами) и `buildAppProfile` (.pbprofile) — **без пересборки артефактов**; OFF / отсутствует стор → темы конструкторов (классическое поведение); legacy `themeSyncEnabled` в builder-конфигах — fallback без обрыва инсталляций, глобальный флаг приоритетен.

### 🛠️ Уточнения и регрессии
- **Честная семантика тумблера** (d7fc65d, THEME-SRC-4): i18n метки и hint (ru/en) — «клиенты следуют теме панели; при выключении применяются темы конструкторов».
- **S-06** (407549b): закрыта регрессия prefix-less маунта appearance-роута — прод-маунт `/api/server-theme` (server.ts), перехват всех запросов исключён, закреплено serverHygiene S-06 и тест-харнессом с прод-префиксом.

### 🧪 Верификация
- **THEME-SRC-QA** (79b5e05): независимая матрица `serverThemeQaMatrix` 7/7 через реальный `POST /api/server-theme` за adminAuth — RED→GREEN кейс пользователя (obsidian #c084fc при OFF → панель light/#2563eb на всех трёх каналах без пересборки), OFF/absent/legacy/global-wins, 6 палитр × 3 канала vs канон, auth-матрица (fleet/anon/wrong-token 401, отклонённая запись не мутирует стор), whitelist-инъекции без 500; полный прогон **842/842**.
- **THEME-SRC-VERIFY-SEC: PASS** — запись admin-only (двойной auth-контур), инжект-поверхностей нет (выход только из фиксированных регистров), привилегии fleet-токена не расширены, в theme-payload нет токенов/кредов/admin-полей.

### ⚙️ Инфраструктура
- README-бейджи релиза ×2 актуализированы до v0.9.3-alpha.

## [v0.9.2-alpha] - 2026-11-17 — THEME-2026-11-16: Theme Contract Deep Audit Remediation

Устранение находок аудита темового контракта (3 параллельных flash-аудита: web/server, натив+артефакты, расширение+Linux; 1×P1, 8×P2, ~10×P3). Инвариант Contract Duplication Guard (5 файлов темовой логики) удержан; независимая верификация — **VERIFY-SEC PASS** + **VERIFY-QA GREEN** (полный сьют 823/823, lint/build зелёные).

### 🔴 P1 — E2E тумблер синка тем
- **THEME-WEB-1** (d7e3743): `themeSyncEnabled` пробрасывается в `POST /api/builder/config` и `POST /api/app-builder/config` (strict-boolean, whitelist), гейтит Theme-секцию в `buildAppProfile` и `/api/app/sync` (sync=false → клиенты не получают тему, Icon/PecSync не затронуты; kill-switch/anti-spoofing выполняются раньше и безусловно). Дефолт `true` — поведение существующих инсталляций не меняется. Честная формулировка метки (без «и значок»), UI-локи студий сохранены.

### 🟠 P2
- **THEME-WEB-2** (2dfeefe): app-builder config/build — whitelist `ALLOWED_APP_CONFIG_KEYS` (26 ключей) + hex-валидация `^#[0-9a-fA-F]{6}$` для themeColor/themeBackground/themeCard на обоих эндпоинтах; `updatedAt` server-owned (зеркало builderRoutes).
- **THEME-WEB-3** (b1e452e): leaky-регекс `^#2[0-4]` заменён перцептивными luminance-клампами (0.299/0.587/0.114, dark<100, light>175, референс pec_imgui_theme.h) в appPackager и appSyncRoutes — «тёмные карточки на light-сборках» (#2e3440 nord, #261805 amber, #2a2a3a) устранены.
- **THEME-WEB-4** (affcc58): конвергенция копий палитр к канону theme.ts (studio, packager EXTENSION_STYLES_MAP, popupTemplate, colorMap #c084fc, styleToPalette; мёртвая sunset удалена; setServerTheme whitelist 5 тем). Дрейф-защита — test/themePaletteParity.test.ts.
- **THEME-NAT-1** (3f53c63): PecProfileLock — реальный CRITICAL_SECTION в C-сборке (no-op удалён); UI-свапы профиля (SwitchToProfile, PB_ProfileSave) держат лок — гонка theme-RMW × sync-поток закрыта.
- **THEME-NAT-2** (567df96): ImGui light-гвард custom card (IsLightMode + канал <160 → белый, паритет с ui/theme.h) — единый контракт ImGui↔GDI на одном профиле.
- **THEME-NAT-3** (690310f, P3-пакет): единый предикат light-детекции в обоих GUI (lum>175 OR all>180); first-run theme-adoption в ImGui (card/layout) и GDI (content-diff); float↔hex дрифт 6 ImVec4 приведён к канону (79 цветов сверены, 0 дрифта); Linux pb_profile — Theme/PecSync больше не теряются в round-trip (jv_dump re-emit).
- **THEME-QA-1/2** (f3a58ee): миграция сьютов с мёртвого public/dashboard.js на dashboard.min.js; новый test/themeHexParity.test.ts — hex-parity канон↔ImVec4↔GDI↔студия, drift-guard всех ~50 float-комментариев, юнит-тесты theme-sync (дефолт true, coercion, persist+push).

### 🛡️ Верификационные регрессии (пойманы новыми тестами до релиза)
- **POPOVER-CLOSE** (31742ec): восстановлены document-listeners — закрытие popoverCustomization/popoverVersionRelease кликом мимо и Escape (третья потеря порта UI-MODULAR-1).
- **STUDIO-AMBER** (4f84046): палитра amber в whitelist валидных + собственный чип (highlightStyleChip('sunset-amber') больше не падает молча на cyber).
- **STUDIO-EMERALD** (be0cdd9): lightBackground emerald сходится к канону #f0fdf4 (серверный clamp и packager синхронны).

### ⚙️ Инфраструктура
- README-бейджи релиза ×2 (README.md, README.ru.md) актуализированы до v0.9.2-alpha.

## [v0.9.1-alpha] - 2026-11-16 — AUDIT-2026-11-16: Deep Audit Remediation

Устранение находок глубокого аудита репозитория (6 доменных flash-аудитов, 0×P0 / 3×P1 / 19×P2 / ~50×P3), скоординированных диспетчером в три волны; независимая верификация — **вердикт PASS** (agent-security-auditor, strict_independent, полный сьют 795/795).

### 🔴 Волна 1 — блокеры P1
- **AUDIT-NAT-1**: server-controlled `update.downloadUrl` более не запускается через `ShellExecuteW` напрямую — единый verified-pipeline `update_core.h` (гейт схемы `UpdIsHttpUrl` → `UpdDownload` → SHA-256 → WinVerifyTrust/Authenticode → запуск); паритет ImGui и классического GUI (коммиты a033423, d32785e).
- **AUDIT-NAT-2**: `PEC_DEFAULT_FLEET_TOKEN` во всех 5 копиях `version_gen.h` — пустая строка (безопасный дефолт); example.com/test-token guards; санитизация `PLACEHOLDER_FLEET_TOKENS` в appPackager; sandbox `PEC_CLIENT_WIN_DIR` для тестовых пересборок.
- **AUDIT-INFRA-4**: CI — `build:ui` до `npm test` + drift-гейт `public/dashboard.min.js` (коммит e60e454).
- **AUDIT-SEC-1**: `/api/app/sync` больше не раскрывает креды в `availableProxies` — только назначенный `activeProxy` (97b873d).
- **AUDIT-SRV-1**: `instances_meta.json` через `readJsonStore` (.corrupt-<ts> контракт) с loud-warn (97b873d).

### 🟠 Волна 2 — P2
- **AUDIT-SEC-2**: SSRF TOCTOU — `createSsrfPinnedFetch`/`makePinnedLookup` (undici Agent с замороженным lookup, validated-адреса, `redirect: manual`).
- **AUDIT-SEC-3**: подпись Authenticode без пароля PFX в argv (`/sha1` thumbprint; пароль только через `$env:PFX_PASS` в PowerShell-импорте) + P3-B: env signtool-процесса очищен от `PFX_PASS` (e95b6c5).
- **AUDIT-SRV-2/3**: кламп `syncIntervalSec` 5..86400; транзакционность ротации (`rotationInFlight`, ретраи записи, честная диагностика FLEET DESYNC).
- **AUDIT-EXT-1/2**: гейт `SET_ENABLED(true)` при killSwitch/revoked; inline FOUC-бутстрап темы вынесен в `popupTheme.js` (MV3 CSP `script-src 'self'`).
- **AUDIT-NAT-3..7**: teardown сервиса (CancelSynchronousIo по thread-handle, bounded joins), PecProfileLock-снапшоты, {0}-инициализация wide-строк, нормализация byte-order портов.
- **AUDIT-INFRA-1/2/3**: `.dockerignore` — крипто-материал исключён из build context (инвариант детерминированного extension ID); gitleaks-action пиннинг по SHA; OpenAPI — фиктивные пути заменены реальными эндпоинтами, license → AGPL-3.0-or-later (e60e454).

### 🟡 Волна 3 — P3
- **AUDIT-INFRA-P3**: удалены фиктивные `METRICS_PORT`/`METRICS_AUTH`; `.env.example`/README дополнены 9 реальными ключами (Truth Parity); SECURITY.md версии → 0.9.x-alpha; compose `<VAR>_FILE`-секреты; `docker-build` CI job; `.gitleaks.toml` (7 PEC-правил).
- **AUDIT-QA-1/2/P3**: миграция сьютов на `dashboard.min.js`; виртуальные часы в EnrollmentTracker; sleep→await, source-content→поведенческие ассерты; юнит-тесты `src/client/dashboard` (70b00d4).
- **AUDIT-SRV-P3/NAT-P3**: readJsonStore loud degradation, re-arm таймера ротации; DPAPI at-rest, bounded strings, единый источник версий, WM_NCDESTROY cleanup (6ea9033, 1ad6f0c).
- **P3-A/B/C**: https-гейт syslink release_notes (8750304); env signtool без PFX_PASS (e95b6c5); ENOTFOUND-классификация в ssrfPinnedFetch-тестах (9e2599d).

### 🛠 Инфраструктура и гигиена
- `.gitignore`: `.agents/project_knowledge/*.lock` (0-байтовый остаток lock-контракта `record_obs.py` — by-design).
- CI: docker-build job (без push), permissions не расширены.

### ⏳ Известные ограничения (known issues)
- **Stale-бинарники**: `templates/app/windows/PEC-App.exe`, `.pristine/PEC-App.exe`, `PEC-App.msi` (+`.pristine`) содержат маркеры-плейсхолдеры (`test-admin-token` utf16le / `corp-proxy-secret-token-change-me`) — known-issue до релизной пересборки (DISPATCH-CLOSURE-4). Эмпирически установлено: пересборка из HEAD устраняет оба маркера-секрета, однако литералы NAT-2-гардов (`wcsstr(..., L"test-admin-token")` в main.c/main_imgui.cpp) компилируются в exe как UTF-16LE и формально ломают bytescan-критерий приёмки «0 обоих маркеров» — зарегистрирован Handoff на agent-native-desktop (literal-free guards); после фикса — пересборка + обновление SHA-256 пина в `test/binaryIntegrity.test.ts`.
- **libsecret для Linux-клиента — решение infra: DEFER** (отложено до пост-альфа). Обоснование: Linux-клиент эксплуатируется преимущественно как headless systemd-демон на серверах/шлюзах (см. SECURITY.md, модель угроз п.3), где Secret Service/libsecret требует графическую сессию и отсутствует; текущая митигация — права `0600 root` (AR-4). Новая зависимость будет пересмотрена при появлении поддерживаемого desktop-Linux-сценария.

## [v0.9.0-alpha] - 2026-11-11 (Public Alpha)

Первый открытый альфа-выпуск платформы централизованного управления парком прокси и политиками маршрутизации **PEC (Proxy Extension Corp)** для открытого тестирования функционала сообществом. Серверное ядро и веб-синхронизация проверены в эксплуатации, а нативные клиенты (Windows/Linux) и сценарии развертывания Active Directory GPO находятся в фазе активного сбора обратной связи.

### 🌟 Ключевые возможности платформы

#### 1. PEC Server & Management Dashboard
- **Централизованный сервер синхронизации**: высокопроизводительный бэкенд на базе Node.js LTS и Express с поддержкой защищенного протокола синхронизации политик `/api/sync`.
- **Административная веб-панель**: современный адаптивный дашборд для управления парком устройств, узлами прокси, маршрутами PAC и конструктором сборок.
- **Безопасная аутентификация**: сессионный механизм на базе cookie `HttpOnly`, `SameSite=Strict` с защитой от CSRF (`X-Requested-With: pec-dashboard`) и scrypt-хешированием учетных записей администраторов.
- **Изоляция привилегий**: строгое разделение административного токена (`X-Admin-Token`) и токена парка рабочих станций (`X-Fleet-Token`).

#### 2. Chrome Extension (Manifest V3) & Live Studio
- **Корпоративное расширение Manifest V3**: фоновый сервис-воркер, периодическая синхронизация правил, перехват прокси-аутентификации (HTTP 407) и динамическое управление PAC-скриптом.
- **Extension Constructor Studio**: интерактивный визуальный конструктор с живой песочницей (Live Sandbox), предпросмотром всплывающего окна (popup), симуляцией сетевых состояний и кастомизацией тем оформления (Cyber Blue, Emerald, Obsidian, Sunset, Minimal Light).
- **Автоматическая упаковка дистрибутивов**: генерация подписанных `.zip` и `.crx` пакетов расширения с динамической привязкой адреса корпоративных обновлений (`update_url`).
- **Групповые политики Active Directory (GPO)**: генерация файлов политик (`.reg`, `.adm`, `.admx`) для развертывания через `ExtensionInstallForcelist` на Google Chrome и Microsoft Edge в масштабах предприятия.

#### 3. PEC-App — Нативный десктопный клиент (Windows и Linux)
- **Современный GUI**: легковесный графический интерфейс на базе DirectX 11 и Dear ImGui с фирменным стилем Cyber Blue и полной русской локализацией.
- **Прозрачная маршрутизация на уровне ОС**: перехват и селективное туннелирование системного сетевого трафика через драйвер ядра WinDivert 2.2.2-A (на Windows) и расширенную фильтрацию сокетов.
- **Мониторинг соединений в реальном времени**: живой поток сетевых сессий (live connection stream), переключение активного профиля и выбор целевого прокси-узла непосредственно из интерфейса приложения.
- **Интеграция с ОС**: автоматический запрос прав администратора (UAC) при запуске и поддержка работы в качестве фоновой системной службы Windows (`PECAppSvc`).
- **Готовый инсталлятор**: автоматизированная сборка `PEC-App-Setup.exe` с контролем целостности и скрипты сборки под MinGW-w64 и MSVC.
- **Поддержка Linux**: консольный режим (CLI), фоновый демон, скрипты автоматического развертывания и systemd-сервис `pec-app-linux.service`.

#### 4. Сопряжение клиента и расширения (Desktop-Extension Pairing)
- **Автоматическое обнаружение**: бесшовное связывание браузерного расширения с локальным десктопным клиентом через защищенный loopback-канал.
- **Сквозная телеметрия**: единое отображение статуса подключения, версий компонентов и активного egress-узла между браузером и операционной системой.

#### 5. Multi-Proxy Hub & Автоматическая ротация
- **Управление флотом прокси**: централизованный реестр узлов с поддержкой ручных HTTP/SOCKS5 прокси и динамического импорта инбаундов из панелей 3x-ui.
- **Диагностика сети**: встроенная проверка задержки (latency probe) и определение реального внешнего IP-адреса (egress IP).
- **Автоматическая ротация паролей**: планировщик периодической смены учетных данных в панелях 3x-ui с защитой от гонок (мьютекс), таймаутами и предотвращением SSRF.

#### 6. Smart PAC Engine & Geodata Routing
- **Высокоскоростная гео-маршрутизация**: встроенный парсер бинарных баз `geosite.dat` и `geoip.dat` (Google Protobuf).
- **Гибкие профили маршрутизации**: поддержка режимов прямого доступа с селективным проксированием (Direct by Default) и полного туннелирования.
- **Предустановленные наборы правил**: корпоративный интранет, популярные веб-ресурсы, AI-сервисы (ChatGPT, Claude, Gemini) и фильтрация рекламы/телеметрии (sinkhole).
- **Пользовательские исключения**: оперативное добавление собственных доменов и правил прямо из интерфейса попапа расширения.

---

### 🛡️ Архитектура безопасности и надежность
- **Эшелонированная защита периметра**: безопасность строится на изоляции корпоративного контура, фильтрации прав Active Directory и динамической ротации паролей.
- **Криптографическая верификация**: проверка контрольных сумм SHA-256 для всех дистрибутивов и обновлений десктопного клиента перед запуском.
- **Защита от SSRF**: валидация внешних URL-адресов панелей управления и блокировка обращений к локальным/приватным подсетям RFC 1918 по умолчанию.
- **Безопасность телеметрии**: автоматическое очищение чувствительных параметров, токенов и query-строк перед логированием событий.
- **Атомарность данных**: транзакционная запись конфигурационных файлов (`writeJsonAtomic`) с предотвращением повреждения состояния при сбоях питания.
- **Полное покрытие тестами**: автоматизированный набор из **414+ тестов** с непрерывным прогоном в GitHub Actions CI на Ubuntu, Windows и macOS (Node.js 20 и 22 LTS).

---

### 🔒 История устранения замечаний безопасности (Security Remediation History)

По результатам независимого комплексного аудита безопасности и архитектурного ревью кодовой базы PEC были реализованы три волны защитных мер (Waves 1–3) и финальный пакет устранения замечаний (N-1 – N-8):

#### Финальный пакет доработок (Post-Audit Hardening: N-1, N-8)
- **N-1 (P0/Critical) — Устранение утечки Fleet-токена на скачивание бинарников и зачистка паролей из профилей**:
  - Эндпоинты скачивания десктопного приложения и MSI-пакетов (`/api/releases/download/app/:version`, `/api/releases/download/msi/:version`) переведены исключительно на аутентификацию администратора (`X-Admin-Token` / сессионная cookie). Использование `X-Fleet-Token` на этих путях возвращает `401 Unauthorized` и разрешено только для скачивания пакетов расширения (`type === 'extension'`).
  - Из статических профилей `pec_profile.pbprofile` и `Default.pbprofile`, вкладываемых в архивы дистрибутивов, удалены открытые пароли узлов (`Password: ""`). Десктопный клиент получает актуальные учетные данные исключительно динамически в runtime через `/api/app/sync` под назначенным `instanceId`.
- **N-8 — Консолидация каталогов шаблонов**:
  - Каталог `templates/app/windows/` зафиксирован как единый авторитетный источник шаблонов бинарников.
  - Дублирующий каталог `dist/templates/` исключен из индекса версионного контроля git, а правило `!dist/templates/` удалено из `.gitignore` для единообразного игнорирования каталога `dist/`.
  - Метод `getTemplatesAppDir()` оптимизирован и возвращает `process.env.PEC_TEMPLATES_DIR || path.resolve("./templates/app")` без рассинхронизации и дублирования файлов.

#### Волна 1 (Wave 1: Архитектурные границы и изоляция контуров)
- Зафиксирована модель доверия предприятия (Enterprise Threat Model) и документированы границы применимости (отклонение 5 неприменимых для on-prem рекомендаций аудита: mTLS в MV3, публичные EV/HSM сертификаты, D-Bus демоны для Linux GUI, запрет HKCU GPO и русификация системных драйверов).
- Изолирован публичный контур `/updates` (отдает только `.crx` и `updates.xml`, скачивание десктопных пакетов через этот путь полностью заблокировано).
- Внедрен двухуровневый RBAC-контроль management API со строгой изоляцией `X-Admin-Token` и `X-Fleet-Token`.

#### Волна 2 (Wave 2: Защита учетных данных и сетевой периметр)
- Реализована защита от SSRF при обращении к панелям 3x-ui: валидация внешних URL с блокировкой локальных адресов и диапазонов RFC 1918 по умолчанию (`ALLOW_INTERNAL_PANEL=false`).
- Нулевое хранение паролей в локальном хранилище расширения: миграция учетных данных строго в `chrome.storage.session`.
- Внедрена 3-уровневая защита от утечек реального IP через WebRTC в расширении (`disable_non_proxied_udp`, `no_multiple_routes`, `no_non_proxied_udp`).
- Обеспечено строгое SDDL-ограничение привилегий интерактивных пользователей (IU) на службу Windows `PECAppSvc`.

#### Волна 3 (Wave 3: Качество кода, сборка и верификация)
- Внедрена нативная компиляция десктопного GUI на базе DirectX 11 и Dear ImGui с полным исключением веб-сервера и веб-ассетов из состава дистрибутива.
- Реализована генерация MSI-установщиков и автоматическая цифровая подпись артефактов (Authenticode / SignTool / OpenSSL).
- Добавлено многоуровневое тестирование: PE64-структура, аутентификация роутов, изоляция хранилищ и покрытие тестами 410+ сценариев.

---

### ⚖️ Лицензирование и открытый исходный код
- Платформа лицензирована под **GNU Affero General Public License v3.0 (AGPL-3.0-or-later)**.
- Полная юридическая атрибуция всех сторонних компонентов:
  - **WinDivert** (LGPL-3.0) — Copyright (C) Basil 00;
  - **Dear ImGui** (MIT) — Copyright (C) Omar Cornut;
  - **ProxyBridge** (MIT) — Copyright (C) Sourav Kalal / InterceptSuite.
- Тексты лицензий (`LICENSE`, `LICENSE-LGPL-3.0.txt`, `THIRD-PARTY-NOTICES.txt`) автоматически вкладываются во все формируемые сервером дистрибутивы (`.zip` / `.tar.gz`).
