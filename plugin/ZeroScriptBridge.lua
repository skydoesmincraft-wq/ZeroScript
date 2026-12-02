--[[
ZeroScript Bridge — плагин Roblox Studio.

Опрашивает локальный мост (bridge/server.js), получает задачи в формате
docs/PROTOCOL.md, выполняет их внутри открытого place и отправляет результат обратно.

Установка:
  1. Скопируйте этот файл в папку Plugins Roblox Studio (см. docs/INSTALL.md).
  2. Вставьте токен из вывода bridge в TOKEN ниже.
  3. Перезапустите Studio или нажмите кнопку "ZeroScript → Bridge".

Безопасность:
  - Произвольный Lua-код не выполняется. Поддерживается только фиксированный набор действий.
  - Все изменения попадают в историю Ctrl+Z отдельным шагом на каждую задачу.
  - Services (дочерние элементы game) и сам game удалить нельзя.
]]

local HttpService = game:GetService("HttpService")
local ChangeHistoryService = game:GetService("ChangeHistoryService")
local Selection = game:GetService("Selection")

-- ===== Настройки =====
local BRIDGE_URL = "http://127.0.0.1:7878"
local TOKEN = "PASTE_TOKEN_HERE"       -- токен из вывода bridge/server.js или bridge/.token
local POLL_INTERVAL = 0.5              -- секунд между запросами к мосту
local RETRY_INTERVAL = 2               -- пауза, если мост недоступен
local AUTO_CONNECT = true              -- подключаться сразу при открытии Studio
local PLUGIN_VERSION = "0.1.0"
local MAX_TREE_NODES = 500
-- ======================

local toolbar = plugin:CreateToolbar("ZeroScript")
local button = toolbar:CreateButton("Bridge", "Подключить / отключить ZeroScript Bridge", "")

local enabled = false
local loopRunning = false
local lastErrorMessage = nil

local function log(message)
	print("[ZeroScript] " .. message)
end

local function warnOnce(message)
	if message ~= lastErrorMessage then
		lastErrorMessage = message
		warn("[ZeroScript] " .. message)
	end
end

-- ===== Пути =====
-- Формат пути: "Workspace/Model/Part" (корень game можно указать как "game/...").

local function splitPath(path)
	local parts = {}
	for part in string.gmatch(path, "[^/]+") do
		table.insert(parts, part)
	end
	return parts
end

local function resolvePath(path)
	if type(path) ~= "string" or path == "" then
		error("path is required, e.g. \"Workspace/Baseplate\"")
	end
	local current = game
	local parts = splitPath(path)
	local start = 1
	if parts[1] == "game" then
		start = 2
	end
	for i = start, #parts do
		local child = current:FindFirstChild(parts[i])
		if not child then
			error("not found: " .. path .. " (no child '" .. parts[i] .. "')")
		end
		current = child
	end
	return current
end

local function getPath(inst)
	if inst == game then
		return "game"
	end
	local parts = {}
	local current = inst
	while current and current ~= game do
		table.insert(parts, 1, current.Name)
		current = current.Parent
	end
	return table.concat(parts, "/")
end

-- ===== Значения =====

local function resolveEnum(str)
	local enumName, itemName = string.match(str, "^Enum%.(%w+)%.(%w+)$")
	if not enumName then
		enumName, itemName = string.match(str, "^(%w+)%.(%w+)$")
	end
	if not enumName then
		error("bad enum value '" .. str .. "', expected e.g. \"Material.Neon\"")
	end
	local enum = Enum[enumName]
	if not enum then
		error("unknown enum '" .. enumName .. "'")
	end
	local item = enum[itemName]
	if not item then
		error("unknown item '" .. itemName .. "' in Enum." .. enumName)
	end
	return item
end

local function decodeValue(v)
	if type(v) ~= "table" or v.type == nil then
		return v
	end
	local kind = v.type
	local val = v.value

	if kind == "Vector3" then
		return Vector3.new(val[1], val[2], val[3])
	elseif kind == "Vector2" then
		return Vector2.new(val[1], val[2])
	elseif kind == "Color3" then
		if type(val) == "string" then
			return Color3.fromHex(val)
		end
		return Color3.fromRGB(val[1], val[2], val[3])
	elseif kind == "UDim2" then
		return UDim2.new(val[1], val[2], val[3], val[4])
	elseif kind == "UDim" then
		return UDim.new(val[1], val[2])
	elseif kind == "BrickColor" then
		return BrickColor.new(val)
	elseif kind == "Enum" then
		return resolveEnum(val)
	elseif kind == "CFrame" then
		local pos = val.position or { 0, 0, 0 }
		local cf = CFrame.new(pos[1], pos[2], pos[3])
		if val.rotation then
			local r = val.rotation -- градусы, порядок X, Y, Z
			cf = cf * CFrame.Angles(math.rad(r[1]), math.rad(r[2]), math.rad(r[3]))
		end
		return cf
	elseif kind == "Instance" then
		return resolvePath(val)
	end

	error("unsupported value type '" .. tostring(kind) .. "'")
end

local function serialize(value)
	local t = typeof(value)
	if t == "Vector3" then
		return { value.X, value.Y, value.Z }
	elseif t == "Vector2" then
		return { value.X, value.Y }
	elseif t == "Color3" then
		return {
			math.floor(value.R * 255 + 0.5),
			math.floor(value.G * 255 + 0.5),
			math.floor(value.B * 255 + 0.5),
		}
	elseif t == "UDim2" then
		return { value.X.Scale, value.X.Offset, value.Y.Scale, value.Y.Offset }
	elseif t == "UDim" then
		return { value.Scale, value.Offset }
	elseif t == "CFrame" then
		return { position = { value.X, value.Y, value.Z } }
	elseif t == "BrickColor" then
		return value.Name
	elseif t == "EnumItem" then
		return tostring(value)
	elseif t == "Instance" then
		return { type = "Instance", value = getPath(value) }
	elseif t == "string" or t == "number" or t == "boolean" then
		return value
	end
	return tostring(value)
end

-- ===== Свойства =====

local function setProperty(inst, prop, raw)
	local value = raw
	if type(raw) == "table" and raw.type ~= nil then
		value = decodeValue(raw)
	elseif type(raw) == "string" then
		local ok, current = pcall(function()
			return inst[prop]
		end)
		if ok and typeof(current) == "EnumItem" then
			-- "Material": "Neon" или "Enum.Material.Neon" — берём последнее слово
			local itemName = string.match(raw, "([%w_]+)$")
			value = current.EnumType[itemName]
			if not value then
				error("unknown item '" .. itemName .. "' for " .. prop)
			end
		elseif ok and typeof(current) == "BrickColor" then
			value = BrickColor.new(raw)
		end
	end
	inst[prop] = value
end

-- Parent ставим последним: так дочерние свойства применяются до перемещения.
local function applyProperties(inst, props)
	if type(props) ~= "table" then
		return
	end
	local parentValue = nil
	for prop, raw in pairs(props) do
		if prop == "Parent" then
			parentValue = raw
		else
			local ok, err = pcall(setProperty, inst, prop, raw)
			if not ok then
				error("set " .. prop .. " failed: " .. tostring(err))
			end
		end
	end
	if parentValue ~= nil then
		setProperty(inst, "Parent", parentValue)
	end
end

-- ===== Создание дерева =====

local function buildInstance(spec, parent)
	local ok, inst = pcall(Instance.new, spec.className)
	if not ok or not inst then
		error("cannot create class '" .. tostring(spec.className) .. "'")
	end
	if spec.name then
		inst.Name = spec.name
	end
	if spec.source then
		if not inst:IsA("LuaSourceContainer") then
			error(spec.className .. " cannot hold source code")
		end
		inst.Source = spec.source
	end
	applyProperties(inst, spec.properties)
	if type(spec.children) == "table" then
		for _, child in ipairs(spec.children) do
			buildInstance(child, inst)
		end
	end
	inst.Parent = parent
	return inst
end

-- ===== Действия =====

local DEFAULT_PROPS = {
	"ClassName", "Parent", "Position", "Size", "CFrame", "Color", "Material",
	"Transparency", "Anchored", "CanCollide", "Text", "Source", "Enabled",
}

local handlers = {}

handlers.ping = function()
	return { pong = true, place = game.Name, placeId = game.PlaceId, version = PLUGIN_VERSION }
end

handlers.get_tree = function(a)
	local root = game.Workspace
	if a.path then
		root = resolvePath(a.path)
	end
	local depth = tonumber(a.depth) or 2
	local count = 0

	local function node(inst, d)
		count = count + 1
		local n = { name = inst.Name, className = inst.ClassName, path = getPath(inst) }
		if d > 0 and count < MAX_TREE_NODES then
			local kids = {}
			for _, child in ipairs(inst:GetChildren()) do
				if count >= MAX_TREE_NODES then
					break
				end
				table.insert(kids, node(child, d - 1))
			end
			n.children = kids
		end
		return n
	end

	return { tree = node(root, depth), truncated = count >= MAX_TREE_NODES }
end

handlers.get = function(a)
	local inst = resolvePath(a.path)
	local names = a.properties
	if type(names) ~= "table" or #names == 0 then
		names = DEFAULT_PROPS
	end
	local props = {}
	for _, prop in ipairs(names) do
		local ok, value = pcall(function()
			return inst[prop]
		end)
		if ok and value ~= nil then
			props[prop] = serialize(value)
		end
	end
	return { path = getPath(inst), className = inst.ClassName, properties = props, childCount = #inst:GetChildren() }
end

handlers.create = function(a)
	local parent = resolvePath(a.parent)
	local inst = buildInstance({
		className = a.className,
		name = a.name,
		properties = a.properties,
		source = a.source,
		children = a.children,
	}, parent)
	return { path = getPath(inst), className = inst.ClassName, name = inst.Name }
end

handlers.set_properties = function(a)
	local inst = resolvePath(a.path)
	applyProperties(inst, a.properties)
	return { path = getPath(inst) }
end

handlers.delete = function(a)
	local inst = resolvePath(a.path)
	if inst == game or inst.Parent == game then
		error("refusing to delete a service or game root: " .. getPath(inst))
	end
	local deleted = getPath(inst)
	inst:Destroy()
	return { deleted = deleted }
end

handlers.clone = function(a)
	local source = resolvePath(a.path)
	local copy = source:Clone()
	if a.name then
		copy.Name = a.name
	end
	if a.parent then
		copy.Parent = resolvePath(a.parent)
	else
		copy.Parent = source.Parent
	end
	return { path = getPath(copy) }
end

handlers.get_source = function(a)
	local inst = resolvePath(a.path)
	if not inst:IsA("LuaSourceContainer") then
		error("not a script: " .. getPath(inst))
	end
	return { path = getPath(inst), className = inst.ClassName, source = inst.Source }
end

handlers.set_source = function(a)
	local inst = resolvePath(a.path)
	if not inst:IsA("LuaSourceContainer") then
		error("not a script: " .. getPath(inst))
	end
	inst.Source = a.source
	return { path = getPath(inst), length = #a.source }
end

handlers.select = function(a)
	local list = {}
	for _, p in ipairs(a.paths) do
		table.insert(list, resolvePath(p))
	end
	Selection:Set(list)
	return { selected = #list }
end

-- ===== Выполнение задачи =====

local function runJob(job)
	local label = tostring(job.label or "ZeroScript")
	local results = {}
	local allOk = true
	local firstError = nil

	ChangeHistoryService:SetWaypoint("ZeroScript before: " .. label)

	for i, action in ipairs(job.actions) do
		local name = action.action
		local handler = handlers[name]
		if not handler then
			results[i] = { ok = false, action = name, error = "unknown action" }
			allOk = false
			firstError = firstError or ("unknown action '" .. tostring(name) .. "'")
		else
			local ok, res = pcall(handler, action)
			if ok then
				results[i] = { ok = true, action = name, result = res }
			else
				results[i] = { ok = false, action = name, error = tostring(res) }
				allOk = false
				firstError = firstError or (name .. ": " .. tostring(res))
			end
		end
		if not allOk and job.stopOnError ~= false then
			break
		end
	end

	ChangeHistoryService:SetWaypoint("ZeroScript: " .. label)
	return allOk, results, firstError
end

-- ===== HTTP =====

local function bridgeRequest(method, path, body)
	local ok, response = pcall(function()
		return HttpService:RequestAsync({
			Url = BRIDGE_URL .. path,
			Method = method,
			Headers = {
				["Authorization"] = "Bearer " .. TOKEN,
				["Content-Type"] = "application/json",
			},
			Body = body and HttpService:JSONEncode(body) or nil,
		})
	end)
	if not ok then
		return nil, tostring(response)
	end
	if not response.Success then
		return nil, ("HTTP " .. response.StatusCode .. ": " .. tostring(response.Body))
	end
	return HttpService:JSONDecode(response.Body)
end

local function pollOnce()
	local query = "/api/plugin/next?place=" .. HttpService:UrlEncode(game.Name)
		.. "&placeId=" .. tostring(game.PlaceId)
		.. "&version=" .. PLUGIN_VERSION
	local data, err = bridgeRequest("GET", query)
	if not data then
		return false, err
	end
	if not data.job then
		return true
	end

	local job = data.job
	log("выполняю: " .. tostring(job.label) .. " (" .. #job.actions .. " действий)")
	local allOk, results, firstError = runJob(job)

	local _, postErr = bridgeRequest("POST", "/api/plugin/result", {
		id = job.id,
		ok = allOk,
		results = results,
		error = firstError,
	})
	if postErr then
		warnOnce("не удалось отправить результат: " .. postErr)
	else
		log((allOk and "готово: " or "ошибка: ") .. tostring(job.label))
	end
	return true
end

local function loop()
	loopRunning = true
	log("подключение к " .. BRIDGE_URL)
	while enabled do
		local callOk, ok, err = pcall(pollOnce)
		if not callOk then
			warnOnce("внутренняя ошибка плагина: " .. tostring(ok))
			task.wait(RETRY_INTERVAL)
		elseif ok then
			lastErrorMessage = nil
			task.wait(POLL_INTERVAL)
		else
			warnOnce("мост недоступен: " .. tostring(err) .. " (запущен ли bridge/server.js?)")
			task.wait(RETRY_INTERVAL)
		end
	end
	loopRunning = false
	log("отключено")
end

local function setEnabled(value)
	if value and TOKEN == "PASTE_TOKEN_HERE" then
		warn("[ZeroScript] Вставьте токен из bridge в TOKEN в начале файла плагина.")
		button:SetActive(false)
		return
	end
	enabled = value
	button:SetActive(value)
	if value and not loopRunning then
		task.spawn(loop)
	end
end

button.Click:Connect(function()
	setEnabled(not enabled)
end)

plugin.Unloading:Connect(function()
	enabled = false
end)

if AUTO_CONNECT then
	setEnabled(true)
end
