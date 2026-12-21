# Где что лежит

Приложение запоминает содержимое коробок по фотографиям, помогает распознавать вещи и отвечает на вопрос «где это лежит?» в браузере и на Android.

## Как устроено

```mermaid
flowchart LR
  Web[Браузер] -->|HTTPS| Caddy[Caddy]
  Android[Android · Capacitor] -->|HTTPS| Caddy
  Caddy -->|файлы| WebApp[Nuxt Web · статика]
  Caddy -->|/api/*| API[Hono API]
  API --> DB[(better-sqlite3)]
  API --> Photos[Фотографии на диске]
  API --> LLM[Совместимый с OpenAI LLM API]
```

Репозиторий — pnpm-монорепа: `apps/api` — API и работа с данными, `apps/web` — веб-клиент, `apps/mobile` — Nuxt-клиент с Capacitor, `packages/contracts` и `packages/api-client` — общие схемы и типизированный API-клиент.

Раздел «Помощник» доступен в вебе и Android и использует общие серверные диалоги. Он ищет по собственному инвентарю и предлагает изменения отдельной карточкой, которую нужно подтвердить; удаление остаётся в обычном интерфейсе. Быстрый поиск продолжает работать независимо от помощника. Для локального запуска помощник выключен по умолчанию; включите `ASSISTANT_ENABLED=true` и задайте `LLM_EMBEDDING_MODEL`.

На главной странице поиск по фото принимает до трёх снимков, находит похожие записи каталога и позволяет сохранить выбранные кадры в новой или существующей вещи. См. [руководство по поиску по фото](docs/photo-search.md).

Пользователь может включить оформление Pip-Boy отдельно для каждого каталога. Настройка сохраняется на сервере и обновляется при следующем входе или возврате клиента из фона; по умолчанию остаётся обычное оформление. Подробности и эскиз: [спецификация Pip-Boy](docs/superpowers/specs/2026-12-21-pip-boy-design.md), [план реализации](docs/superpowers/plans/2026-12-21-pip-boy.md), [эскиз интерфейса](docs/superpowers/specs/2026-12-21-pip-boy-preview.html).

## Локальный запуск

Нужны Node.js 24.15 или новее и pnpm 12.29.0. Для API также задайте параметры LLM и токен доступа.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
```

Заполните в `.env` `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_VISION_MODEL`, `LLM_TEXT_MODEL` и `APP_ACCESS_TOKEN`. Токен должен содержать не менее 32 символов. Затем запустите API и веб-клиент в отдельных терминалах:

```sh
node --env-file=.env apps/api/src/server.ts
```

```sh
pnpm --filter @gde/web dev
```

API доступно на `http://localhost:3000`, веб-клиент — на `http://localhost:3001`. В режиме разработки веб-клиент проксирует `/api/*` на локальный API.

Проверки монорепы:

```sh
pnpm typecheck
pnpm test
```

Для Android нужен Android Studio с Android SDK и JDK 21. Чтобы адрес API попал в собранное приложение, укажите его при генерации:

```sh
NUXT_PUBLIC_API_BASE=https://app.example.com pnpm --filter @gde/mobile build:android
```

## Фотографии и данные

SQLite-база `inventory.sqlite` и файлы фотографий хранятся в `DATA_DIR` (локально по умолчанию `./data`). API принимает JPEG, PNG и WebP размером до 10 МиБ на фотографию.

Приложение показывает предупреждение, когда занятый объём фото коробок, вещей и поиска достигает 8 ГиБ. В расчёт входят и вложения диалогов, и временные кадры до очистки. Порог задаётся переменной `PHOTO_STORAGE_WARNING_BYTES` и по умолчанию равен `8589934592`; загрузка фотографий при достижении порога не блокируется.

## Развёртывание

GitHub Actions запускается при push в `main`: проверяет типы и тесты, публикует API и веб-образы в GHCR, запускает `deploy/deploy.sh` и собирает подписанный APK как артефакт. Workflow также можно запустить вручную из GitHub Actions. Caddy принимает HTTPS на портах 80 и 443, отдаёт статический веб-клиент и проксирует `/api/*` к API.

Перед запуском workflow создайте GitHub Variables:

| Variable | Значение |
|---|---|
| `DOMAIN` | Домен без `https://`, DNS которого указывает на VPS |
| `SSH_HOST` | SSH-адрес deploy-пользователя, например `deploy@vps.example.com` |
| `LLM_BASE_URL` | Базовый URL API провайдера моделей |
| `LLM_VISION_MODEL` | ID модели для распознавания изображений |
| `LLM_VISION_REASONING_EFFORT` | Режим рассуждений при распознавании фото. При деплое по умолчанию `none`. |
| `LLM_TEXT_REASONING_EFFORT` | Режим основной модели быстрого поиска. При деплое по умолчанию `none`. |
| `LLM_TEXT_MODEL` | ID модели для текстового поиска |
| `PHOTO_STORAGE_WARNING_BYTES` | Порог предупреждения в байтах; необязательная, по умолчанию `8589934592` |
| `ASSISTANT_ENABLED` | Включить помощника; по умолчанию `false` |
| `LLM_ASSISTANT_MODEL` | ID модели помощника; по умолчанию `LLM_TEXT_MODEL` |
| `LLM_EMBEDDING_MODEL` | ID embedding-модели; обязателен, если помощник включён |
| `LLM_EMBEDDING_BASE_URL` | URL embedding API; по умолчанию `LLM_BASE_URL` |
| `GRAFANA_ADMIN_USER` | Имя администратора Grafana; необязательно, по умолчанию `admin` |

Необязательный GitHub Secret `LLM_EMBEDDING_API_KEY` задаёт отдельный ключ embedding API; без него используется `LLM_API_KEY`.
Для мониторинга перед первым deploy задайте GitHub Secrets `GRAFANA_ADMIN_PASSWORD` (не короче 24 символов) и `MONITORING_API_TOKEN` (случайная строка не короче 32 символов). Для интерактивного ввода без значения в истории shell используйте `gh secret set GRAFANA_ADMIN_PASSWORD --repo Drider/ai-project` и `gh secret set MONITORING_API_TOKEN --repo Drider/ai-project`; CLI запросит значения скрытым вводом. Первый секрет задаёт пароль входа Grafana. При желании задайте Variable `GRAFANA_ADMIN_USER`.

После deploy Grafana доступна по `https://<DOMAIN>/monitoring/`; Prometheus доступен только во внутренней Docker-сети. Compose автоматически разворачивает Prometheus, Grafana и node-exporter с dashboard здоровья VPS и LLM использования. API выдаёт метрики на внутреннем `/metrics`; накопительные LLM counters сбрасываются при перезапуске API и пригодны для оперативных графиков. Точная история и списки вызовов хранятся отдельно в SQLite мониторинга. Observer предоставляет закрытый API приёма событий, сводки за период, топ запросов и настройки порогов.
Telegram-настройки: Secret `TELEGRAM_BOT_TOKEN` (токен `@ariadna_monitoring_bot`), необязательные Variables `TELEGRAM_OWNER_ID` и `TELEGRAM_CHAT_ID` (по умолчанию оба `159769594`), необязательная Variable `OBSERVER_MODEL`. Пока токен не задан, контейнер Observer запускается без Telegram polling. API сохраняет события в локальную outbox SQLite и отправляет их Monitor API пакетами с повтором после отказа.

Например:

```sh
gh variable set DOMAIN --body 'app.example.com'
gh variable set SSH_HOST --body 'deploy@vps.example.com'
gh variable set LLM_BASE_URL --body 'https://llm.example.com/v1'
gh variable set LLM_VISION_MODEL
gh variable set LLM_TEXT_MODEL
# Необязательно: изменить порог предупреждения о размере фотографий.
gh variable set PHOTO_STORAGE_WARNING_BYTES --body '8589934592'
```

До первого деплоя направьте DNS-запись домена на VPS и разрешите входящие TCP-подключения на порты 80 и 443.

Для полной подготовки новой Ubuntu 26.04 и первого запуска выполните из чистого checkout одну команду:

```sh
./deploy/bootstrap-vps.sh root@85.198.101.115 ariadna-app.ru
```

Перед запуском должны быть заполнены `.env`, root SSH-ключ и его подтверждённый ключ сервера в `~/.ssh/known_hosts`; пара GitHub deploy-ключа должна лежать в `~/.ssh/gde-deploy-github-actions` и рядом в файле `.pub`. Команда устанавливает Docker Compose, настраивает SSH только по ключам, UFW и Fail2ban, создаёт пользователя `deploy`, собирает образы на VPS, запускает Compose и ждёт успешного HTTPS health check. Для другого ключа root укажите путь третьим аргументом. Сценарий можно запускать повторно: он заменяет код и контейнеры, сохраняет `api-data` с базой и фото и `caddy-data` с сертификатами. Он не выполняет `docker compose down -v` и не удаляет постоянные тома.

Пользователь `deploy` состоит в группе `docker`, которая фактически даёт root-уровень управления контейнерами. Ключ ограничен от X11, agent и port forwarding; парольный SSH-вход выключен, root-вход оставлен только по ключу.

Создайте GitHub Secrets, вводя значения через stdin, чтобы не сохранять их в истории команд и не отправлять в чат:

```sh
gh secret set SSH_PRIVATE_KEY < ~/.ssh/gde-deploy-github-actions
gh secret set SSH_KNOWN_HOSTS < ./verified-known-hosts
gh secret set LLM_API_KEY
gh secret set ANDROID_KEYSTORE_PASSWORD
```

`gh secret set` без `--body` принимает значение из stdin; для текстового секрета CLI откроет ввод. Подробности: [справка GitHub CLI](https://cli.github.com/manual/gh_secret_set).

Сгенерируйте токен доступа в файл с правами только для вашего пользователя, сохраните его значение в менеджере паролей и передайте GitHub из этого файла. Этот же токен нужно вводить в браузере и приложении:

```sh
umask 077
openssl rand -hex 32 | tr -d '\n' > "$HOME/.gde-lezhit-app-token"
gh secret set APP_ACCESS_TOKEN < "$HOME/.gde-lezhit-app-token"
```

`SSH_KNOWN_HOSTS` должен содержать проверенный ключ хоста VPS. Сначала получите отпечаток ключа у провайдера или другим доверенным способом, затем подготовьте файл known_hosts.

Для GitHub Actions используется отдельный ключ `~/.ssh/gde-deploy-github-actions`; не используйте для него личный root-ключ. На VPS SSH-ключ deploy-пользователя ограничен от X11, agent и port forwarding. Пользователь `deploy` может управлять контейнерами через группу `docker` и запускать только root-owned helper `/usr/local/sbin/gde-install-docker` для установки Docker из Ubuntu APT и включения службы. Членство в группе `docker` даёт фактически root-уровень управления контейнерами.

Для подписанного APK создайте release keystore локально. Сохраните файл keystore отдельно в надёжном месте: без исходного ключа нельзя обновлять установленное приложение тем же Android application ID. Введите один и тот же пароль для keystore и ключа; alias должен быть `gde-lezhit`.

```sh
keytool -genkeypair -v -keystore gde-release.keystore -alias gde-lezhit -keyalg RSA -keysize 2048 -validity 10000
base64 -i gde-release.keystore | tr -d '\n' | gh secret set ANDROID_KEYSTORE_BASE64
```

При первом успешном workflow на `main` образы публикуются в `ghcr.io/drider/ai-project-api` и `ghcr.io/drider/ai-project-web`, сервис запускается на VPS, а подписанный APK становится доступен среди артефактов GitHub Actions.

## Резервные копии

API использует постоянный Docker volume `api-data` для базы и фотографий; Caddy хранит сертификаты в `caddy-data`. Подготовлены команда резервной копии SQLite с проверкой целостности и инструкции по восстановлению; снимок базы не включает фотографии, их нужно копировать отдельно. См. [операционный runbook](docs/assistant/runbook.md).

## Документы проекта

- [Поиск по фото: использование, хранение снимков и API](docs/photo-search.md)
- [AI-помощник: возможности, запуск, инструменты и работа RAG](docs/assistant/README.md)
- [API и архитектура помощника](docs/assistant/api.md)
- [Подготовка первого выпуска помощника на VPS](docs/assistant/release.md)
- [Описание сервиса, процесса выпуска и статуса требований задания](docs/service-overview.md)
- [Спецификация](docs/superpowers/specs/2026-12-15-gde-chto-lezhit-design.md)
- [План реализации](docs/superpowers/plans/2026-12-15-gde-chto-lezhit.md)
- [Спецификация AI-помощника с инструментами и RAG](docs/superpowers/specs/2026-12-16-inventory-assistant-design.md)
- [План реализации AI-помощника](docs/superpowers/plans/2026-12-16-inventory-assistant.md)
- [Сценарии приёмки помощника](docs/assistant/acceptance.md)
- [Операционный runbook помощника и резервных копий](docs/assistant/runbook.md)
- [Результаты оценки RAG](docs/assistant/rag-evaluation.md)
- [Мониторинг сервиса и возможности Telegram-бота](docs/monitoring/README.md)
- [Надёжность и стоимость AI под нагрузкой](docs/monitoring/llm-reliability.md)
- [Настройка и эксплуатация мониторинга](docs/monitoring/operations.md)
- [Подтверждаемое управление стеком мониторинга](docs/monitoring/control.md)
- [Приёмка агента мониторинга](docs/monitoring/acceptance.md)
- [Журнал проверок](.superpowers/sdd/2026-12-15-gde-chto-lezhit/progress.md)
