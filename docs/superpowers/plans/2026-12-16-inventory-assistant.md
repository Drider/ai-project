# AI-помощник «Ариадны» — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Добавить в веб и Android помощника с общей историей, инструментами инвентаря, RAG по сохранённым данным и подтверждением каждого изменения.

**Architecture:** Существующий Hono API выполняет ограниченный цикл вызовов модели и инструментов. SQLite хранит инвентарь, версии, диалоги, задания, действия, receipts и поисковые документы с эмбеддингами. Обычный REST и помощник используют общий слой операций; клиенты работают через общие контракты и API-клиент, с polling вместо отдельного сервиса событий.

**Tech Stack:** Текущие Node.js >=24.15, pnpm 12.29.0, TypeScript, Hono, Zod, `better-sqlite3`, AI SDK 7.1.5, `@ai-sdk/openai` 4.0.134, Nuxt/Vue, Capacitor Android, Vitest. Не обновлять зависимости и не добавлять векторную БД ради этой задачи.

**Spec:** [Согласованная спецификация](../specs/2026-12-16-inventory-assistant-design.md). Читать вместе с этим планом. Статус плана: подготовлен к реализации; ни один пункт ещё не выполнен.

## Global Constraints

- Отдельный раздел «Помощник» в вебе и Android; существующий быстрый поиск сохраняется.
- Один текущий Hono-бэкенд и SQLite; без отдельной векторной базы и нового серверного приложения.
- RAG только по собственному сохранённому инвентарю; фото, черновики распознавания и история чата в индекс не входят.
- Любое изменение через помощника выполняется только после явного подтверждения конкретного действия.
- Подтверждение — только кнопка конкретной серверной карточки; текстовое «да» не разрешает запись.
- Срок действия карточки — 30 минут. Только одно `pending`-действие в диалоге.
- Одно подтверждение разрешает одну операцию; добавление списка вещей в одну коробку — одна атомарная операция.
- Удаляющих инструментов нет. Обычные ручные операции и распознавание сохраняются.
- Подсчёт означает число записей вещей или коробок, а не физическое количество предметов.
- Общая история доступна всем с действующим общим токеном; отдельных аккаунтов нет.
- Максимум 8 вызовов инструментов на ход, общий бюджет 120 секунд; инструменты выполняются последовательно.
- Начальный top-k = 10, жёсткий максимум = 20. Сравнение векторов — в коде API, без блокировки остальных запросов длительным проходом.
- Перезапуск, повтор запроса и два устройства не должны повторно применять подтверждённое действие.
- Старые API и старые APK продолжают работать. Новый раздел требует обновления APK.
- При ошибке инструмента помощник сообщает о сбое, не выдумывает результат и не подменяет ошибку пустой выдачей.
- Никаких внешних сетевых вызовов внутри SQLite-транзакций. Секреты и скрытые рассуждения модели не попадают в историю или логи.

## Review Focus

1. Повторный ключ сообщения с другим текстом: отказ `idempotency_conflict`, не тихое использование старого запроса — Task 6, 9.
2. Одна выдача модели содержит несколько записывающих вызовов: только первая карточка, остальные не исполняются и получают явный результат отказа — Task 8.
3. Нестандартные символы в артикулах и FTS-операторы: `MG90S`, `18T`, `M3×10`, кавычки и `OR` не ломают поиск и не становятся SQL/FTS-кодом — Task 5.
4. Старая мобильная загрузка истории приходит после перехода в другой диалог: не заменяет экран и не подтверждает чужую карточку — Task 10, 11.
5. Ошибка генерации после commit и удаление объекта позднее: receipt сохраняет исторический результат, актуальная карточка не обещает, что объект всё ещё существует — Task 7, 8, 11.

---

## Порядок и карта файлов

Это один продуктовый проект: индекс, история и подтверждения нужны одному помощнику. Этапы ниже можно проверять отдельно, но частичный набор не считается готовой функцией.

| Этап | Задачи | Проверяемый результат |
| --- | --- | --- |
| Совместимость и контракты | 1–2 | Проверенный протокол провайдера, согласованные типы |
| Данные и RAG | 3–5 | Версии, общий слой операций, актуальный гибридный поиск |
| Диалог и операции | 6–9 | История, подтверждения, цикл модели и защищённое API |
| Веб и Android | 10–11 | Один сценарий с переходом между устройствами |
| Приёмка и выпуск | 12 | Измерения, проверка APK, документированный выпуск и откат |

Порядок зависимостей: `1 → 2 → 3 → 4 → 5`; после 3 можно делать 6; `3 + 6 → 7`; `1 + 2 + 5 + 6 + 7 → 8 → 9 → 10 → 11 → 12`. При последовательном исполнении следовать нумерации. Не начинать UI до стабилизации API.

| Файлы | Ответственность |
| --- | --- |
| `packages/contracts/src/assistant.ts`, `assistant.test.ts`, `index.ts` | Схемы и типы протокола, инструментов, карточек, ошибок |
| `apps/api/src/llm/assistant-model.ts`, `embeddings.ts`, их `.test.ts`; `scripts/probe-assistant.ts` | Адаптеры провайдера и реальная проверка совместимости |
| `apps/api/src/migrations/002-assistant.ts`, `db.ts`, `db.test.ts` | Аддитивная миграция версии 1 → 2 |
| `apps/api/src/inventory/service.ts`, `queries.ts`, `*.test.ts`; `store.ts` | Общие операции, версии, фильтры, подсчёт |
| `apps/api/src/rag/documents.ts`, `index-store.ts`, `indexer.ts`, `search.ts`, `*.test.ts` | Документы, очередь, эмбеддинги, гибридный поиск |
| `apps/api/src/assistant/repository.ts`, `actions.ts`, `tools.ts`, `context.ts`, `runner.ts`, `worker.ts`, `*.test.ts` | Хранение диалогов, подготовка и подтверждение, реестр, цикл, исполнение |
| `apps/api/src/routes/assistant.ts`, `assistant-routes.test.ts`; `app.ts`, `server.ts`, `testing.ts` | Защищённое API, запуск/остановка исполнителей, тестовые зависимости |
| `packages/api-client/src/assistant-session.ts`, `assistant.test.ts`, `assistant-session.test.ts`, `index.ts` | HTTP-методы и общая логика состояния/опроса |
| `apps/{web,mobile}/app/pages/assistant/index.vue`, `assistant/[id].vue`, `composables/useAssistant.ts`, `components/Assistant{Conversation,Message,ActionCard}.vue`, соответствующие `.test.ts`; `app.vue` | Два интерфейса с одинаковым поведением |
| `apps/api/scripts/{reindex-inventory,eval-rag,bench-rag,backup-database}.ts`, `src/testing/assistant-fixtures.ts`, `src/rag/fixtures/{inventory,queries}.json` | Переиндексация, воспроизводимые измерения, фикстуры и резервная копия |
| `docs/assistant/{provider-probe,rag-evaluation,acceptance,runbook}.md` | Реальные результаты и инструкции |
| `.env.example`, `apps/api/src/env.ts`, `env.test.ts`, `deploy/{compose.yml,deploy.sh,deploy.test.sh,bootstrap-vps.sh}`, `.github/workflows/deploy.yml`, `README.md`, `docs/service-overview.md`, `apps/mobile/android/app/build.gradle` | Конфигурация и выпуск |

Новые директории создавать по мере задачи. Формат `.test.ts` и существующие Vitest-конфигурации сохранять. `bootstrap-vps-remote.sh` менять только если в ходе чтения выяснится, что он отдельно фильтрует новые параметры; текущий allowlist находится в `bootstrap-vps.sh`.

## Контракты, которые связывают задачи

Все нижеперечисленные типы определяет Task 2 и экспортирует из `@gde/contracts`; SQL-модели с версиями остаются внутренними и не меняют старые ответы.

- ID диалога, хода, действия и клиентского запроса — UUID. ID вещей/коробок — существующие положительные целые.
- `ToolName`: ровно `search_inventory | list_places | get_place | get_item | count_inventory | create_place | update_place | add_items | update_item | move_item`.
- `ToolInputMap`: `search_inventory { query, entity?: 'item'|'place', placeId?, locationContains?, limit? }`; `list_places { nameContains?, locationContains?, cursor?, limit? }`; `get_place { placeId, cursor?, limit? }`; `get_item { itemId }`; `count_inventory { entity: 'items'|'places', placeId?, locationContains?, textContains? }`; пять инструментов записи — формы из таблицы спецификации. Для `places` фильтр `placeId` запрещён. `update_item` не принимает `placeId`: перенос доступен только через `move_item`.
- `ActionSpec`: дискриминированный union `{ type, input }` пяти записывающих инструментов. `ActionView`: `id, conversationId, type, status, createdAt, expiresAt, preview, receipt?, error?`. Версии/снимки зависимостей хранятся на сервере; клиент не присылает их для подтверждения.
- `ActionStatus`: `pending | committed | rejected | expired | conflict | failed`. `ActionReceipt`: `actionId, operation, committedAt, affectedEntities, before, after`. Исторические `before/after` неизменяемы.
- `SourceRef`: `{ toolCallId, entity: 'item'|'place', entityId, placeId, match: 'direct'|'possible' }`. `SearchHit`: `reference: Omit<SourceRef, 'toolCallId'>`, актуальные поля сущности, выдержка, `photoIds`; similarity не отправляется как «уверенность». Сам search не знает toolCallId; реестр добавляет его к доказательствам при формировании tool-result.
- `SearchResult`: `{ hits, coverage: 'full'|'partial'|'lexical_only', warnings: string[], truncated: boolean }`. `CountResult`: `{ count, unit: 'records', filters }`.
- `ToolOutcome`: `{ status: 'ok', data } | { status: 'pending_confirmation', action: ActionView } | { status: 'error', error: { code, message, retryable } }`; каждый сохранённый результат имеет `toolCallId`. Для каждого инструмента отдельная схема `data`, не произвольный JSON от модели.
- `AssistantReply`: `{ kind: 'answer'|'clarification', text, sources: SourceRef[] }`. Новые числовые/операционные карточки создаёт сервер из результатов, не из текста модели.
- `ConversationSummary`: `id, title, createdAt, updatedAt, activeTurnId, pendingActionId`. `ConversationPage`: `conversation, events, nextCursor, activeTurn, pendingAction`; `TurnView`: `id, conversationId, status, activity, error?`; статусы `queued | running | completed | awaiting_confirmation | failed | interrupted`.
- `AssistantEvent`: `{ id, sequence, conversationId, turnId?, createdAt, part }`; `part` — `user_message`, `assistant_reply`, `tool_call`, `tool_result`, `action`, `notice`. Событие `action` ссылается на текущую `ActionView` при чтении; receipt остаётся историческим. Не отдавать UI необработанные аргументы и технические tool-части без необходимости.
- `SendMessageInput`: `{ clientRequestId, text }`; текст после trim длиной 1–2000. `DecideActionInput`: `{ decision: 'confirm'|'reject' }`, строго без новых аргументов операции. Строковые лимиты инвентаря переиспользуются из текущих схем. Для инструментов и новых endpoint входы strict.
- Страницы диалогов/событий/содержимого: по умолчанию 50, максимум 100; cursor непрозрачный, проверяемый и связанный с ресурсом/порядком. Диалоги — updatedAt DESC, id как tie-breaker. История по умолчанию возвращает последние 50 событий в sequence ASC; cursor загружает предыдущие. Для обновлений `afterSequence` возвращает следующие события и continuation cursor, пока клиент не догонит конец; смешивать его с cursor предыдущей страницы нельзя. Для `search_inventory` default 10, max 20. Старый `getPlace()` остаётся без пагинации.
- Коды новых ошибок API дополняют `apiError`: `assistant_disabled`, `conversation_busy`, `pending_confirmation`, `idempotency_conflict`, `action_conflict`, `action_expired`, `assistant_failed`, `turn_interrupted`. Ошибки инструментов дополнительно различают `invalid_arguments`, `tool_not_allowed`, `tool_failed`, `limit_reached`, `search_degraded`, `call_skipped`. Внутренние ошибки и текст провайдера санитизируются.

## Task 1: Подтвердить протокол провайдера и изолировать SDK

**Files:** Create `apps/api/src/llm/assistant-model.ts`, `embeddings.ts`, `assistant-model.test.ts`, `embeddings.test.ts`, `apps/api/scripts/probe-assistant.ts`, `docs/assistant/provider-probe.md`. Modify `apps/api/src/env.ts`, `env.test.ts`, `.env.example`.

**Interfaces:** Produces внутренние `ModelStep = { calls: { id: string; name: string; input: unknown }[]; reply: unknown | null }`, `ModelExchange` (пользователь, ответ либо целая группа tool-call/result, без reasoning), `ModelToolDefinition { name, description, inputSchema }`, `AssistantModel.next(history: ModelExchange[], tools: ModelToolDefinition[], signal: AbortSignal): Promise<ModelStep>`, `EmbeddingClient.embed(texts: string[], signal: AbortSignal, modelId?: string): Promise<number[][]>`. Последний параметр позволяет искать по active generation, пока другая модель строит новый индекс; без него используется текущая configured модель. Эти внутренние типы экспортируются из соответствующего адаптера, SDK-типы не попадают в contracts или SQLite.

- [ ] Написать тесты: две последовательные генерации получают реальные tool results; отсутствие `execute` не меняет инвентарь; malformed tool call отклоняется без «починки» ID; embeddings сохраняют порядок, отклоняют NaN, бесконечность, нулевой вектор, неверное число/размерность векторов и пустой ответ. Таймаут преобразуется в существующий безопасный `LlmError`. Ключевое утверждение с внедрённым невалидным провайдером: `await expect(embeddings.embed(['текст'], signal)).rejects.toBeInstanceOf(LlmError)`; содержимое финального reply проверяется в Task 8.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/llm/assistant-model.test.ts src/llm/embeddings.test.ts src/env.test.ts`; ожидать FAIL до добавления адаптеров.
- [ ] Реализовать адаптер одного шага через установленный AI SDK, без автоматического исполнения инструментов. Проверить локальные `.d.ts` и примеры текущей документации: Context7 не индексирует именно 7.1.5. Разбор финального ответа — через `AssistantReply` из Task 2, до неё адаптер возвращает `unknown`. Сервер управляет циклом, обработкой ошибок и записью. Если модель вернула calls, свободный reply этого шага не публикуется как итог.
- [ ] Ввести env: `ASSISTANT_ENABLED` default `false`; `LLM_ASSISTANT_MODEL` fallback `LLM_TEXT_MODEL`; `LLM_EMBEDDING_MODEL` обязателен при включённом помощнике; `LLM_EMBEDDING_BASE_URL/LLM_EMBEDDING_API_KEY` fallback существующие URL/ключ. Валидировать URL и флаг; не печатать значения секретов. Отключённый помощник не делает внешних запросов.
- [ ] Реализовать probe только на синтетическом инвентаре в памяти: `search_inventory → get_place`, отказ второго инструмента, запрос на запись возвращает только proposal, embeddings двух русских описаний и запроса. Запуск после выбора доступного ID embedding-модели: `node --env-file=.env apps/api/scripts/probe-assistant.ts`. Реальные пользовательские данные не отправлять; результат в отчёте — модель, версии, latency, success/fail без ключей. ID взять из реально доступного каталога/настроек, не выдумывать заранее.
- [ ] Повторить тесты и `pnpm --filter @gde/api typecheck`; ожидать PASS. Без успешного реального probe не считать совместимость доказанной и не переходить к интеграции реальной модели; детерминированные задачи с заглушками допустимы.
- [ ] Зафиксировать только файлы Task 1 отдельным коммитом `Проверяет провайдера для помощника и RAG`.

## Task 2: Зафиксировать общие схемы и ошибки

**Files:** Create `packages/contracts/src/assistant.ts`, `assistant.test.ts`. Modify `packages/contracts/src/index.ts`, `index.test.ts`.

**Interfaces:** Produces все типы раздела «Контракты», `toolInputSchemas`, `toolOutputSchemas`, `assistantReply`, `actionSpec`, `sendMessageInput`, `decideActionInput`, схемы страниц/результатов API. `ToolInputMap` выводится из схем. `SourceRef` не допускает произвольный URL.

- [ ] Добавить тесты границ 2000/2001 символ, 100/101 добавляемых записей, page 100/101, search 20/21, пустого patch; отклонение `approved`, `sql`, `delete_item`, `placeId` в `update_item` и лишнего patch в `decideActionInput`. Ключевое утверждение: `expect(decideActionInput.safeParse({ decision: 'confirm', input: { name: 'Подмена' } }).success).toBe(false)`.
- [ ] Запустить `pnpm --filter @gde/contracts test`; ожидать FAIL по отсутствующим схемам.
- [ ] Реализовать контракты, переиспользуя существующие лимиты/поля инвентаря. Отсутствующие nullable поля нормализовать на границе адаптера в `null`, не требовать от пользователя «описание отсутствует». Экспортировать через текущий entrypoint, сохранив прежние схемы и ответы.
- [ ] Запустить `pnpm --filter @gde/contracts test` и `pnpm --filter @gde/contracts typecheck`; ожидать PASS.
- [ ] Зафиксировать только файлы Task 2 коммитом `Описывает контракты диалогов и инструментов`.

## Task 3: Добавить схему и общий транзакционный слой инвентаря

**Files:** Create `apps/api/src/migrations/002-assistant.ts`, `inventory/service.ts`, `inventory/queries.ts`, `inventory/service.test.ts`, `inventory/queries.test.ts`, `src/testing/assistant-fixtures.ts`. Modify `db.ts`, `db.test.ts`, `store.ts`, `app.test.ts`, при необходимости `routes/places.ts`, `routes/items.ts`, `routes/photos.ts`.

**Interfaces:** `createInventoryService(db, options?: { onChanged?: (changes: InventoryChange[]) => void }): InventoryService`; `InventoryService.apply(spec: ActionSpec): OperationResult` (синхронно, без собственной внешней транзакции); `snapshot(spec: ActionSpec): DependencySnapshot`; `getItemVersioned(id)`, `getPlaceVersioned(id)` возвращают сущность с revision или null. Для прежнего ручного интерфейса сервис дополнительно предоставляет `deletePlace(id): string[]|null`, `deleteItem(id): boolean`, `addPhoto(placeId,fileName): number|null`, `deletePhoto(id): string|null`; они недоступны реестру модели и сохраняют семантику Store. Изменение фото тоже увеличивает revision коробки. `OperationResult { affectedEntities, before, after }`, `DependencySnapshot` — список `{ entity, id, revision }`. `createInventoryQueries(db)` возвращает `listPlaces(input)`, `getPlacePage(input)`, `getItem(itemId)`, `count(input)` по контрактам Task 2. Старый `createStore(db)` сохраняет интерфейс и делегирует записи этому сервису. Fixture `createAssistantFixture()` даёт in-memory db, store, service и queries; закрывается самим тестом.

- [ ] Написать тест миграции реальной базы v1 с коробкой, вещью и фото: v2 сохраняет ID/поля, открывается повторно без повторной миграции; будущая версия по-прежнему отклоняется. Обновить прежнее ожидание версии 1 в `db.test.ts` на 2.
- [ ] Написать тесты общего слоя: update вещи увеличивает её revision и revision коробки; перенос увеличивает версии вещи и обеих коробок; add/delete item меняют состав/revision; ручные REST-запросы проходят тот же путь. SQL COUNT возвращает 25 записей при поисковом top-k 10; комбинации фильтров и отсутствие/удаление целевой коробки обрабатываются явно. На фикстуре из 25 записей: `expect(queries.count({ entity: 'items', placeId }).count).toBe(25)`.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/db.test.ts src/inventory/service.test.ts src/inventory/queries.test.ts src/app.test.ts`; ожидать FAIL.
- [ ] Добавить миграцию v2 в одной транзакции: `revision INTEGER NOT NULL DEFAULT 1` у places/items; таблицы из следующего списка. FK и WAL сохраняются; внешние API не получают обязательных новых полей.

Таблицы v2 (JSON-колонки валидируются при чтении):

| Таблица | Обязательные поля/ограничения |
| --- | --- |
| `assistant_conversations` | UUID id, title, created_at, updated_at |
| `assistant_turns` | id, conversation_id FK, client_request_id, request_hash, input_json, status, activity, error_json, timestamps; UNIQUE(conversation_id, client_request_id); partial UNIQUE(conversation_id) для queued/running |
| `assistant_events` | id, conversation_id FK, turn_id nullable FK, sequence, type, tool_call_id nullable, payload_json, created_at; UNIQUE(conversation_id, sequence); UNIQUE(turn_id, type, tool_call_id) для пар call/result |
| `assistant_actions` | id, conversation_id FK, turn_id FK, tool_call_id, spec_json, dependencies_json, preview_json, status, expires_at, receipt_json, error_json, timestamps; partial UNIQUE(conversation_id) WHERE status='pending'; UNIQUE(turn_id, tool_call_id) |
| `rag_documents` | entity_type + entity_id UNIQUE, place_id, document_text, normalized_text, source_revision, place_revision, text_hash, document_format_version; FK/cascade либо явная очистка в общем сервисе |
| `rag_embeddings` | document_id FK, generation, model_id, dimensions, text_hash, vector BLOB; UNIQUE(document_id, generation) |
| `rag_jobs` | document_id FK, generation, expected_hash, status, attempts, available_at, last_error_code; UNIQUE(document_id, generation, expected_hash) |
| `rag_generations` | id, model_id, dimensions nullable до первого валидного ответа, format_version, state building/active/failed, timestamps; только одна active |

- [ ] Реализовать изменения, снимки, queries и параметризованные фильтры. `textContains/locationContains/nameContains` — нормализованное буквальное вхождение с экранированием wildcard, не произвольный SQL. У `get_place` страницы вещей; `get_item` возвращает текущую коробку. Все записи проходят `db.transaction` на границе use case; `apply()` допускает вызов внутри транзакции подтверждения Task 7. Ручное удаление фото сохраняет существующую очистку файлов вне SQL-транзакции.
- [ ] Для будущего индекса использовать в `InventoryService` явно передаваемый синхронный hook `onChanged(changes: InventoryChange[]): void` с default no-op до Task 4; вызов внутри той же транзакции. `InventoryChange` содержит тип/id, удаление и IDs затронутых коробок. Task 4 подключает hook во всех фабриках Store/Service, не оставляя production-путь без индексации.
- [ ] Повторить тесты задачи и `pnpm --filter @gde/api typecheck`; ожидать PASS с неизменными legacy-ответами.
- [ ] Коммит `Добавляет версии и общий слой операций инвентаря`, только файлы задачи.

## Task 4: Индексировать инвентарь и надёжно обновлять эмбеддинги

**Files:** Create `apps/api/src/rag/documents.ts`, `index-store.ts`, `indexer.ts`, `documents.test.ts`, `indexer.test.ts`, `apps/api/scripts/reindex-inventory.ts`. Modify `inventory/service.ts`, `store.ts`, `testing.ts`, `testing/assistant-fixtures.ts`.

**Interfaces:** `buildItemDocument(item, place): InventoryDocument`, `buildPlaceDocument(place): InventoryDocument`; `createRagIndexStore(db)` с `syncChanges(changes): void`, `startGeneration(modelId): string`, `claimJob(now): IndexJob|null`, `completeJob(job, vector): boolean`, `failJob(job, code, now): void`, `getStatus(): RagStatus`; `createIndexer({index, embeddings, clock}).tick(signal): Promise<boolean>` и `.recover(): void`. `InventoryDocument` — поля rag_documents из Task 3, без эмбеддинга; `RagStatus` содержит generation, model, total/ready/failed counts и mode. Эти внутренние типы экспортирует `index-store.ts`.

- [ ] Тесты: синхронное обновление текста/очереди при create/update/move/delete из REST; rename/location коробки меняет все документы её вещей; черновики распознавания ничего не индексируют; job hash A завершился после hash B — результат A отброшен; удалённая вещь не воскресает; сбой записи/откат транзакции не оставляет документа/job. После изменения документа B: `expect(index.completeJob(jobA, validVector)).toBe(false)`.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/rag/documents.test.ts src/rag/indexer.test.ts src/inventory/service.test.ts`; ожидать FAIL.
- [ ] Реализовать короткие документы по спецификации. Подключить `syncChanges` к общему hook в каждой фабрике Store/Service. Проверить начальный backfill уже существующего инвентаря: ни один старый объект не пропущен.
- [ ] Реализовать durable queue: один исполняемый batch до 16 документов; не более 5 автоматических попыток, задержки 1/5/30/120 секунд после неудач, затем `failed`. Таймаут embeddings 20 секунд, размерность одинакова в generation. Вектор — Float32 BLOB, не JSON-строка. Claim/recovery сохраняются в SQLite; сетевой запрос выполняется после выхода из транзакции. При новом hash прежние незавершённые jobs помечаются superseded; готовность/failed counts учитывают только актуальные документы и hash.
- [ ] Реализовать поколения индекса: при смене модели создать building generation, не смешивать её векторы с active. Для запроса к active использовать её модель, пока она доступна; если недоступна — буквальный режим. При готовности всех актуальных документов и отсутствии failed jobs атомарно переключить generation; изменённые документы во время rebuild также получают jobs новой generation. CLI `node --env-file=.env apps/api/scripts/reindex-inventory.ts` создаёт/продолжает generation и выводит только прогресс/коды ошибок. Повтор CLI не дублирует jobs.
- [ ] Повторить тесты и `pnpm --filter @gde/api typecheck`; ожидать PASS. Дополнить тестом restart: взятые jobs возвращаются в очередь, committed embeddings не пересчитываются без причины.
- [ ] Коммит `Индексирует инвентарь с восстановлением очереди`, только файлы задачи.

## Task 5: Реализовать гибридный RAG и точное чтение

**Files:** Create `apps/api/src/rag/search.ts`, `search.test.ts`, `rag/fixtures/inventory.json`, `rag/fixtures/queries.json`, `apps/api/scripts/eval-rag.ts`, `bench-rag.ts`, `docs/assistant/rag-evaluation.md`. Modify `rag/index-store.ts` при необходимости FTS-таблицы/индексов.

**Interfaces:** `createInventorySearch({db, index, embeddings, queries}): { search(input: ToolInputMap['search_inventory'], signal: AbortSignal): Promise<SearchResult> }`. `rag/search.ts` экспортирует проверяемые чистые `normalizeSearchText(text): string`, `rankCandidates(lexical, semantic, limit): Candidate[]`. Тип `Candidate` — внутренние document ID, rank и match, не готовое доказательство для модели.

- [ ] Написать тесты: название/артикул раньше приблизительного кандидата; русская перефразировка находится через векторную ветку; одинаковые фильтры в обеих ветках; top-k default 10/max20; duplicates удалены; удаление/перенос между retrieval и hydrate возвращает текущие данные либо отбрасывает источник. Embedding timeout → `lexical_only` с предупреждением; неготовый индекс → `partial`, не ложное «ничего нет». При embedding timeout: `expect((await search.search({ query: 'шестерня' }, signal)).coverage).toBe('lexical_only')`.
- [ ] Добавить тесты `MG90S`, `18T`, `M3×10`, `" OR *`, `%`, `_`, `ё/е`, пустого нормализованного запроса и 25 подходящих записей: поиск усечён, SQL count равен 25. В параметрах нет исполняемых SQL/FTS-выражений.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/rag/search.test.ts src/inventory/queries.test.ts`; ожидать FAIL.
- [ ] Реализовать FTS5 после проверки наличия в реальной SQLite-сборке; подготовленный SQL contains — обязательный fallback и ветка для специальных артикулов. `index-store` создаёт необязательную FTS-таблицу и её backfill идемпотентно после capability check, без изменения обязательной схемы v2; отсутствие расширения не ломает миграцию. FTS выражение строить из литеральных токенов. Нормализация не удаляет цифры, дефисы и значимые символы артикулов.
- [ ] Реализовать cosine по совместимым актуальным векторам, обход порциями по 256 документов с отдачей управления event loop. Объединение — Reciprocal Rank Fusion `1/(60+rank)` для каждой ветки; полные нормализованные совпадения названия/артикула сортировать перед остальными. Оба списка кандидатов ограничивать перед hydrate; документ/пара версий повторно проверяются. Идентификаторы источников формирует сервер.
- [ ] Создать минимум 24 размеченных запроса: 18 положительных и 6 отрицательных, включая описательные названия, синонимы, артикулы, коробку по расположению. Поле `expectedEntityIds` и `expectedBehavior: find|abstain`; не делать запросы копиями одной строки. Порог семантического отбора подобрать sweep по этому набору и зафиксировать конфигурацию/модель в отчёте. Любая замена модели повторяет оценку; тестовая заглушка проверяет алгоритм отдельно от реальной семантики.
- [ ] Выполнить `node --env-file=.env apps/api/scripts/eval-rag.ts`; критерий: источник в top-10 минимум для 90% положительных запросов, отрицательные не приводят к уверенным утверждениям. Последнее проверяется с runner в Task 12; здесь фиксируются выдача и кандидаты.
- [ ] Выполнить `node --env-file=.env apps/api/scripts/bench-rag.ts` на 1000/10000 синтетических документов: p50/p95 поиска, RSS, event-loop lag, p95 параллельного legacy API. Рабочий бюджет реализации: p95 локального поиска без сети ≤500 мс и рост p95 параллельного чтения ≤100 мс на целевом VPS. Если не выдержан, вычисление вынести в worker thread с отдельным bundle entrypoint в `apps/api/tsdown.config.ts` и тестом packaged image; повторить только затронутые измерения. Числа являются критериями, не заявлениями о текущей скорости.
- [ ] Повторить unit-тесты и typecheck; ожидается PASS. Коммит `Добавляет гибридный поиск по инвентарю`.

## Task 6: Сохранять диалоги, ходы и события

**Files:** Create `apps/api/src/assistant/repository.ts`, `repository.test.ts`. Modify `testing/assistant-fixtures.ts`.

**Interfaces:** `createAssistantRepository(db, clock): AssistantRepository`; методы `createConversation(): ConversationSummary`, `listConversations(page): Page<ConversationSummary>`, `getConversation(id,page): ConversationPage|null`, `getContext(conversationId,turnId,maxTurns:number): ContextHistory`, `enqueueMessage(id,input): EnqueueResult`, `getTurn(id): TurnView|null`, `claimTurn(): TurnView|null`, `appendEvents(turnId,parts): void`, `finishTurn(id,status,error?): void`, `recoverInterruptedTurns(): number`. Внутренние `EnqueueResult = { kind:'accepted'|'replayed'; turn:TurnView } | { kind:'blocked'; code; action?:ActionView }`; `Page<T>={items:T[];nextCursor:string|null}`; `ContextHistory={ completedTurns: AssistantEvent[][]; currentUserText:string; currentAction:ActionView|null }`. Контекст загружается целыми ходами, независимо от UI-пагинации, и не включает reasoning/незавершённые пары прерванного хода. В репозитории нет модели и логики изменения инвентаря.

- [ ] Тесты: два инстанса repository на одном файле видят одинаковую историю; последовательности монотонны; страницы и `afterSequence` не теряют события; повтор UUID/текста возвращает тот же turn даже после появления pending; UUID с другим текстом → `idempotency_conflict`; другое сообщение при queued/running → `conversation_busy`; pending action блокирует ввод, истёкшая сначала переводится в expired и больше не блокирует. С тем же input: `expect(repository.enqueueMessage(id, input)).toMatchObject({ kind: 'replayed', turn: { id: firstTurnId } })`.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/assistant/repository.test.ts`; ожидать FAIL.
- [ ] Реализовать атомарные enqueue/claim, request hash, события и cursor, привязанный к типу ресурса и conversationId. `appendEvents` идемпотентен для уже сохранённой идентичной пары type/toolCallId; иное содержимое с тем же ключом отклоняется. Начальное название «Новый диалог», затем первые 60 символов первого сообщения; отдельный вызов модели для заголовка не нужен. Время — UTC из внедряемых часов; сравнение TTL на сервере.
- [ ] Recovery при старте: `running → interrupted` с notice, queued остаются в очереди; активность старого процесса не продолжается автоматически. Уже созданная pending action сохраняется, и её turn переводится в awaiting_confirmation; уже committed receipt сохраняется. Частично сохранённые tool exchanges не попадают в новый контекст без полного результата.
- [ ] Повторить тесты и typecheck; PASS. Коммит `Хранит общую историю диалогов и ходов`.

## Task 7: Подготавливать и подтверждать действия атомарно

**Files:** Create `apps/api/src/assistant/actions.ts`, `actions.test.ts`. Modify `assistant/repository.ts`, `testing/assistant-fixtures.ts`.

**Interfaces:** `createActionService({db, inventory, repository, clock}): ActionService`; `prepare(conversationId,turnId,toolCallId,spec:ActionSpec): ActionView`; `decide(conversationId,actionId,decision:'confirm'|'reject'): ActionView`; `get(conversationId,actionId): ActionView|null`. `prepare` только читает инвентарь и пишет proposal; `decide` — единственная точка записи инвентаря от помощника. Preview — типизированный server DTO: операция, ID/названия/расположение и списки полей/добавлений.

- [ ] Тесты на каждую из пяти операций: до confirm инвентарь побайтно эквивалентен исходному; confirm меняет нужные поля; reject/текстовое «да» ничего не меняют. Для `add_items` все 1–100 записей одной транзакцией; ошибка на одной не оставляет часть списка.
- [ ] Тесты с двумя SQLite-соединениями на временный файл: confirm+confirm возвращают один receipt и одно применение; confirm+reject имеют одно конечное состояние. Повтор после потери HTTP-ответа не добавляет дубли. Повтор prepare с тем же toolCallId возвращает прежнюю карточку, иные аргументы → conflict. Ключевое утверждение: `expect(second.receipt).toEqual(first.receipt)` плюс `expect(queries.count({ entity: 'items', placeId }).count).toBe(initialCount + 1)` для подтверждённого добавления одной вещи.
- [ ] Тесты TTL `29:59`/`30:00`, ручного изменения/переноса/удаления через legacy Store, изменения целевой коробки и отката при ошибке: expired/conflict/failed без частичной записи. После успешного commit объект можно удалить обычным UI: receipt остаётся историческим.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/assistant/actions.test.ts`; ожидать FAIL.
- [ ] Реализовать immutable spec/dependencies, серверный preview и 30-минутный TTL. `prepare` в одной транзакции сохраняет action, action event и `pending_confirmation` tool-result для уже сохранённого tool-call; падение между подготовкой и концом хода не создаёт разорванную пару. При confirm использовать write-транзакцию: pending+TTL → проверка снимков → `inventory.apply()` → receipt/event+`committed`. Общий hook Task 4 обновляет индекс и очередь внутри этой транзакции. При исключении — rollback, затем отдельная безопасная запись failed/error только через compare-and-set из pending; она не может перезаписать конкурентный committed. `decide` для терминального состояния возвращает его без повторной операции. При любом окончательном решении, включая expiry, исходный awaiting_confirmation turn завершается как completed и получает notice/receipt; следующий контекст видит и исходный запрос, и решение.
- [ ] Для конфликтов compare все зависимости: item+source/target place для move; place+состав для add; item+его place для edit; place для edit place; create place не требует несуществующего dependency. Ошибка отсутствия или неоднозначности обязательного аргумента не создаёт карточку.
- [ ] Повторить тесты и typecheck; PASS. Коммит `Защищает изменения подтверждением и версиями`.

## Task 8: Реестр инструментов и серверный цикл помощника

**Files:** Create `apps/api/src/assistant/tools.ts`, `context.ts`, `runner.ts`, `tools.test.ts`, `context.test.ts`, `runner.test.ts`. Modify `llm/assistant-model.ts`, `testing/assistant-fixtures.ts`.

**Interfaces:** `createToolRegistry({queries,search,actions,repository})` с `.definitions(): ModelToolDefinition[]` и `.execute(name:string,input:unknown,ctx:{conversationId,turnId,toolCallId,signal}): Promise<ToolOutcome>`. `buildModelContext(history:ContextHistory): ModelExchange[]`; `createAssistantRunner({repository,tools,model,clock}).run(turnId:string,signal:AbortSignal): Promise<void>`. Часы поддерживают wall-clock для TTL и монотонное время для бюджета хода. `ContextHistory` импортируется из repository Task 6, не из страницы UI.

- [ ] Детерминированная модель выбирает `search_inventory`, получает source placeId, затем сама выбирает `get_place` с этим ID. Assert порядок ровно из двух вызовов, аргумент второго из первого результата, оба результата в history; handler не содержит ветвления по тексту «шестерня». На журнале вызовов заглушки: `expect(calls.map(call => call.name)).toEqual(['search_inventory', 'get_place'])` и `expect(calls[1].input).toEqual({ placeId: foundPlaceId })`.
- [ ] Тест «Добавь отвёртку» без коробки → clarification, actions=0, inventory unchanged; две «Мастерских» → вопрос с различающими расположением/ID. Отдельно проверить историю «это/туда», не попавшую в окно: уточнение, а не догадка.
- [ ] Тесты запрета `delete_item`, лишних аргументов, выдуманного ID и prompt injection в details. Типизированная ошибка передаётся модели; отказ `get_place` не превращается в «нашлось». Сбой embeddings → предупреждение об ограничении; не считать lexical-only полным отсутствием данных.
- [ ] Тесты batch calls: первая запись создаёт pending action, остальные calls получают `call_skipped`; других карточек/изменений нет. Каждому заявленному toolCallId соответствует сохранённый result, в том числе skipped; max 8 считается по отдельным вызовам, а не генерациям. После 8-го либо 120 секунд — notice и остановка; новые операции не исполняются.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/assistant/tools.test.ts src/assistant/context.test.ts src/assistant/runner.test.ts`; ожидать FAIL.
- [ ] Реализовать tools и prompt: русские ответы; текущие данные только из инструментов; различать record count/physical quantity; неоднозначность требует уточнения; записи — только proposal; нет SQL, HTTP и confirm-tool. IDs проверяются сервером. Вызов модели без calls должен соответствовать `assistantReply`; неверный output → безопасная ошибка, не вывод сырого JSON.
- [ ] Реализовать context: последние 12 целых ходов в бюджете 48 000 символов плюс правила и текущее состояние карточки; обрезать целые старые ходы, не отдельные tool parts. Последний запрос сохраняется; если один exchange не помещается, использовать серверный компактный результат с признаком неполноты и ссылками, а не молча отрезать идентификаторы. Ref/числа для карточек сверять с успешными результатами данного контекста; выдуманные ссылки отклонять. Пары tool-call/result восстанавливать через SDK-адаптер Task 1, не хранить SDK JSON как основной протокол.
- [ ] Реализовать run: сначала сохранять tool-call, затем выполнять инструмент и сохранять tool-result; запись результата, уже атомарно созданного `prepare`, идемпотентна. Последовательные вызовы, AbortSignal и оставшийся budget на каждый внешний запрос, `maxRetries:0` для генерации, максимум 8 вызовов/120 секунд. При pending turn заканчивается; UI карточку выдаёт сервер независимо от последующего текста модели. После tool error результат передаётся модели, но итоговый экран сбоя строится из серверного notice и подтверждённых карточек успешных чтений; неподтверждённый свободный текст об успехе не публикуется. Если публикация ошибки/лимита не успевает дождаться модели, серверный notice обязателен. Не перезапускать запись при проблеме пояснения.
- [ ] При чтении следующего пользовательского сообщения после confirm/reject передавать модели актуальный action/receipt как серверные факты. Автоматический дополнительный LLM-ход после кнопки не обязателен: карточка уже показывает результат. Старый tool-result `pending_confirmation` остаётся исторически корректным, последующий receipt оформляется отдельным событием.
- [ ] Повторить тесты и typecheck; PASS. Коммит `Добавляет цикл помощника с разрешёнными инструментами`.

## Task 9: Защищённое API и фоновые исполнители

**Files:** Create `apps/api/src/routes/assistant.ts`, `assistant/worker.ts`, `assistant/worker.test.ts`, `assistant-routes.test.ts`. Modify `app.ts`, `server.ts`, `testing.ts`, `env.ts`, `env.test.ts`.

**Interfaces:** `createAssistantRoutes({repository,actions,enabled})` возвращает Hono routes; `createAssistantWorker({repository,runner,indexer}).start(): void`, `.stop(): Promise<void>`, `.tick(signal): Promise<boolean>`. `AppDeps` получает assistant dependencies; `createTestApp` позволяет внедрить disabled/fake model/worker/clock. Приложение само не запускает таймеры при импорте; server запускает их явно.

| Метод и путь | Успех | Ошибки/правила |
| --- | --- | --- |
| `POST /api/assistant/conversations` | 201 `ConversationSummary` | Только общий токен |
| `GET /api/assistant/conversations?cursor&limit` | 200 `Page<ConversationSummary>` | Валидная пагинация |
| `GET /api/assistant/conversations/:id?cursor&limit&afterSequence` | 200 `ConversationPage` | 404 для неизвестного диалога; cursor и afterSequence взаимоисключающие |
| `POST /api/assistant/conversations/:id/messages` | 202 `TurnView`; повтор 200 | 409 busy/pending/idempotency conflict; 400 invalid |
| `GET /api/assistant/conversations/:id/turns/:turnId` | 200 `TurnView` | Ход другого диалога → 404 |
| `GET /api/assistant/conversations/:id/actions/:actionId` | 200 `ActionView` | Действие другого диалога → 404 |
| `POST /api/assistant/conversations/:id/actions/:actionId/decision` | 200 `ActionView`, включая терминальные expired/conflict/failed | 400 для подменённых аргументов; неизвестный ID → 404 |

При `ASSISTANT_ENABLED=false` новые routes возвращают 503 `assistant_disabled`; legacy API и health работают. Создание/чтение диалогов не запускает модель. HTTP 200 decision означает доставленное состояние; успех записи определяется исключительно `status === 'committed'`.

- [ ] Тесты без токена и с неверным токеном для каждого endpoint →401, CORS сохраняется; чужой conversationId при действительном actionId →404; malformed body →400, схема decision отвергает input. Быстрый enqueue не ждёт модели. Неправильный повтор clientRequestId →409. Защита от busy/pending действует через API, не только кнопки UI. Например, для POST создания диалога без токена: `expect(response.status).toBe(401)`; повторить параметризованным тестом для всех новых routes.
- [ ] Тест worker: queued ход выполняется при закрытом клиенте, после restart running отмечен interrupted, queued исполняется, pending/committed не повторяются; shutdown отменяет сетевые запросы и завершает worker до `db.close()`. Не сохранять AbortError как успешный итог.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/assistant-routes.test.ts src/assistant/worker.test.ts src/ai-routes.test.ts`; ожидать FAIL только новых тестов.
- [ ] Реализовать routes и worker. Один API-процесс, не более одного runner одновременно глобально в первой версии; индексирование отдельным ограниченным tick, без бесконечного spin. При disabled сервер не запускает ни runner, ни внешнее индексирование; синхронные документы/jobs по ручным изменениям сохраняются. Явный CLI reindex может обрабатывать jobs при disabled; не запускать второй экземпляр API и два конкурирующих recovery. Перед стартом — recovery; при отсутствии работы новый tick через 250 мс, без перекрывающихся запусков. SQL-claim сохраняет защиту от повторного взятия. При SIGINT/SIGTERM остановить приём новых ходов, abort и await активных работ, затем закрыть БД.
- [ ] Логи только IDs/имя инструмента/duration/code. Добавить тест перехвата logger: ключ провайдера, Bearer, image data и инвентарь не встречаются в логах ошибок. Диагностика RagStatus доступна через локальный CLI Task 4, не публичный health.
- [ ] Повторить тесты задачи, `pnpm --filter @gde/api test`, `pnpm --filter @gde/api typecheck`; PASS, старые AI-маршруты не изменены.
- [ ] Коммит `Открывает API помощника и запускает исполнители`.

## Task 10: Общий клиент и состояние диалога

**Files:** Create `packages/api-client/src/assistant-session.ts`, `assistant.test.ts`, `assistant-session.test.ts`. Modify `index.ts`, `index.test.ts`.

**Interfaces:** Добавить в `ApiClient`: `createConversation()`, `listConversations(page?)`, `getConversation(id,page?)`, `sendMessage(id,input)`, `getTurn(conversationId,turnId)`, `getAction(conversationId,actionId)`, `decideAction(conversationId,actionId,decision)`, с возвращаемыми типами из таблицы API. `createAssistantSession(client, options): AssistantSession` с `open(id):Promise<void>`, `refresh():Promise<void>`, `loadEarlier():Promise<void>`, `send(text):Promise<void>`, `decide(actionId,decision):Promise<void>`, `retryInterrupted():Promise<void>`, `setActive(boolean):void`, `subscribe(listener):()=>void`, `dispose():void`. `AssistantSessionState` содержит conversation/page, load/sending/decision flags, error, activeTurn; экспортируется из этого файла. Options внедряют UUID generator и scheduler для тестов; Vue-зависимости не добавлять.

- [ ] Тест два независимых клиента на одном TestApp: web enqueue → mobile read → mobile decision → web refresh, один receipt. Token/error behavior остаётся прежним. Ключевое утверждение: `expect((await web.getAction(conversationId, actionId)).receipt).toEqual(mobileDecision.receipt)`.
- [ ] Тесты fake timers: polling каждые 2 секунды в активном диалоге, остановка при скрытии/dispose, немедленный refresh при возврате; ответы старого `open(A)` не заменяют состояние `open(B)`. Повтор отправки после сетевого обрыва использует тот же clientRequestId, а новое изменённое сообщение — новый. Повтор interrupted — новый requestId, старый ход остаётся в истории.
- [ ] Запустить `pnpm --filter @gde/api-client exec vitest run src/assistant.test.ts src/assistant-session.test.ts`; ожидать FAIL.
- [ ] Реализовать методы через существующие authorizedFetch/error handlers, не дублировать хранение токена. Валидировать новые JSON-ответы Zod-схемами. Session хранит поколение загрузки, догружает все страницы после последнего известного sequence, объединяет события по id/sequence, не удваивает optimistic message и receipt; после network error confirmation сначала перечитывает action, затем позволяет повтор. Отдельный тест: во время background добавлено >100 событий, resume загружает все страницы без разрыва.
- [ ] Pending блокирует send, busy показывает ожидание, confirm/reject активны только для текущей pending карточки; сервер остаётся источником истины. UUID сообщения создаётся до первой отправки и не меняется при транспортном повторе. Для list без активного диалога отдельный polling не нужен.
- [ ] Повторить тесты и `pnpm --filter @gde/api-client typecheck`; PASS. Коммит `Добавляет общий клиент диалогов и синхронизацию`.

## Task 11: Раздел «Помощник» в вебе и Android

**Files:** Create в каждом `apps/web/app` и `apps/mobile/app`: `pages/assistant/index.vue`, `pages/assistant/[id].vue`, `composables/useAssistant.ts`, `components/AssistantConversation.vue`, `AssistantMessage.vue`, `AssistantActionCard.vue`, `AssistantConversation.test.ts`, `AssistantActionCard.test.ts`. Modify оба `app.vue`; web `assets/css/main.css` только для нужных стилей. Мобильный lifecycle вписать в уже существующий Capacitor plugin pattern, не ломая обработчик восстановленной камеры.

**Interfaces:** `useAssistant(conversationId)` оборачивает `AssistantSession`, предоставляет reactive state и методы из Task 10. `AssistantConversation` принимает session state, emits `send/decide/loadEarlier/retry`; `AssistantActionCard` принимает `ActionView`, `busy`, emits `decide(actionId,decision)`. Компоненты не вызывают модель и не вычисляют receipt из оптимистического состояния.

- [ ] Компонентные тесты в обоих клиентах: список/новый диалог, уточнение с продолжением, сообщения/источники, возможный кандидат помечен, кнопки confirm/reject и поля «было → станет», pending блокирует send. После rejected/expired/conflict/failed нет зелёного «выполнено»; после committed кнопки неактивны и виден серверный receipt. После клика подтверждения: `expect(wrapper.emitted('decide')).toEqual([[action.id, 'confirm']])`; обработчик не меняет props на committed до ответа сервера.
- [ ] Тесты ошибки сети/провайдера/инструмента и ограничения lexical-only показывают понятный текст; повтор не создаёт двойное действие. Результат чужого диалога после навигации игнорируется. Удалённая позднее вещь в receipt отображается как историческая операция со временем, а переход по несуществующей ссылке показывает существующее состояние «не найдено».
- [ ] Запустить `pnpm --filter @gde/web exec vitest run app/components/AssistantConversation.test.ts app/components/AssistantActionCard.test.ts` и аналогичную команду для `@gde/mobile`; ожидать FAIL.
- [ ] Реализовать страницы, composables и компоненты через общую session. Добавить ссылку «Помощник», сохранив «Поиск» и «Коробки». Сообщения модели выводить как текст, без `v-html`; ссылки строить только из проверенных source IDs. Фото загружать существующим авторизованным `PlacePhoto`, с существующей очисткой object URL.
- [ ] Подключить refresh при открытии/возврате окна и Android app resume; hidden/background останавливает polling. Удалить подписки при unmount. Во время ввода/обновления истории сохранять draft и положение прокрутки; не перехватывать Android Back и восстановление камеры чужими обработчиками.
- [ ] Повторить тесты, `pnpm --filter @gde/web typecheck`, `pnpm --filter @gde/mobile typecheck`, обе генерации `pnpm --filter @gde/web generate` / `pnpm --filter @gde/mobile generate`; PASS. Проверить узкий экран, клавиатуру, доступные подписи полей/кнопок и отсутствие горизонтальной прокрутки.
- [ ] Коммит `Добавляет помощника в веб и Android`.

## Task 12: Сквозная приёмка, конфигурация и готовность к выпуску

**Files:** Create `apps/api/src/assistant/scenarios.test.ts`, `apps/api/scripts/backup-database.ts`, `docs/assistant/acceptance.md`, `docs/assistant/runbook.md`. Modify `env.test.ts`, `.env.example`, `deploy/compose.yml`, `deploy/deploy.sh`, `deploy/deploy.test.sh`, `deploy/bootstrap-vps.sh`, `.github/workflows/deploy.yml`, `README.md`, `docs/service-overview.md`, `apps/mobile/android/app/build.gradle`, `docs/assistant/{provider-probe,rag-evaluation}.md`.

**Interfaces:** `backup-database.ts` принимает путь SQLite и каталог назначения из аргументов, использует online backup API установленного `better-sqlite3` либо согласованную остановку API с корректной обработкой WAL; выбранный способ описать в runbook. Копия считается годной только после открытия отдельным процессом и `integrity_check`, проверки инвентаря/истории/receipt. Не копировать только основной live-файл при активном WAL. Фотографии сохраняются отдельной копией каталога по существующему DATA_DIR.

- [ ] Добавить сквозные tests с управляемой моделью: два инструмента подряд; уточнение; перевод web→mobile двумя клиентами; tool failure; двойное/противоположное подтверждение; restart; успешный commit+LLM failure; RAG после ручной правки/удаления. Для каждого assert не только текст, но и фактическую БД/receipt/events. На fixture проверки уточнения: `expect(queries.count({ entity: 'items' }).count).toBe(initialCount)` до выбора коробки и confirm. Распределённые unit-тесты из задач сохраняются; сценарные тесты связывают реальные слои API без внешнего провайдера.
- [ ] В deploy smoke tests добавить передачу `ASSISTANT_ENABLED`, `LLM_ASSISTANT_MODEL`, `LLM_EMBEDDING_MODEL`, `LLM_EMBEDDING_BASE_URL`, `LLM_EMBEDDING_API_KEY`; disabled не требует embedding-модели, enabled требует. Проверить пустые fallback, URL и запрет newline у env-значений, secret redaction, одинаковое поведение deploy и bootstrap. Не хранить секреты в Variables.
- [ ] Запустить `pnpm --filter @gde/api exec vitest run src/assistant/scenarios.test.ts src/env.test.ts` и `bash deploy/deploy.test.sh`; ожидать FAIL недостающих связей/параметров.
- [ ] Протянуть конфигурацию через Compose, deploy/bootstrap allowlists и workflow. GitHub Variables: флаг, ID моделей, необязательный URL; GitHub Secrets: отдельный embedding key только при необходимости. Оставить default disabled для безопасного первого backend-выпуска. UI при 503 объясняет недоступность, прежний поиск работает. Обновить Android versionCode/versionName вручную, используя прежний keystore.
- [ ] Подготовить CLI backup и runbook: миграция v2, backfill, probe, активация, диагностика/retry failed indexing, стоимость/лимиты. Вариант быстрого отката функции — `ASSISTANT_ENABLED=false` на новой версии API; откат бинарника v1 невозможен без учёта user_version. Возврат старой БД из backup отдельно предупреждает о потере новых записей/истории после копии, требует остановки и сверки. Это не выполняется автоматически.
- [ ] Выполнить общие проверки один раз после последних изменений: `pnpm typecheck`, `pnpm test`, `bash deploy/deploy.test.sh`, `pnpm --filter @gde/api build`, обе `generate`. Дополнить реальным probe из Task 1 и RAG eval/bench из Task 5; не считать заглушки доказательством качества модели.
- [ ] На тестовом окружении с отдельным DATA_DIR собрать и установить APK. Пройти таблицу ниже на браузере и настоящем Android; записать model IDs, SHA, APK version, ожидаемый/фактический результат и evidence в `acceptance.md`. Приёмка не требует изменения production-инвентаря.
- [ ] Провести self-review покрытия спецификации и совместимости старого API; исправить выявленные проблемы и повторить только затронутые проверки. Коммит `Проверяет помощника и готовит выпуск`, только файлы задачи.

### Матрица демонстрации

Фикстура: коробка «RC» в шкафу с «Шестерня 18T» и «Провод»; коробка «Мастерская» на стеллаже; вторая «Мастерская» в ящике; отдельная запись «Пакет из 20 винтов».

| Проверка | Действия | Критерий |
| --- | --- | --- |
| Два инструмента | «Найди шестерню 18T и покажи всё содержимое её коробки» | Модель выбрала search, затем get_place по полученному ID; показала обе вещи |
| Уточнение | «Добавь отвёртку» → «В Мастерскую» | Сначала спросила коробку, затем различила две коробки; до выбора/confirm записей нет |
| Переход устройств | Начать предыдущий диалог в вебе, выбрать коробку и подтвердить на телефоне | Одна новая запись, обе истории показывают один receipt |
| Перенос | «Перенеси шестерню 18T в Мастерскую на стеллаже» | Карточка с исходной/целевой коробкой; до confirm положение прежнее, после — новое |
| Отмена/TTL/конфликт | Отменить; в тесте ускорить часы до 30:00; отдельно изменить вещь вручную | Ни одно из трёх устаревших разрешений не меняет данные |
| Отказ | В тестовой конфигурации вернуть ошибку get_place/embeddings/записи | Сообщение о конкретной проблеме, без выдуманных результата или успеха |
| Повтор/обрыв | Подтвердить из двух клиентов; оборвать ответ после commit | Одно изменение, тот же receipt после повторного чтения |
| RAG | Запросы из eval набора, синоним/артикул/перефраз/отрицательный | ≥90% положительных источников в top10; на отрицательных нет уверенного утверждения о наличии |
| Подсчёт | Спросить число записей в RC и о винтах | SQL-число совпадает с базой; одна запись «Пакет из 20 винтов» не становится 20 учтёнными предметами |
| Перезапуск | Закрыть APK, перезапустить тестовый API, открыть веб/телефон | История/receipt сохранены, running отмечен interrupted, индекс продолжен |
| Совместимость | Повторить старый ask и ручное распознавание/сохранение | Старые контракты работают; сохранённые вещи появляются в новом индексе |

### Порядок выпуска после отдельного решения о реализации/деплое

1. Сохранить и проверить backup текущей SQLite и фото; проверить восстановление на отдельном DATA_DIR. Все последующие действия здесь — будущий выпуск, не часть текущего планирования.
2. Выпустить новый API с `ASSISTANT_ENABLED=false`, аддитивной миграцией и сохранением старых endpoint. Подтвердить health/SHA и legacy smoke tests.
3. Настроить модель, выполнить синтетический probe и backfill/reindex; проверить readiness, актуальность и ошибки очереди.
4. Включить помощника, проверить новые API и данные с двух клиентов; при ошибке отключить флаг, оставляя исправный API v2 и данные на месте.
5. Выпустить веб и подписанный APK, проверить обновление поверх старого приложения и выполнение того же сценария. Если текущий workflow выпускает образы/APK вместе, флаг остаётся off до готовности индекса, затем включается отдельным повторным deploy.
6. После успешной приёмки обновить статус документации фактическими доказательствами. Не называть сценарий пройденным, пока он не выполнен в установленном APK.

## Итоговая проверка плана

- Согласованные возможности и ограничения → Global Constraints и Task 2/8/11.
- Инструменты и независимый выбор моделью → Task 1/2/5/8; реальный probe плюс детерминированная цепочка.
- Серверные подтверждения/версии/одно применение → Task 3/6/7/9/10.
- RAG, актуальность, индексирование из старых входов, деградация → Task 3/4/5/8/12.
- История, очереди, два устройства, restart → Task 6/8/9/10/11/12.
- Ошибки, injection, отсутствие секрета/рассуждений в UI и логах → Task 1/2/8/9/11.
- Выпуск, APK, старые API, backup/rollback → Task 9/11/12.
- Пять Review Focus имеют отдельные проверки в задачах-владельцах. Проверка плана — self-review; второй агент для этого плана не требуется.

## Дальнейшее развитие

Отдельная следующая задача: RAG по инструкциям, характеристикам и заметкам о совместимости деталей, с источниками, загрузкой и обновлением документов. Также отдельно рассматриваются фото-инструменты, физическое количество, роли/личная история и оптимизация векторного поиска. Ни один из этих пунктов не является условием готовности первой версии.

## Статус и передача в работу

План описывает будущие проверки; тесты, probe, benchmark, сборка APK и деплой в рамках его подготовки не запускались. Изменены только документы. Во время реализации каждый коммит должен включать конкретные файлы задачи, без чужих staged-изменений.

Перед началом реализации выбрать способ исполнения: последовательно в текущей сессии по `superpowers:executing-plans` либо отдельными агентами по `superpowers:subagent-driven-development`. Для этого проекта рекомендуется последовательное исполнение: задачи тесно связаны общими контрактами, транзакциями и схемой БД. Текущий запрос заканчивается готовым планом; реализация начинается только отдельным поручением.
