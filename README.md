# ZeroScript

Мост между AI-агентом и Roblox Studio. Агент отправляет структурированные команды («создай платформу», «поменяй цвет», «напиши скрипт»), а плагин выполняет их в открытом place.

```
агент / CLI ──▶ bridge (localhost:7878) ◀── плагин Roblox Studio ──▶ place
```

## Состав

| Путь | Что это |
|---|---|
| `bridge/` | Локальный мост на Node.js (без внешних зависимостей) и CLI |
| `plugin/ZeroScriptBridge.lua` | Плагин Roblox Studio |
| `examples/` | Готовые команды для проверки и примеры |
| `docs/PROTOCOL.md` | Протокол команд: эндпоинты, действия, форматы значений |
| `docs/INSTALL.md` | Пошаговая установка и решение проблем |

## Быстрый старт

1. Запустите мост:
   ```bash
   cd bridge && node server.js
   ```
   Скопируйте токен из вывода.
2. Скопируйте `plugin/ZeroScriptBridge.lua` в папку Plugins Roblox Studio, вставьте токен в строку `TOKEN` и перезапустите Studio.
3. В Studio нажмите **ZeroScript → Bridge**, затем проверьте связь:
   ```bash
   cd bridge && node cli.js submit ../examples/ping.json --wait
   ```

Подробности: [docs/INSTALL.md](docs/INSTALL.md). Формат команд: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Примеры команд

```bash
node bridge/cli.js submit examples/create-spawn.json --wait   # создать модель со спавном и светом
node bridge/cli.js submit examples/create-script.json --wait  # создать серверный скрипт
node bridge/cli.js submit examples/get-tree.json --wait       # посмотреть структуру Workspace
```

## Тесты

```bash
cd bridge
npm test                 # тесты моста и протокола
npm run check-examples   # проверка всех примеров
```

## Статус

Версия `0.1.0`. Мост и протокол покрыты тестами. Плагин проверен на корректность Lua-синтаксиса, но его ещё нужно прогнать в реальном Roblox Studio.
