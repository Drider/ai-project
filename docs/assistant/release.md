# Первый выпуск помощника на VPS

Подготовка выполнена 17 декабря 2026 года. Документация помощника закоммичена в `62f9db7`; реализация до неё — в `19a3ddc`. Этот документ фиксирует подготовку выпуска, а не его завершение.

## Проверенное состояние

| Проверка | Результат |
| --- | --- |
| Состояние VPS | API healthy, Caddy работает; публичный health возвращает `6e4b2838402c26a119bca4f5155497a743cf5a3c`. |
| SSH deploy-пользователя | Доступ подтверждён без изменения контейнеров. |
| Архитектура и диск VPS | `x86_64`, свободно 33 ГБ на диске 38 ГБ. |
| Синхронизация ветки | На момент подготовки `origin/main` является предком ветки помощника; расхождений нет. |
| Тесты | 166 тестов, typecheck во всех пакетах и deploy smoke прошли. |
| Сборки | API и статические web/mobile собраны; API и web Docker-образы собраны для `linux/amd64`. |
| Контейнерный smoke | Миграция синтетической базы v1 → v2 сохраняет вещи и места; проверены integrity, 401 без токена, legacy API 200, assistant API 503 при выключенном флаге и backup с проверкой отдельным процессом. |
| Провайдер | Повторный [probe](provider-probe.md) прошёл на синтетических данных. |
| GitHub Secrets | По именам подтверждены ключ LLM, токен приложения, SSH-ключ и known_hosts, keystore Android и пароль. Значения секретов не извлекались. |

GitHub Variables уже подготовлены:

| Переменная | Значение |
| --- | --- |
| `ASSISTANT_ENABLED` | `false` |
| `LLM_ASSISTANT_MODEL` | `google/gemini-3.1-flash-lite` |
| `LLM_EMBEDDING_MODEL` | `text-embedding-3-small` |
| `LLM_BASE_URL` | `https://polza.ai/api/v1` |

Google выбрана для первого испытания после успешного синтетического probe вызовов инструментов и embeddings. Это предварительный выбор, а не результат сравнительной оценки с `deepseek/deepseek-v4.1-flash`. Качество ответов, соблюдение правил, скорость и стоимость двух моделей предстоит сравнить отдельно на одинаковом наборе запросов; сравнительный запуск не входит в блокирующие проверки первого испытания.

`LLM_EMBEDDING_BASE_URL` и отдельный `LLM_EMBEDDING_API_KEY` не заданы: используются общий URL и секрет `LLM_API_KEY`. Проверка провайдера использовала локальный ключ, поэтому доступность моделей для серверного ключа остаётся проверкой при активации. Изменение Variables не перезапускает уже работающий VPS.

## Копия перед первой миграцией

До merge и автоматического деплоя сохраните текущую БД v1, фотографии и конфигурацию. Обычная команда `scripts/backup-database.ts` ещё отсутствует в старом образе; для первой копии используется online backup API установленного `better-sqlite3` без запуска миграций приложения.

Подключитесь deploy-ключом к VPS:

```sh
ssh -i ~/.ssh/gde-deploy-github-actions deploy@85.198.101.115
```

Выполните следующий блок на VPS. Он временно останавливает API для согласованной пары БД/фото, создаёт копии и запускает прежний API при завершении блока. При ошибке не переходите к деплою, проверьте состояние контейнера и сохранённых копий.

```sh
(
  set -eu
  umask 077
  cd /opt/gde
  release_stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup_dir="/opt/gde/backups/pre-assistant-$release_stamp"
  mkdir -p "$backup_dir/database" "$backup_dir/photos"
  cp .env compose.yml "$backup_dir/"
  docker compose stop api
  trap 'docker compose start api >/dev/null' EXIT
  docker compose run --rm --no-deps -T api node --input-type=module <<'JS'
import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
mkdirSync('/data/backups', { recursive: true })
const target = '/data/backups/pre-assistant-' + randomUUID() + '.sqlite'
const db = new Database('/data/inventory.sqlite', { readonly: true, fileMustExist: true })
try { await db.backup(target) } finally { db.close() }
const verify = `
  const Database = require('better-sqlite3');
  const db = new Database(process.argv[1], {readonly:true,fileMustExist:true});
  if(db.pragma('integrity_check',{simple:true})!=='ok') process.exit(1);
  for(const name of ['places','items','photos']) db.prepare('SELECT COUNT(*) FROM '+name).get();
  console.log(JSON.stringify({integrity:'ok',userVersion:db.pragma('user_version',{simple:true})}));
  db.close();`
process.stdout.write(execFileSync(process.execPath, ['-e', verify, target], { encoding: 'utf8' }))
console.log(JSON.stringify({ backup: target }))
JS
  docker compose cp api:/data/backups/. "$backup_dir/database/"
  docker compose cp api:/data/photos/. "$backup_dir/photos/"
  printf 'Backup directory: %s\n' "$backup_dir"
)
```

Каталог содержит `.env` с секретами; сохраняйте его с ограниченным доступом. Скопируйте проверенную копию за пределы VPS. На момент подготовки документации этот блок на production не выполнялся и копия production-данных не создана.

## Доставка версии

Выпуск начинается после merge ветки `codex/inventory-assistant` в `main`. У репозитория default branch сейчас `codex/gde-chto-lezhit`, поэтому в PR нужно явно выбрать base `main`; менять default branch для этого выпуска не требуется.

Push в `main` запускает `.github/workflows/deploy.yml`: тесты, сборку образов, контейнерный smoke, публикацию в GHCR и обновление VPS. Android job собирает и подписывает APK версии `1.1.0` / versionCode `2`. Изменения интерфейса телефона становятся доступны после установки нового APK с прежней подписью.

Первый выпуск использует `ASSISTANT_ENABLED=false`. При открытии SQLite новый API автоматически выполняет миграцию до v2, сохраняет инвентарь и синхронизирует текстовые документы; embedding-запросы не запускаются. После успешного workflow сопоставьте SHA выпуска с health:

```sh
gh run list --repo Drider/ai-project --branch main --limit 3
curl --fail --silent --show-error https://ariadna-app.ru/api/health
```

Проверьте вход, список коробок, фотографии, прежний поиск и распознавание. При выключенном флаге новый раздел должен объяснять недоступность помощника.

Для подготовки CI на feature-ветке можно отдельно запустить workflow без production job:

```sh
gh workflow run deploy.yml --repo Drider/ai-project --ref codex/inventory-assistant
```

В этой ветке выполняется job `test`; `images`, `deploy`, `apk` пропускаются по условию `github.ref == 'refs/heads/main'`. Это не проверка подписанного APK и не деплой.

## Активация помощника

После проверки версии с выключенным флагом выполните [ручную приёмку](acceptance.md) на отдельном окружении. Для включения на VPS задайте флаг и повторно запустите workflow на `main`:

```sh
gh variable set ASSISTANT_ENABLED --repo Drider/ai-project --body true
gh workflow run deploy.yml --repo Drider/ai-project --ref main
```

При старте API начнётся фоновое построение embeddings существующего инвентаря. Проверьте `/assistant`, ответ с источниками, уточнение, отказ инструмента, карточку изменения и продолжение диалога в новом APK. Ручная приёмка и установка APK на реальное устройство на момент подготовки не выполнены.

Быстрое отключение выполняется теми же командами с `ASSISTANT_ENABLED=false`. Отключение не отменяет миграцию v2: возврат старого бинарника требует отдельного восстановления БД и фотографий по [runbook](runbook.md).
