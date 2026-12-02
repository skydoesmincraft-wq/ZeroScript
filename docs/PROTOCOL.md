# Протокол команд ZeroScript

Этот документ описывает, как агент (или CLI) отправляет команды в Roblox Studio через ZeroScript Bridge.

```
агент / CLI ──HTTP──▶ bridge/server.js ◀──HTTP polling── plugin/ZeroScriptBridge.lua ──▶ Roblox Studio
```

Версия протокола: `0.1.0`.

---

## 1. Общие правила

- Все запросы и ответы — JSON (`Content-Type: application/json`), кодировка UTF-8.
- Базовый адрес по умолчанию: `http://127.0.0.1:7878`.
- Все эндпоинты, кроме `GET /api/health`, требуют заголовок:
  `Authorization: Bearer <токен>`.
- Произвольный Lua-код **не** передаётся и **не** выполняется. Плагин понимает только действия из раздела 3.
- Команда — это список **действий**. Они выполняются по порядку как **одна задача** и создают **один шаг отмены** (`Ctrl+Z` в Studio откатывает всю задачу целиком).

---

## 2. Эндпоинты

### Для агента / CLI

| Метод | Путь | Описание |
|---|---|---|
| `GET` | `/api/health` | Проверка, что мост запущен. Токен не нужен. Возвращает `pluginConnected`. |
| `GET` | `/api/status` | Версия, список действий, информация о подключённом плагине, длина очереди. |
| `POST` | `/api/commands` | Отправить задачу. Возвращает `202` и объект задачи со статусом `queued`. |
| `GET` | `/api/commands/{id}` | Статус и результаты задачи. Параметр `?waitMs=20000` ждёт завершения до N мс. |
| `GET` | `/api/commands` | Последние 50 задач (без результатов). |

### Для плагина Studio

| Метод | Путь | Описание |
|---|---|---|
| `GET` | `/api/plugin/next?place=&placeId=&version=` | Забрать следующую задачу. Ответ: `{"ok":true,"job":{...}}` или `{"ok":true,"job":null}`. |
| `POST` | `/api/plugin/result` | Отправить результат выполнения задачи. |

---

## 3. Формат команды

Тело `POST /api/commands`:

```json
{
  "label": "Создать платформу спавна",
  "stopOnError": true,
  "actions": [
    { "action": "create", "parent": "Workspace", "className": "Part", "name": "Platform" }
  ]
}
```

| Поле | Тип | Обязательно | Описание |
|---|---|---|---|
| `actions` | массив | да | Список действий (см. ниже). Можно передать одно действие прямо в корне объекта. |
| `label` | строка | нет | Название для истории отмены и логов. |
| `stopOnError` | bool | нет | По умолчанию `true`: при первой ошибке остальные действия не выполняются. |
| `waitMs` | число | нет | Ждать завершения задачи до N мс (макс. 60000). Ответ придёт уже с результатом. |

### Пути к объектам

Путь — имена через `/`, начиная с сервиса:

- `Workspace/SpawnArea/Platform`
- `ServerScriptService/CoinCollector`
- `game/Lighting` (префикс `game` необязателен)

Имена, содержащие `/`, не поддерживаются.

---

## 4. Действия

Ниже указаны обязательные поля (`*`) и необязательные.

### `ping`
Проверка связи с плагином.
```json
{ "action": "ping" }
```
Результат: `{ "pong": true, "place": "...", "placeId": 123, "version": "0.1.0" }`

### `get_tree`
Структура объектов.
```json
{ "action": "get_tree", "path": "Workspace", "depth": 2 }
```
- `path` — корень обхода (по умолчанию `Workspace`);
- `depth` — глубина (по умолчанию 2);
- ограничение: не больше 500 узлов, при обрезке `truncated: true`.

### `get`
Значения свойств одного объекта.
```json
{ "action": "get", "path": "Workspace/SpawnArea/Platform", "properties": ["Size", "Color", "Material"] }
```
Без `properties` возвращается набор по умолчанию.

### `create` — создать объект (можно целым деревом)
```json
{
  "action": "create",
  "parent": "Workspace",
  "className": "Model",
  "name": "Tower",
  "properties": {},
  "source": "print('hi')",
  "children": [
    { "className": "Part", "name": "Base", "properties": { "Size": { "type": "Vector3", "value": [4, 1, 4] } } }
  ]
}
```
- `parent`* — путь к родителю;
- `className`* — имя класса Roblox (`Part`, `Model`, `Script`, `UIListLayout`…);
- `name`, `properties`, `source` (только для скриптов), `children` (рекурсивно).

Результат: `{ "path": "Workspace/Tower", "className": "Model", "name": "Tower" }`.

### `set_properties` — изменить свойства
```json
{ "action": "set_properties", "path": "Workspace/Platform", "properties": { "Anchored": true, "Parent": { "type": "Instance", "value": "Workspace/SpawnArea" } } }
```
`Parent` применяется последним, поэтому перенос объекта работает вместе с остальными свойствами.

### `delete` — удалить объект
```json
{ "action": "delete", "path": "Workspace/OldPart" }
```
Сервисы (`Workspace`, `ServerScriptService` и т. д.) и `game` удалить нельзя.

### `clone` — копировать объект
```json
{ "action": "clone", "path": "Workspace/Platform", "name": "PlatformCopy", "parent": "Workspace" }
```
Если `parent` не указан, копия создаётся рядом с оригиналом.

### `get_source` / `set_source` — код скрипта
```json
{ "action": "get_source", "path": "ServerScriptService/CoinCollector" }
{ "action": "set_source", "path": "ServerScriptService/CoinCollector", "source": "print('ok')" }
```
Работает для `Script`, `LocalScript`, `ModuleScript`.

### `select` — выделить объекты в Explorer
```json
{ "action": "select", "paths": ["Workspace/SpawnArea"] }
```

---

## 5. Типы значений в `properties`

Простые значения передаются как есть:

| Тип в Roblox | JSON |
|---|---|
| `number`, `string`, `boolean` | `10`, `"Hello"`, `true` |
| `Enum` | `"Material": "Neon"` или `"Material": "Enum.Material.Neon"` (плагин определяет enum по свойству) |
| `BrickColor` | `"BrickColor": "Bright red"` (плагин определяет тип по свойству) |

Сложные значения записываются как объект `{ "type": ..., "value": ... }`:

| `type` | `value` | Пример |
|---|---|---|
| `Vector3` | `[x, y, z]` | `{"type":"Vector3","value":[4,1,4]}` |
| `Vector2` | `[x, y]` | `{"type":"Vector2","value":[1,1]}` |
| `Color3` | `"#RRGGBB"` или `[r, g, b]` (0–255) | `{"type":"Color3","value":"#4CAF50"}` |
| `UDim2` | `[xScale, xOffset, yScale, yOffset]` | `{"type":"UDim2","value":[0,200,0,50]}` |
| `UDim` | `[scale, offset]` | `{"type":"UDim","value":[0,10]}` |
| `CFrame` | `{"position":[x,y,z], "rotation":[rx,ry,rz]}` (углы в градусах, необязательно) | `{"type":"CFrame","value":{"position":[0,5,0],"rotation":[0,90,0]}}` |
| `Enum` | `"Enum.Material.Neon"` или `"Material.Neon"` | `{"type":"Enum","value":"Enum.Font.GothamBold"}` |
| `BrickColor` | имя цвета | `{"type":"BrickColor","value":"Bright red"}` |
| `Instance` | путь к объекту | `{"type":"Instance","value":"Workspace/SpawnArea"}` |

При чтении (`get`, `get_tree`) значения возвращаются в той же форме: `Vector3` → `[x,y,z]`, `Color3` → `[r,g,b]`, `Instance` → `{"type":"Instance","value":"путь"}`.

---

## 6. Жизненный цикл задачи

```
queued  ──(плагин забрал)──▶  running  ──(плагин прислал результат)──▶  done | failed
```

Объект задачи:

```json
{
  "id": "job_lxk3f2_9a1b2c",
  "label": "Создать платформу спавна",
  "status": "done",
  "createdAt": "2026-12-02T10:00:00.000Z",
  "startedAt": "2026-12-02T10:00:00.600Z",
  "finishedAt": "2026-12-02T10:00:00.700Z",
  "ok": true,
  "results": [
    { "ok": true, "action": "create", "result": { "path": "Workspace/SpawnArea", "className": "Model", "name": "SpawnArea" } }
  ],
  "error": null
}
```

- `results[i]` соответствует `actions[i]`. Если действие не выполнилось, в нём будет `"ok": false` и поле `error`.
- `error` верхнего уровня — первая ошибка задачи, например `"create: set Size failed: ..."`.
- Очередь хранит до 100 задач в ожидании; если плагин не подключён, задачи будут ждать в статусе `queued`.
- Плагин считается подключённым, если он опрашивал мост за последние 5 секунд (`pluginConnected`).

---

## 7. Ошибки HTTP

| Код | Значение |
|---|---|
| `400` | Некорректная команда. В поле `problems` — список проблем по каждому действию. |
| `401` | Нет или неверный токен. |
| `404` | Нет такой задачи или эндпоинта. |
| `409` | Результат прислан для задачи, которая не в статусе `running`. |
| `413` | Тело больше 4 МБ. |
| `429` | Очередь заполнена (100 задач). |

Пример ответа `400`:
```json
{ "ok": false, "error": "invalid actions", "problems": ["actions[0]: unknown action \"explode\". Allowed: ping, get_tree, ..."] }
```

---

## 8. Рекомендуемый порядок работы для агента

1. `GET /api/health` — убедиться, что мост запущен и `pluginConnected: true`.
2. `get_tree` — посмотреть, что уже есть в проекте, прежде чем создавать объекты.
3. Отправлять **небольшие** задачи (одна логическая операция = одна задача), чтобы откат через Ctrl+Z был понятным.
4. Для новых объектов сразу задавать `name` и `label`. Это упрощает поиск и отладку.
5. Перед удалением сначала вызвать `get` или `get_tree`, чтобы не удалить лишнее.
6. Скрипты писать через `create` с `source` или `set_source`. Сохранять их в `ServerScriptService` или `ReplicatedStorage`, а не в `Workspace`.
7. Если `status: "failed"`, прочитать `results` и `error`, исправить команду и отправить заново. Частично выполненные действия остаются в Studio, поэтому при необходимости откатить их через Ctrl+Z.

---

## 9. Ограничения версии 0.1.0

- Нет поддержки `Terrain` (рельеф, материалы), `Constraints` со сложными ссылками, `Tween`, `Animation`.
- Нет удалённых вызовов методов объектов (например `Part:ApplyImpulse`).
- Только один плагин на один запущенный мост; одновременно можно открыть только один Studio-проект.
- Задачи выполняются только тогда, когда Studio открыт и плагин включён (кнопка **ZeroScript → Bridge**).
