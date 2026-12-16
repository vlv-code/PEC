# PEC - Proxy Extension Corp

🌐 **Язык документации:** [English](README.md) | **Русский**

> [!IMPORTANT]
> **Корпоративная модель угроз и архитектурные границы**
> PEC разработан строго для on-premise развертывания в закрытых корпоративных интрасетях и корпоративных VPN. Расширения Chrome и десктопные клиенты доставляются через групповые политики Active Directory (GPO: ExtensionInstallAllowlist + ExtensionInstallSources, реестр). Безопасность обеспечивается сетевой изоляцией периметра, фильтрацией безопасности AD и динамической ротацией учетных данных, а не сокрытием секретов на стороне клиента.

> [!NOTE]
> **Статус проекта: Официальный релиз (v1.0.10)**
> Активная разработка функциональности PEC завершена. Платформа эксплуатируется в продакшене: серверное ядро, генерация PAC-скриптов, веб-синхронизация расширений, нативные десктопные клиенты (DirectX 11 GUI, драйвер WinDivert, Linux-демон) и GPO-развертывание Active Directory. Текущая поддержка = исправление ошибок и улучшения по обратной связи пользователей; приветствуются отчеты об ошибках и вклад в проект.

[![CI Status](https://github.com/vlv-code/PEC/actions/workflows/ci.yml/badge.svg)](https://github.com/vlv-code/PEC/actions)
[![Node.js](https://img.shields.io/badge/node.js-%3E%3D20-green.svg)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/docker-ready-2496ED.svg)](Dockerfile)
[![Chrome Extension](https://img.shields.io/badge/chrome%20extension-MV3-brightgreen.svg)](https://developer.chrome.com/docs/extensions/mv3/)
[![Release](https://img.shields.io/badge/release-v1.0.10-blue.svg)](https://github.com/vlv-code/PEC/releases)
[![Status: Official Release](https://img.shields.io/badge/status-official--release-green.svg)]()
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![Boosty](https://img.shields.io/badge/Donate-Boosty-F15F2C.svg)](https://boosty.to/oovlvoo)
[![USDT TON](https://img.shields.io/badge/Donate-USDT%20TON-26A17B.svg)](#поддержать-проект)
<!-- META-PROJECT:ENTRY:BEGIN -->
[![Built with Meta-Project](https://img.shields.io/badge/Built%20with-Meta--Project-blueviolet)](https://github.com/vlv-code/meta-project)

Agent instructions: [AGENTS.md](AGENTS.md) | Policy: [.agents/project_knowledge/boundaries.md](\.agents\project_knowledge\boundaries.md)
*To inspect, configure, or adapt your environment, run `python scripts\inspect_meta_project.py` or invoke the `init-meta-project` skill.*
<!-- META-PROJECT:ENTRY:END -->

## 👋 Что такое PEC?

PEC — **self-hosted платформа для управления корпоративным прокси**: сервер, брендированные расширения Chrome/Edge и десктопные клиенты — всё собирается и настраивается из одной веб-панели. Без SaaS, без облаков, без ручной настройки браузеров на каждом рабочем месте.

> ⚠️ **Только для закрытого контура.** Сервер предназначен для частной сети (LAN или корпоративный VPN). Публичная экспозиция не поддерживается и не тестируется.

### Для чего это нужно

- Управляемый корпоративный прокси без сторонних сервисов и ручной настройки на каждом устройстве
- Доступ ограничен доменными группами Active Directory / LDAP
- Свой бренд: название, значок и цвета расширения настраиваются из веб-панели

### Как это работает

1. Разверните **Docker-сервер** на хосте в корпоративной сети
2. Соберите **подписанные расширения и десктопные клиенты** из встроенной студии (имя, значок, цвета, логотип)
3. Разверните через **GPO/GPP** на все рабочие станции (Allowlist + Sources, политика ExtensionSettings)
4. Настройте **PAC-профили маршрутизации** — какие сайты через прокси, какие напрямую
5. Ограничьте доступ через членство в **доменных группах Active Directory / LDAP** с Kill-Switch для мгновенного отключения всего флота
6. Включите **автоматическую ротацию паролей** на панелях 3x-ui / Xray по расписанию

### Статус

Официальный релиз. Развитие завершено; поддержка — только исправления по обратной связи.


**PEC - Proxy Extension Corp** — открытая платформа для централизованного управления парком прокси, сборки и кастомизации браузерных расширений (Chrome Manifest V3), распространения через Active Directory GPO и автоматической ротации учетных данных в панелях Xray / 3x-ui.

---

## 🌟 Ключевые возможности

1. **PEC-App — Нативный десктопный клиент (Windows и Linux)**:
   - Современный аппаратно-ускоренный GUI на базе **DirectX 11 & Dear ImGui**, тёмная тема Cyber Blue, векторный брендинг PEC и русская локализация по умолчанию.
   - Встроенный переключатель прокси, инспектор правил маршрутизации и монитор соединений в реальном времени.
   - Автоматический запрос прав администратора (UAC) при старте, нативная системная служба Windows (`PECAppSvc`) и инсталлятор `PEC-App-Setup.exe`.
   - Нативный клиент для Linux: CLI-инструмент, фоновый демон, скрипт развертывания `deploy.sh` и systemd-сервис.

2. **Сопряжение клиента и расширения (Loopback Pairing)**:
   - Автоматическое обнаружение и привязка браузерного расширения к локальному десктопному клиенту через localhost loopback.
   - Сквозная телеметрия сетевого статуса, версий и единый fallback-режим.

3. **Конструктор расширений и каноническое GPO-развертывание (.REG и GPMC)**:
   - Автоматическая компиляция и подпись `.CRX` пакета 2048-битным RSA ключом.
   - Генерация файла автоматического обновления `updates.xml` для корпоративного развертывания.
   - **Канонический пакет .REG и настройка GPMC**: Корпоративное развертывание политик через чистые файлы реестра Windows (`pec-policy-user.reg`, `pec-policy-machine.reg`, `README-GPO.txt`) и прямое задание трёх ключевых параметров в редакторе GPMC (`ExtensionInstallForcelist` для установки, `ExtensionSettings` для источника обновлений и `domainUser = "%USERDOMAIN%\%USERNAME%"` для сквозной Zero-Trust идентификации). Поддерживает мультибраузерную доставку (Google Chrome, Microsoft Edge, Яндекс Браузер, Opera) без необходимости запуска скриптов PowerShell или использования хрупких XML-манифестов.
   - **Веб-панель управления Active Directory и мягкая миграция**: Встроенный интерфейс во вкладке GPO для оперативной настройки параметров LDAPS (`data/ad_config.json`), проверки соединения в реальном времени (`POST /api/ad/test`) и ручного запуска синхронизации. Поддержка поэтапного перевода парка машин в режиме мягкой миграции (`AD_REJECT_UNKNOWN_USERS=false`) с отображением статуса `Legacy` для устаревших клиентов до перехода на строгий Zero-Trust.
   - Три пресета интерфейса: **Self-Service Pro** (полный UI с диагностикой и кнопкой временного обхода), **Kiosk / Restricted** (read-only попап для киосков и учебных классов), **Stealth Agent** (невидимая фоновая служба).
   - Интерактивный предпросмотр (**Live Extension Preview**) с реактивным симулятором состояний.

4. **Маршрутизация и Гео-базы (Smart PAC Generator)**:
   - Профили маршрутизации: выборочный прокси (DIRECT по умолчанию) или полный туннель (PROXY по умолчанию).
   - Высокопроизводительный парсер бинарных гео-баз `geosite.dat` и `geoip.dat`.
   - Встроенные гео-базы и категории: Корпоративный интранет, AI-сервисы (ChatGPT, Claude, Gemini), Социальные сети, Стриминговые платформы, Блокировка рекламы/телеметрии.
   - Защита от PAC script injection с валидацией паттернов, хостов и портов.

5. **App Studio и Менеджер версий (Release Rollback Manager)**:
   - Конструктор в веб-панели для генерации профилей десктопных клиентов (`.pbprofile`), скриптов развертывания и политик.
   - Автоматическая PE-верификация версий бинарников (`VS_FIXEDFILEINFO`): сопоставление встроенной версии PE-модулей (`embeddedVersion`) с версией релиза и защитный барьер `binariesStale` для исключения бесконечного цикла обновлений у клиентов.
   - Контроль целостности модулей ядра (Core Modules Integrity): отслеживание наличия, размеров и SHA-256 хешей ключевых библиотек и драйверов (`PECAppCore.dll`, `WinDivert.dll`, `WinDivert64.sys`) со статусами верификации в интерфейсе.
   - Менеджер версий с проверкой контрольных сумм SHA-256 и безопасным откатом релиза в один клик.

6. **Автоматическая ротация учетных данных 3x-ui / Xray**:
   - Автоматическая смена паролей в инбаунде 3x-ui по расписанию (15 мин, 1 час, 6 часов, 24 часа).
   - Атомарная запись учетных данных на диск с защитой от повреждения хранилища.
   - Встроенная SSRF-защита: блокировка обращений к метаданным облаков (`169.254.169.254`) и невалидным протоколам.

7. **Телеметрия флота, Zero-Trust AD Sync и рубильник Kill-Switch**:
   - Регистрация подключенных инстансов расширения и клиентов через heartbeat (`POST /api/sync`).
   - **Zero-Trust Active Directory Sync и Instant Kill-Switch**: Серверный фоновый опрос контроллеров домена по защищенному протоколу LDAPS (`AD_LDAP_URL`, `AD_SYNC_INTERVAL_SEC`) с проверкой членства пользователей в целевой группе безопасности (`AD_REQUIRED_GROUP_DN`). Расширения передают имя доменного пользователя (`domainUser`), жестко связываемое с `instanceId` для предотвращения подмены. При исключении или блокировке пользователя в AD сервер моментально активирует Kill-Switch (HTTP 403 `action: "DISABLE_PROXY"`), принуждая расширение сбросить настройки прокси в DIRECT.
   - **Инспектор флота и индикация миграции**: Детальная телеметрия с визуальным разделением подтвержденных доменных пользователей (`badge-ad-user`), предупреждающими метками для устаревших клиентов (`badge-legacy`), поиском и фильтрацией по логину домена, ID инстанса, типу браузера и профилю.
   - Защита от исчерпания памяти и DoS-атак на реестр устройств (LRU-очистка при достижении лимита).
   - Аварийный рубильник (**Global Kill-Switch**), моментально переводящий весь парк устройств в прямой режим.

8. **Безопасность и отказоустойчивость**:
   - Сегментированная политика CORS (доступ к API только для Chrome-расширений и локального хоста).
   - Встроенный rate-limiting для чувствительных эндпоинтов (`/creds`, `/api/sync`, `/api/3xui/test`).
   - Набор стандартных защитных HTTP-заголовков (`nosniff`, `SAMEORIGIN`, `strict-origin-when-cross-origin`).
   - Предупреждающий баннер в панели и консоли при работе с дефолтным токеном.

---

## 🏗 Архитектура и структура модулей

Репозиторий представляет собой единую экосистему:

```text
├── server.ts                  # Точка входа Express, подключение middleware, роутов и статики
├── .env.example               # Шаблон всех поддерживаемых переменных
├── client/                    # Нативный десктопный клиент (PEC-App)
│   ├── Windows/               # DirectX 11 / Dear ImGui GUI, служба, CLI и NSIS-инсталлятор
│   └── Linux/                 # Linux CLI, демон и скрипты развертывания systemd
├── docs/
│   └── openapi.yaml           # Спецификация OpenAPI 3.1 (модель двух токенов)
├── public/
│   ├── dashboard.css          # Стили панели управления
│   └── dashboard.min.js       # Собранный модульный бандл UI (esbuild)
├── src/
│   ├── client/                # Модульный TypeScript-исходник UI дашборда (core, tabs)
│   ├── middleware/
│   │   └── security.ts        # Заголовки безопасности, CORS и sliding-window rate-limiter
│   ├── routes/
│   │   ├── credsRoutes.ts     # /creds, /api/sync, /proxy.pac (проверка токена и лимитов)
│   │   ├── appBuilderRoutes.ts# /api/app-builder/* (сборка клиентов и генерация профилей)
│   │   ├── appSyncRoutes.ts   # /api/app/* (регистрация и сопряжение клиентов)
│   │   ├── releasesRoutes.ts  # /api/releases/* (загрузка релизов и менеджер откатов)
│   │   ├── routingRoutes.ts   # /api/routing/* (профили и гео-категории)
│   │   ├── instancesRoutes.ts # /api/instances/*, /api/config
│   │   ├── builderRoutes.ts   # /api/builder/*, /api/extension/*
│   │   ├── rotationRoutes.ts  # /api/rotation/*, /api/3xui/test (SSRF-защита)
│   │   ├── metricsRoutes.ts   # /metrics, /api/metrics (Prometheus-экспозиция метрик)
│   │   └── systemRoutes.ts    # /healthz, /api/status, /api/github/releases
│   ├── views/
│   │   └── dashboardView.ts   # HTML-шаблоны и оформление панели управления
│   ├── appPackager.ts         # Сборщик инсталляторов клиента, профилей и PowerShell скриптов
│   ├── releases.ts            # Менеджер релизов, механизм откатов и проверка SHA-256
│   ├── instances.ts           # Реестр активных устройств с защитой LRU
│   ├── logger.ts              # Структурированный логгер с маскированием секретов
│   ├── metrics.ts             # Prometheus-метрики (синхронизация флота, 3x-ui, rate limits)
│   ├── packager.ts            # Сборщик Chrome CRX, RSA-подпись, генератор GPO
│   ├── rotate.ts              # Хранилище учетных данных, интеграция 3x-ui, SSRF-валидатор
│   ├── routing.ts             # Smart PAC генератор, пресеты, парсер geodata
│   └── scheduler.ts           # Планировщик периодической ротации
├── extension/                 # Исходный шаблон расширения Chrome Manifest V3
└── dist/
    ├── unpacked/              # Сгенерированное готовое расширение (Load unpacked в Chrome)
    ├── updates/               # Собранные пакеты CRX, ZIP, updates.xml
    ├── templates/app/         # Скомпилированные бинарники десктопного клиента
    └── server.cjs             # Скомпилированный production-бандл сервера
```

---

## ⚙️ Настройка конфигурации (.env)

Скопируйте пример файла конфигурации:

```bash
cp .env.example .env
```

| Переменная | Значение по умолчанию | Описание |
| :--- | :--- | :--- |
| `PORT` | `3000` | Порт, на котором запускается веб-сервер |
| `HOST` | `0.0.0.0` | Сетевой интерфейс прослушивания (0.0.0.0 для всех интерфейсов) |
| `PUBLIC_BASE_URL` | *(пусто)* | Публичный URL сервера в updates.xml / GPO-артефактах и клиентах; защищает от Host-header poisoning. **Обязателен в prod** (валидация: только origin, без пути и слэша) |
| `TRUST_PROXY` | `false` | Режим работы за reverse-proxy: `false` (прямой доступ), `1` (один хоп прокси), `true` (доверять заголовкам X-Forwarded-For) |
| `HTTP_PORT` | `80` | Внешний HTTP-порт хоста в `docker-compose.prod.yml` |
| `HTTPS_PORT` | `443` | Внешний HTTPS-порт хоста в `docker-compose.prod.yml` |
| `EXT_SHARED_TOKEN` | `corp-proxy-secret-token-change-me` | **Важно:** Fleet-токен расширений и клиентов (заголовок `X-Ext-Token` / `X-Fleet-Token`), низкие привилегии — зашивается в CRX/GPO-артефакты |
| `ADMIN_TOKEN` | *(нет; обязателен в prod)* | **Важно:** Админ-токен для ВСЕХ management-API (`X-Admin-Token`). Должен отличаться от `EXT_SHARED_TOKEN`; никогда не попадает в артефакты |
| `ADMIN_USERNAME` | `admin` | Логин администратора для входа в веб-панель (bootstrap) |
| `ADMIN_PASSWORD` | *(fallback на `ADMIN_TOKEN`)* | Начальный пароль веб-панели; сохраняется в виде scrypt-хеша в `DASHBOARD_AUTH_PATH` |
| `PAC_REQUIRE_SIGNATURE` | `false` | Требовать проверку криптографической HMAC-SHA256 подписи для запросов `/proxy.pac` |
| `PAC_SIGNING_SECRET` | *(fallback на `EXT_SHARED_TOKEN`)* | Секретный HMAC-ключ для генерации и валидации подписей запросов `/proxy.pac` |
| `ALLOW_INTERNAL_PANEL` | `false` | Разрешить обращение к 3x-ui панелям в частных сетях RFC 1918 без блокировки SSRF-фильтром |
| `PEC_PRIVATE_KEY_PATH` | *(пусто)* | Путь к файлу закрытого ключа RSA (.pem) для подписи CRX-пакетов расширения (по умолчанию генерируется `extension/key.pem`) |
| `PEC_PRIVATE_KEY_PEM` | *(пусто)* | Содержимое RSA закрытого ключа в формате PEM одной строкой (для сред контейнеризации) |
| `DATA_DIR` | `./data` | Базовый каталог для постоянных файлов состояния и настроек |
| `PROXIES_STORE_PATH` | `./data/proxies.json` | Путь к хранилищу добавленных прокси-узлов |
| `CREDS_STORE` | `./data/current_creds.json` | Путь к файлу актуальных учетных данных прокси |
| `DASHBOARD_AUTH_PATH` | `./data/dashboard_auth.json` | Путь к хранилищу учетных данных веб-панели (scrypt-хеш, не в открытом виде) |
| `PROXY_CONFIG_PATH` | `./data/proxy_config.json` | Путь к сохраненным параметрам прокси |
| `ROUTING_PROFILES_PATH` | `./data/routing_profiles.json` | Путь к хранилищу профилей маршрутизации |
| `ROUTING_PRESETS_PATH` | `./data/routing_presets.json` | Путь к хранилищу встроенных и пользовательских гео-пресетов маршрутизации |
| `INSTANCES_META_PATH` | `./data/instances_meta.json` | Путь к хранилищу метаданных подключенных клиентских инстансов |
| `ROTATION_CONFIG_PATH` | `./data/rotation_config.json` | Путь к конфигурации планировщика ротации |
| `ROTATION_HISTORY_PATH` | `./data/rotation_history.json` | Путь к журналу истории ротаций учетных данных |
| `BUILDER_CONFIG` | `./data/extension_build_config.json` | Путь к файлу конфигурации сборки браузерного расширения |
| `APP_BUILD_CONFIG` | `./data/app_build_config.json` | Путь к файлу конфигурации десктопного клиента PEC-App |
| `APP_BUILD_INFO` | `./data/app_build_info.json` | Путь к метаданным последней сборки десктопного клиента |
| `PANELS_3XUI_PATH` | `./data/panels_3xui.json` | Путь к хранилищу параметров подключения к панелям 3x-ui |
| `RELEASES_META_PATH` | `./data/releases_meta.json` | Путь к метаданным релизов и журналам версий |
| `PEC_RELEASES_DIR` | *(пусто)* | Каталог публикаций релизов десктопного клиента и расширения (по умолчанию `./dist/releases`) |
| `PEC_UPDATES_DIR` | *(пусто)* | Каталог отдачи CRX/updates.xml для автообновления Chrome по GPO (по умолчанию `./dist/updates`) |
| `PROXY_HOST` | `10.0.0.1` | Хост/IP корпоративного прокси по умолчанию |
| `PROXY_PORT` | `10809` | Порт корпоративного прокси по умолчанию |
| `PROBE_INSECURE_TLS` | `false` | Игнорировать ошибки TLS-сертификатов при probe-проверке доступности прокси-узлов |
| `PROXY_ECHO_URL` | *(пусто)* | URL echo-эндпоинта для проверки egress-IP прокси-узлов (по умолчанию `http://api.ipify.org?format=json`) |
| `PEC_SYNC_INTERVAL_MIN` | `15` | Интервал фоновой периодической синхронизации расширения и десктопного приложения в минутах (алиас: `PEC_SYNC_INTERVAL_MINUTES`) |
| `ROTATION_INTERVAL_MIN` | `1440` | Интервал автоматической ротации учетных данных прокси в минутах (24 часа) |
| `APP_REPAIR_STALE_DAYS` | `7` | Порог «устаревания» re-pair в днях: stale-запись инстанса перепривязывается по fleet-токену только после молчания дольше порога (диапазон 1..365; мусор → default) |
| `META_GC_STALE_DAYS` | `90` | Период молчания в днях, после которого записи `instances_meta.json` удаляются `POST /api/instances/gc-stale` / периодическим sweep (диапазон 1..3650; записи без lastSeen не удаляются; сам sweep включается отдельно через `META_GC_SWEEP_ENABLED=true`) |
| `XUI_PANEL_URL` | `https://3xui-host:2053/basepath` | URL панели управления 3x-ui |
| `XUI_ADMIN_USER` | `admin` | Логин администратора 3x-ui |
| `XUI_ADMIN_PASS` | `change-me` | Пароль администратора 3x-ui |
| `XUI_INBOUND_REMARK` | `squid-in` | Примечание (Remark) целевого инбаунда для ротации |
| `XUI_INBOUND_TAG` | *(пусто)* | Тег конкретного инбаунда Xray для ротации; пусто = автопоиск по `XUI_INBOUND_REMARK` |
| `XUI_INSECURE_SKIP_VERIFY` | `false` | Отключить проверку TLS-сертификата панели 3x-ui. ⚠️ Риск MITM: только для self-signed сертификатов в изолированном сетевом контуре |
| `UPDATE_CHECK_REPO` | `vlv-code/PEC` | Репозиторий GitHub для проверки обновлений версий |
| `CODE_SIGN_DIR` | `./certs` | Каталог для хранения сертификатов и ключей подписи кода |
| `CODE_SIGN_PFX_PATH` | *(пусто)* | Путь к PFX/P12 сертификату Authenticode для подписи Windows EXE/MSI |
| `CODE_SIGN_PASSWORD` | *(пусто)* | Пароль к PFX-сертификату подписи кода |
| `CODE_SIGN_MASTER_KEY` | *(пусто)* | Мастер-ключ для AES шифрования паролей сертификатов на диске |
| `CODE_SIGN_TYPE` | `commercial` | Тип сертификата: `commercial` (доверенный УЦ) или `internal` (корпоративный) |
| `CODE_SIGN_SUBJECT` | `"Corporate Proxy Code Signing"` | Имя субъекта сертификата при генерации или отображении |
| `CODE_SIGN_ISSUER` | `"Corporate CA"` | Издатель сертификата |
| `CODE_SIGN_TIMESTAMP_URL` | `http://timestamp.digicert.com` | URL сервера меток времени RFC 3161 |
| `LOG_LEVEL` | `info` | Уровень детализации логирования сервера (`debug`, `info`, `warn`, `error`) |
| `LOG_FORMAT` | *(пусто)* | Формат логов: `text` (читаемый, по умолчанию) или `json` (структурированный; включается автоматически в production) |
| `PEC_METRICS_PUBLIC` | `false` | Разрешить публичный доступ к `/metrics` без передачи `ADMIN_TOKEN` |
| `AD_ENABLED` | `false` | Включение периодической синхронизации и валидации пользователей в Active Directory / LDAP |
| `AD_LDAP_URL` | `ldaps://dc01.corp.local:636` | URL LDAP-сервера (рекомендуется защищенный протокол LDAPS на порту 636) |
| `AD_BIND_DN` | `CN=svc_pec,OU=ServiceAccounts,DC=corp,DC=local` | Учетная запись службы (Bind DN) для чтения структуры каталога |
| `AD_BIND_PASSWORD` | *(пусто)* | Пароль служебной учетной записи AD |
| `AD_SEARCH_BASE` | `DC=corp,DC=local` | Базовый корень поиска учетных записей пользователей |
| `AD_REQUIRED_GROUP_DN` | `CN=SEC-Proxy-Users,OU=Groups,DC=corp,DC=local` | Обязательная группа безопасности (Distinguished Name) для доступа к флоту прокси |
| `AD_SYNC_INTERVAL_SEC` | `300` | Интервал опроса Active Directory и обновления локального кэша в секундах |
| `AD_REJECT_UNKNOWN_USERS` | `true` | Отклонять ли запросы синхронизации от неизвестных или заблокированных в AD пользователей (Kill-Switch) |
| `AD_TLS_REJECT_UNAUTHORIZED` | `true` | Проверять ли валидность TLS-сертификата контроллера домена при LDAPS-соединении |
| `AD_CONFIG_PATH` | *(пусто)* | Путь к конфигурации AD-интеграции, сохраняемой из веб-панели (по умолчанию `./data/ad_config.json`) |
| `AD_CACHE_PATH` | *(пусто)* | Путь к кэшу пользователей AD для мгновенных решений Kill-Switch (по умолчанию `./data/ad_cache.json`) |

> ⚠️ **Предупреждение по безопасности:** Обязательно замените `EXT_SHARED_TOKEN` и задайте отдельный `ADMIN_TOKEN` перед запуском в рабочей среде! Дашборд и management-API авторизуются через `ADMIN_TOKEN` (заголовок `X-Admin-Token`), а не через fleet-токен.
>
> **Примечание к деплою - только один процесс.** PEC держит всё runtime-состояние в одном
> процессе (реестр инстансов, профили маршрутизации, таймер ротации) с зеркалом в локальные JSON-сторы.
> Запускайте **один** процесс сервера на каталог состояния: несколько реплик или PM2 cluster
> повредят общие сторы и разъедят in-memory состояние. Горизонтальное масштабирование потребует
> сначала внешнего общего хранилища. Персистентные записи атомарны (tmp + rename), а CIDR-правила PAC
> матчят только host-литералы IP (домены, резолвящиеся в приватные диапазоны, покрывайте
> доменными правилами вида `*.corp.local`) — см. SECURITY.md.
>

---

## 🚀 Сценарии развертывания

### Вариант 1: Локальный запуск через Node.js (Standalone)

Требования: установленный Node.js версии 20+.

```bash
# 1. Клонирование репозитория
git clone https://github.com/vlv-code/PEC.git
cd PEC

# 2. Установка зависимостей
npm install

# 3. Настройка файла .env
cp .env.example .env
nano .env   # укажите уникальные EXT_SHARED_TOKEN и ADMIN_TOKEN

# 4. Запуск в режиме разработки
npm run dev

# Либо компиляция и production-запуск
npm run build            # Сборка UI дашборда и серверного бандла (build:ui && build:server)
npm run build:ui         # Сборка модульного интерфейса дашборда (public/dashboard.min.js)
npm run build:server     # Сборка серверного бандла (dist/server.cjs)
npm run build:extension  # Сборка и упаковка расширения Chrome
npm start
```

Панель управления доступна по адресу `http://localhost:3000`.

---

### Вариант 2: Запуск в Docker Compose (Рекомендуется для серверов)

> ⚠️ **Новые переменные окружения добавляются в двух местах.** Docker Compose прокидывает в контейнер только те переменные, что объявлены в секции `environment:` сервиса `pec-server`. Добавив переменную только в `.env`, вы НЕ измените поведение контейнера: продублируйте её строкой вида `- VAR=${VAR:-default}` в `docker-compose.yml` (и `docker-compose.prod.yml`), затем `docker compose up -d`. Проверка проброса: `docker compose config | grep VAR` или `docker exec pec-proxy-server printenv VAR`.


Порт контейнера динамически привязывается к интерфейсу согласно переменным `HOST` и `PORT` в `.env` (по умолчанию `0.0.0.0:3000`):

```bash
# 1. Настройка окружения
cp .env.example .env
nano .env

# 2. Сборка и запуск контейнера
docker compose up -d --build

# 3. Просмотр логов
docker compose logs -f pec-server
```

Для production-развертывания с автоматической терминацией SSL через Nginx используйте `docker-compose.prod.yml`:
```bash
docker compose -f docker-compose.prod.yml up -d --build
```

---

### Вариант 3: Служба Linux systemd (Ubuntu / Debian / CentOS)

Используйте автоматический скрипт:

```bash
sudo bash deploy/install-systemd.sh
```

Управление сервисом:
```bash
sudo systemctl status pec-server
sudo journalctl -u pec-server -f
sudo systemctl restart pec-server
```

---

### Вариант 4: Реверс-прокси Nginx + SSL

```bash
sudo cp deploy/nginx-proxy.conf /etc/nginx/sites-available/pec-proxy.conf
sudo ln -s /etc/nginx/sites-available/pec-proxy.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

---

## 🔒 Механизмы безопасности

- **Защита от атак по времени**: Значение токена `X-Ext-Token` проверяется через `crypto.timingSafeEqual`.
- **Защита от SSRF**: Проверка подключения к 3x-ui запрещает обращения к адресам облачных метаданных (`169.254.169.254`, `metadata.google.internal`) и небезопасным схемам (`file://`, `ftp://`).
- **Санитайзинг PAC-скрипта**: Все имена узлов, порты и доменные маски очищаются от кавычек, спецсимволов и переводов строк.
- **Ограничение частоты запросов**: Встроенные rate-limiter'ы защищают `/creds` (60 запр/мин), `/api/sync` (120 запр/мин) и `/api/3xui/test` (15 запр/мин).
- **Защита памяти реестра инстансов**: Автоматическое LRU-вытеснение устаревших записей при достижении лимита в 2000 устройств.
- **Active Directory Zero-Trust и защита от спуфинга**: Серверная интеграция с корпоративным каталогом по протоколу LDAPS (`AD_ENABLED=true`). При первичной синхронизации `instanceId` жестко связывается с переданным `domainUser`; попытки подмены доменной учетной записи блокируются с кодом 403. При включенном `AD_REJECT_UNKNOWN_USERS=true` любые клиенты без подтвержденной доменной идентичности переводятся в DIRECT режим.
- **Непривилегированный пользователь**: Контейнеры Docker и сервис systemd запускаются от пользователя `pecuser`.

---

## 🧪 Тестирование и Сборка

```bash
# Проверка типов TypeScript
npm run lint

# Запуск автоматизированного тестового набора (600+ тестов)
npm test

# Сборка production бандла
npm run build
```

---

### MSI-установщик десктопного клиента

При сборке десктопного клиента (`build-binaries` / релиз-архив) MSI-установщик собирается **on-demand** через msitools/wixl (Linux-контейнер) или WiX Toolset (Windows): в пакет встраиваются актуальные бинарники и профиль `pec_profile.pbprofile` из build-конфига (имя, сервер, тема, fleet-токен по двухтокенной модели), версия берётся из единого источника. Заголовок ответа `X-PEC-MSI-Source: on-demand-build` отличает свежую сборку от резервной копии.

Если компилятор MSI недоступен — отдаётся **намеренно нейтральный emergency-fallback** `templates/app/windows/PEC-App.msi` (`X-PEC-MSI-Source: template-fallback`): токен-нейтральный пакет (fleet-токен provisioning через GPO/managed storage), актуальный на момент CLOSURE-4C; используется только как резерв при недоступной on-demand сборке.

## 🧩 Упаковка и тестирование расширения

### Сборка пакета через CLI
Для сборки расширения из командной строки:
```bash
# Укажите целевой URL сервера (обязательно)
PEC_SERVER_URL=https://pec.example.corp npm run pack:extension
```
Собранные ZIP и CRX артефакты генерируются в каталоге `dist/updates/`, а готовый к установке распакованный каталог — в `dist/unpacked/`.

> [!WARNING]
> Всегда загружайте **`dist/unpacked/`** в `chrome://extensions` (Режим разработчика -> "Загрузить распакованное расширение").
> **Никогда не загружайте исходный каталог `extension/` напрямую**: он содержит неподставленные плейсхолдеры сборки (`__PEC_SERVER_BASE__`) и не сможет подключиться к вашему серверу.

---

## Поддержать проект

Если PEC оказался полезным, можно поддержать развитие:

- [Boosty](https://boosty.to/oovlvoo)
- Криптовалюта: USDT, сеть TON (только USDT и только эта сеть, иначе средства будут потеряны):
  UQDASKlEmcoPuBr5-u5jSjLdXWfCiSfARjPc_wWW0qLbSreC

---

## 📄 Лицензия и сторонние компоненты

Распространяется под лицензией GNU Affero General Public License v3 (AGPL-3.0). Подробности в файле [LICENSE](LICENSE).

### Сторонние компоненты

| Компонент | Лицензия | Автор / Происхождение |
|---|---|---|
| **WinDivert** (v2.2.2-A) | LGPL-3.0-or-later | [Basil / reqable](https://github.com/reqable/WinDivert) |
| **Dear ImGui** (v1.91.5) | MIT | [Omar Cornut](https://github.com/ocornut/imgui) |
| **ProxyBridge** | MIT | [InterceptSuite / Sourav Kalal](https://github.com/InterceptSuite/ProxyBridge) |

Полные тексты лицензий и юридические уведомления приведены в файле [`assets/licenses/THIRD-PARTY-NOTICES.txt`](assets/licenses/THIRD-PARTY-NOTICES.txt).
