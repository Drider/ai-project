# Операционный runbook AI-помощника

## Включение

- `ASSISTANT_ENABLED` по умолчанию `false`. Сначала выпускайте API с помощником выключенным, проверьте health и legacy API, затем включайте флаг только в тестовом окружении.
- При включённом помощнике обязателен `LLM_EMBEDDING_MODEL`. `LLM_ASSISTANT_MODEL` по умолчанию равен `LLM_TEXT_MODEL`; URL и ключ embeddings по умолчанию берутся из обычной конфигурации LLM.
- Настройте `ASSISTANT_ENABLED`, `LLM_ASSISTANT_MODEL`, `LLM_EMBEDDING_MODEL`, `LLM_EMBEDDING_BASE_URL` как GitHub Variables. Отдельный `LLM_EMBEDDING_API_KEY` задавайте только как GitHub Secret, если нужен другой ключ.
- Прежде чем включать помощника пользователям: выполните provider probe, synthetic RAG evaluation, тестовый backfill на целевой конфигурации, ручную приёмку браузера и Android. Сохраните результаты в [acceptance.md](acceptance.md).
- Запускайте один API worker для SQLite-файла. Несколько процессов API на одной базе не поддерживаются.

## Резервная копия SQLite и фотографий

CLI выполняет согласованную online backup копию SQLite через `better-sqlite3`, затем открывает копию в отдельном Node процессе и проверяет `PRAGMA integrity_check`, версию схемы и наличие таблиц инвентаря/истории/действий. Фотографии находятся рядом с БД в `DATA_DIR`, но в SQLite backup не входят. Храните копию вне VPS с ограниченным доступом.

Перед копированием остановите API, чтобы база и набор файлов фото не менялись во время общего снимка:

```sh
cd /opt/gde
docker compose stop api
docker compose run --rm --no-deps api node scripts/backup-database.ts /data/inventory.sqlite /data/backups
mkdir -p ./backup/database ./backup/photos
docker compose cp api:/data/backups/. ./backup/database/
docker compose cp api:/data/photos/. ./backup/photos/
docker compose start api
```

Команда выведет JSON с путём, целостностью БД и количеством строк, включая диалоги и подтверждённые действия. Убедитесь, что `integrity` равно `ok`, затем скопируйте каталог `backup` за пределы VPS. Хранение только в Docker volume не является внешней резервной копией. При ошибке backup не удаляйте предыдущие проверенные копии.

Проверка уже созданного файла:

```sh
docker compose run --rm --no-deps api node scripts/backup-database.ts --verify /data/backups/<backup-file>.sqlite
```

Перед восстановлением остановите API, сохраните текущую БД и фото отдельно, восстановите соответствующую пару копий в `DATA_DIR`, проверьте права пользователя `node` и запустите API. Затем проверьте `integrity_check`, `/api/health`, количество инвентаря, фото и историю диалогов. Сначала выполните пробное восстановление в отдельный `DATA_DIR`; не перезаписывайте единственную копию.

## Переиндексация и диагностика

- Проверьте конфигурацию provider API и запустите provider probe по инструкции в [provider-probe.md](provider-probe.md).
- Сверьте результат поиска и порог с [rag-evaluation.md](rag-evaluation.md). Synthetic evaluation не заменяет проверку на целевом VPS.
- При массовой переиндексации сначала проверьте свободное место и сделайте backup. Запустите `apps/api/scripts/reindex-inventory.ts` из checkout с тем же `.env` и `DATA_DIR`, затем изучите сводку успешных и ошибочных документов. Повторный запуск предназначен для повторной обработки ошибочных документов.
- Если модель или embeddings недоступны, выставьте `ASSISTANT_ENABLED=false`; старый поиск должен оставаться доступен. Исправьте настройки и проверьте probe до повторного включения.

## Откат

Для временного отключения помощника выставьте `ASSISTANT_ENABLED=false` и выпустите конфигурацию на той же версии API. Не запускайте старый бинарник поверх базы с более новой `user_version`: миграция вперёд аддитивна, обратная совместимость старого приложения с новой схемой не гарантирована.

Восстановление старого SQLite backup удалит все записи инвентаря и диалоги, созданные после снимка. Останавливайте сервис, согласуйте временную потерю этих данных и восстанавливайте БД вместе с соответствующими фотографиями. После запуска проверьте целостность и основные сценарии.
