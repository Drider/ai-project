# Приёмка агента мониторинга

## Локально проверено

| Область | Проверка |
| --- | --- |
| Модель | Фиксированный ID `deepseek/deepseek-v4.1-flash-1214`; адаптер отправляет tool schema и читает usage. Unit-тесты используют mock HTTP. |
| Цикл инструментов | Последовательные вызовы инструмента, отказ инструмента без выдуманного результата, лимит инструментов, некорректный и повторный ID вызова. |
| Контекст | SQLite history/task state, summary/facts, ограничение бюджета и сохранение ссылок на заявки вне summary. |
| Управление | Хеш артефакта, срок подтверждения, владелец/чат, base revision, очередь, одноразовое подтверждение и отмена до запуска. |
| Конфиги | Канонический рендер, неизменяемые targets/datasource, bounds ресурсов/retention, symlink и tampering rejection. |
| Исполнитель | Политика deploy payload, фиксированные сервисы, парсинг Compose status, отсутствие/здоровое/частичное состояние, cleanup неудачной первичной установки с сохранением томов. Проверки Docker замоканы. |
| Выпуск | Bash syntax и `deploy/deploy.test.sh`; в тестах SSH/SCP подменены заглушками. |

Запуск:

```sh
pnpm --filter @gde/observer test
pnpm --filter @gde/observer typecheck
PYTHONPYCACHEPREFIX=/tmp/gde-pycache python3 -m unittest discover -s deploy/monitoring/control -p 'test_*.py' -v
bash -n deploy/deploy.sh deploy/apply-release-remote.sh deploy/bootstrap-vps.sh deploy/bootstrap-vps-remote.sh deploy/deploy.test.sh
bash deploy/deploy.test.sh
```

## Требует приёмки на подключённой среде

- Реальная цепочка tool calls через настроенный серверный ключ DeepSeek, включая уточнение периода и реальный отказ источника.
- Продолжение одной истории в Telegram после перезапуска, подтверждение и доставка финального статуса.
- Compose validation и `promtool` на серверной версии Docker и текущем release.
- Первичная установка на изолированном тестовом VPS, состояние Grafana/Prometheus, scrape targets и сохранность томов.
- Сымитированный сбой установки и проверка фактического удаления только новых контейнеров.
- Сериализация CI и controller через общий lock и health/SHA после выпуска.

Production приёмка меняет работающие контейнеры. Её запускают отдельным этапом после подтверждения владельца и подготовки backup/rollback. В текущей сессии эта приёмка и деплой на VPS не выполнялись.
