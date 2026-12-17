# Подтверждаемое управление мониторингом

## Схема выполнения

Цикл модели работает в observer. Он не имеет Docker socket и не может запускать команды. Модель читает управляемую конфигурацию из read-only mount и создаёт заявку в SQLite с владельцем, чатом, задачей, сроком и хешем артефакта.

Telegram показывает список изменений, diff, проверки и последствия. Кнопка владельца атомарно переводит конкретную заявку в очередь. Исполнитель `gde-monitoring-control.service` опрашивает приватный endpoint observer через отдельный `OBSERVER_CONTROL_TOKEN`, повторно сверяет владельца, состояние, хеш и base revision, затем запускает только фиксированные команды. У каждого задания остаётся итоговый статус в SQLite и журнале systemd.

Заявка действует 15 минут. Повторное нажатие, чужой callback, устаревшая конфигурация и отмена после начала выполнения отклоняются. Ожидающее или поставленное в очередь изменение можно отменить кнопкой. CI и controller используют `/opt/gde/monitoring-control.lock`, поэтому их операции выполняются последовательно.

## Инструменты

| Инструмент | Действие |
| --- | --- |
| `get_monitoring_config` | Читает текущую конфигурацию и хеш ревизии. |
| `prepare_monitoring_config` | Готовит diff для scrape interval (15–300 секунд), retention (1–30 дней, 1–10 GB), лимитов ресурсов и панели из allowlist метрик. |
| `propose_monitoring_deployment` | Готовит заявку на сверку или установку Prometheus, Grafana и node-exporter закреплённых версий. |
| `get_control_change` | Читает статус заявки только в рамках текущей задачи. |

Установка использует текущие Compose/env-файлы релиза и только три перечисленных сервиса. Если они уже запущены, executor проверяет здоровье Prometheus, targets, Grafana и datasource. Если они отсутствуют, он проверяет ресурсы, загружает закреплённые образы и применяет Compose. Частичное или неизвестное состояние отклоняется без изменений и требует отдельной диагностики.

Observer/API, веб-приложение, произвольные сервисы и публикация изменений в Git не входят в действие агента. Удаление контейнеров или томов не доступно. При откате первичной установки удаляются только созданные Compose-контейнеры этих трёх сервисов; Prometheus/Grafana тома сохраняются. Изменение конфигов восстанавливает прежние файлы и повторно запускает проверки.

## Управляемые файлы

Файлы находятся в `monitoring-managed/` и монтируются в контейнеры директорией, чтобы атомарная замена файлов была видна контейнерам:

- `monitoring-managed/prometheus.yml` — фиксированные scrape targets.
- `monitoring-managed/grafana/dashboards/observer-managed.json` — dashboard с фиксированными PromQL-шаблонами и datasource.
- `monitoring-managed/compose.observer-managed.yml` — допустимые лимиты и Prometheus retention.

Модель передаёт типизированные изменения, а генератор создаёт весь артефакт. Исполнитель сравнивает его с генератором, проверяет base revision, закреплённые образы, Compose и `promtool`. Невозможны произвольные пути, symlink, внешние scrape targets/datasources, PromQL, секреты, volume mounts, privileged и смена образа. Содержимое `monitoring-managed/` переживает выпуск приложения; CI использует его как дополнительный Compose-слой.

## Конфигурация и установка

`OBSERVER_CONTROL_TOKEN` — отдельный секрет длиной не менее 32 символов. Bootstrap генерирует случайный 64-символьный токен, если он не задан, и хранит controller-копию в `/opt/gde/control-state/controller.env` с правами `0600`. Observer получает свой экземпляр через env-файл Compose. Controller слушает API на `127.0.0.1:3100`; этот порт опубликован только на loopback.

Для Monitoring API можно задать отдельные `MONITORING_READ_TOKEN`, `MONITORING_INGEST_TOKEN` и `MONITORING_SETTINGS_TOKEN`; каждый должен быть длиной не менее 32 символов. Если эти значения пусты, используется прежний `MONITORING_API_TOKEN`. Control API всегда использует отдельный `OBSERVER_CONTROL_TOKEN`.

Обновлённый `deploy/bootstrap-vps.sh` устанавливает unit и ограниченный sudoers rule для рестарта только `gde-monitoring-control.service`. Обычный CI deploy обновляет controller и файлы приложения под общим lock, валидирует Compose и ждёт API health с ожидаемым SHA. Установка bootstrap и изменение сервера остаются операциями выпуска приложения.

## Журналы и диагностика

Controller пишет JSON-события в stderr; systemd сохраняет их в journald:

```sh
sudo systemctl status gde-monitoring-control.service
sudo journalctl -u gde-monitoring-control.service --since '1 hour ago' --no-pager
cd /opt/gde && docker compose logs --since 1h observer
```

В журнал попадают ID заявки, состояние, код этапа и тип исключения. Токены и тексты конфигурации туда не записываются. Observer пишет ошибки model/tool и trace ID в контейнерный журнал и телеметрию.

Для неизвестного результата проверьте `get_control_change` либо локально защищённую базу `/opt/gde/control-state/control-jobs.sqlite3`. Статус `rolled_back` выставляется только после успешной проверки восстановления; `failed` с `rollbackVerified=false` означает, что требуется ручная проверка health и состояние контейнеров не подтверждено.

## Проверки

Локальные unit-тесты и shell smoke test запускаются командами из [README](README.md). Они не поднимают реальный Docker stack. Перед выпуском требуется отдельная приёмка на тестовой или согласованной среде: отсутствие стека → подтверждение → deploy → четыре scrape targets и Grafana datasource → ошибка применения → проверенный откат → рестарт observer и доставка результата.

Деплой в VPS не выполняется этой документацией. Production rollout запускается только после отдельного подтверждения владельца.
