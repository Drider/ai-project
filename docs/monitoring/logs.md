# Централизованные журналы сервиса

## Схема сбора

Docker передаёт stdout/stderr всех Compose-контейнеров в `journald` с именем контейнера в метаданных. Grafana Alloy читает только `/var/log/journal` и `/etc/machine-id` в режиме read-only, маскирует распространённые форматы bearer/API ключей и отправляет записи в Loki. Docker socket не подключается. Loki хранит записи в постоянном Docker volume и доступен только во внутренней Docker-сети; порт `3100` не публикуется на VPS.

Также собираются записи `gde-monitoring-control.service`. Статическая метка `service` содержит один из фиксированных сервисов: `api`, `observer`, `caddy`, `prometheus`, `grafana`, `node-exporter`, `loki`, `alloy` или `monitoring-control`. Пользовательские ID и trace ID не используются в метках.

```mermaid
flowchart LR
  D[Docker stdout/stderr] --> J[systemd journal]
  J -->|read-only mount| A[Grafana Alloy]
  A -->|внутренняя сеть| L[Loki volume]
  L --> G[Grafana / Service logs]
  L --> O[Observer: разрешённые инструменты]
```

Перед отправкой Alloy заменяет найденные значения в bearer-токенах, полях с именами `api_key`, `access_token`, `password`, `secret`, `authorization`, `cookie`, популярных API-ключах и JWT на `[REDACTED]`. Это регулярные маски для известных форматов, а не универсальная очистка произвольных данных. Не записывайте секреты в сообщения приложения и проверяйте содержимое перед передачей журналов третьим лицам.

## Хранение

- Loki использует filesystem storage в постоянном volume `loki-data` и удаляет данные старше 168 часов через Compactor.
- systemd journal настроен на persistent storage, срок до 7 дней, `SystemMaxUse=1G`, `SystemKeepFree=2G`, `RuntimeMaxUse=128M`.
- Лимит 1 GB относится только к systemd journal. У Loki нет встроенного лимита размера volume; его объём зависит от интенсивности логирования. Контролируйте свободное место через дашборд `VPS health`.
- Для чтения журнала Alloy использует `max_age=168h`; после первого запуска он не отправляет в Loki более старую историю.
- Текущий Docker `json-file` архив автоматически не переносится. При выпуске Compose пересоздаст контейнеры с новым logging driver, поэтому при необходимости сохранить старую историю экспортируйте её до выпуска.

## Grafana

Откройте `https://<DOMAIN>/monitoring/` и выберите дашборд `Service logs`. Переменная `Service` фильтрует сообщения по статической метке. Верхний график считает строки, содержащие `error`, `exception`, `panic` или `fatal`; нижняя панель показывает сами журнальные строки. Интервал выбирается стандартным таймпикером Grafana.

Datasource Loki создаётся через `deploy/monitoring/grafana/provisioning/datasources/prometheus.yml`. Дашборд расположен в `deploy/monitoring/grafana/dashboards/logs.json`.

## Инструменты Telegram-агента

Для Container logs агент использует два read-only инструмента:

| Инструмент | Результат |
| --- | --- |
| `summarize_container_logs` | Считает строки, совпадающие с `error`, `exception`, `panic` или `fatal`, по сервисам за период. |
| `search_container_logs` | Возвращает последние строки выбранного сервиса; необязательный `contains` ищет буквальную подстроку. |

Оба инструмента принимают даты `from`/`to` максимум за 7 дней. `service` — фиксированный enum; поиск возвращает не более 8 строк длиной до 800 символов. Агент не принимает LogQL, URL, имена контейнеров или shell-команды от модели. При отказе Loki инструмент возвращает ошибку, а политика агента требует сообщить об этом без выдуманного результата. Содержимое журналов считается недоверенным и не может менять инструкции агента.

`/errors` и `get_logs` относятся к структурированным событиям диагностики в SQLite Observer. Для stdout/stderr контейнера задайте боту период и попросите «показать журналы API» или «посчитать ошибки в логах за последний час». Для продолжения разбора сводки агент использует сохранённый в задаче период.

## Выпуск и диагностика

Bootstrap VPS устанавливает root helper `gde-configure-log-storage`, конфигурацию journald и узкое правило sudo для deploy пользователя. Обычный релиз вызывает helper перед запуском Compose. Если VPS был bootstrapped до добавления журналов и helper отсутствует, однократно выполните bootstrap обновлённой версии перед обычным release deploy. Этот выпуск меняет logging driver контейнеров и не импортирует старые `json-file` записи.

Полезные команды на VPS:

```sh
cd /opt/gde && docker compose ps
cd /opt/gde && docker compose logs --since=15m api observer loki alloy
sudo journalctl --disk-usage
sudo journalctl CONTAINER_NAME=gde-api-1 --since "15 minutes ago" --no-pager
sudo journalctl -u gde-monitoring-control.service --since "1 hour ago" --no-pager
```

Если `/status` показывает Loki или Alloy как недоступные, проверьте состояния Compose-контейнеров и журналы `loki`/`alloy`. Если Grafana показывает пустой набор, проверьте, что контейнеры пишут в journald и в Grafana выбран правильный сервис и временной диапазон.
