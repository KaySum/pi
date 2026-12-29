-- Installs `remote.nvim_harpoon`, once for each attachment: this Pi's files in the user's harpoon
-- list, below the user's own. Runs through nvim-remote, with `remote` in scope.
--
-- The list is laid out as three groups: the user's items as they keep them, then the files Pis
-- pinned, then those they tracked, each most recent first. What every attached Pi gives is in
-- `package.loaded`, so that all of them lay out one list together.

if remote.nvim_harpoon then
	return
end

local KEY = "nvim_harpoon.v1"
local S = package.loaded[KEY]

-- `VERSION`, set by Pi before this source: another Pi's (or one reloaded with changed code) is
-- another version. Its state stays, the same table, for the Pis still on it; its functions and
-- harpoon hooks are replaced with these.
if not S or S.version ~= VERSION then
	local older = S
	-- pis: by channel, { notify, pinned, tracked, limits, separators }, each entry { path, time }; a limit
	-- false for none.
	-- managed: by value, what was last placed: { path, group, owners, time, line? }.
	-- users: the user's values when last laid out; nil until first, so that those there are no news.
	-- dropped: by channel, then path, the newest time that Pi had given it when the user removed or
	-- took it: its entries no newer stay out. Each Pi's own, as each has its own clock.
	-- jumped: by path, the pin (by its time) whose line the user's first jump went to.
	-- failed: a list whose layout failed as harpoon handed it out: left to the scheduled one.
	-- unfinished: whether the last layout began and did not finish (failed, or waits on the menu).
	-- laid: the signature of the list as the last layout left it.
	-- All of it goes with the last Pi: nothing is kept for one to come.
	S = S or { pis = {}, managed = {}, dropped = {}, jumped = {} }
	package.loaded[KEY] = S

	local function menu_open()
		local ui = S.harpoon and S.harpoon.ui
		return ui and ui.win_id ~= nil and vim.api.nvim_win_is_valid(ui.win_id) or false
	end
	S.menu_open = menu_open

	-- A file's path, normalized (`.` and `..` resolved) as the file it is: `$NAME` in it is part of
	-- its name, not the environment's. Spelled as given: another case is another path.
	-- Remembered, as each layout asks again for the same few hundred paths; let go past a bound.
	local ids, relatives, remembered = {}, {}, 0
	local function remember()
		remembered = remembered + 1
		if remembered > 2000 then
			ids, relatives, remembered = {}, {}, 0
		end
	end
	local function identity(path)
		local id = ids[path]
		if not id then
			id = vim.fs.normalize(path, { expand_env = false })
			ids[path] = id
			remember()
		end
		return id
	end
	-- `id`, as the list under `root` has it.
	local function relative(id, root)
		local key = root .. "\0" .. id
		local value = relatives[key]
		if not value then
			value = require("plenary.path"):new(id):make_relative(root)
			relatives[key] = value
			remember()
		end
		return value
	end

	-- Drop `path` from what each Pi had given until now, by that Pi's own clock: its stamps may run
	-- ahead of this one and of other Pis'.
	local function drop(path)
		for channel, pi in pairs(S.pis) do
			local latest
			for _, kind in ipairs({ "pinned", "tracked" }) do
				for _, entry in ipairs(pi[kind]) do
					if identity(entry.path) == path then
						latest = math.max(latest or entry.time, entry.time)
					end
				end
			end
			if latest then
				S.dropped[channel] = S.dropped[channel] or {}
				S.dropped[channel][path] = latest
			end
		end
	end

	-- `list`'s items as they are, for a layout to see if anything changed them since, with an event or
	-- not (harpoon's `clear()` has none).
	local function signature(list)
		local values = {}
		for i = 1, list._length do
			local item = list.items[i]
			values[i] = item and item.value or ""
		end
		return list._length .. "\n" .. table.concat(values, "\n")
	end
	S.signature = signature

	-- The user's slots of `list`, in order, holes and all, wherever Pi's items are among them (a menu
	-- edit can move one up), but none after their last item: those are where Pi's items were. And how many.
	local function user_slots(list)
		local slots, n = {}, 0
		for i = 1, list._length do
			local item = list.items[i]
			if not (item and S.managed[item.value]) then
				n = n + 1
				slots[n] = item
			end
		end
		while n > 0 and slots[n] == nil do
			n = n - 1
		end
		return slots, n
	end
	S.user_slots = user_slots

	local function strip(list)
		local slots, n = user_slots(list)
		list.items, list._length = slots, n
		S.managed = {}
	end

	-- A file's identity, however spelled (`./a`, `b/../a`, absolute): its normalized absolute path,
	-- `value` taken from under `root`.
	local function absolute(root, value)
		if value:sub(1, 1) == "/" then
			return identity(value)
		end
		-- A root of `/` takes no second slash: `//a` would be another path than Pi's `/a`.
		return identity(root .. (root:sub(-1) == "/" and "" or "/") .. value)
	end
	S.absolute = absolute

	-- Whether any attached Pi has `field` on.
	local function any(field)
		for _, pi in pairs(S.pis) do
			if pi[field] then
				return true
			end
		end
		return false
	end

	-- Entries of every Pi's `kind`, by file: newest first, each once, with the Pis that gave it.
	-- `take(pi, entry, id, value)` says whether to keep an entry: `id` its file's identity, `value`
	-- the list's for it. `enough(pi)`, whether that Pi's further entries would all be refused.
	local function merged(list, kind, take, enough)
		local root = list.config.get_root_dir()
		local by = {}
		for channel, pi in pairs(S.pis) do
			for _, entry in ipairs(pi[kind]) do
				if enough(pi) then
					break
				end
				local id = identity(entry.path)
				local value = relative(id, root)
				local dropped = (S.dropped[channel] or {})[id]
				if not (dropped and entry.time <= dropped) and take(pi, entry, id, value) then
					local found = by[id]
					if not found then
						found = { value = value, path = id, time = entry.time, line = entry.line, owners = {} }
						by[id] = found
					elseif entry.time > found.time then
						found.time, found.line = entry.time, entry.line
					end
					found.owners[#found.owners + 1] = channel
				end
			end
		end
		local out = vim.tbl_values(by)
		table.sort(out, function(a, b)
			return a.time > b.time or (a.time == b.time and a.value < b.value)
		end)
		return out
	end

	-- What the user did to `list` since its last layout: removed items, or added (taken) ones. Its
	-- values are from under the root it was laid out in, not the directory now.
	-- Each Pi is told, and none gives them again till it touches them anew.
	local function noticed(list)
		local present = {}
		for i = 1, list._length do
			local item = list.items[i]
			if item then
				present[item.value] = true
			end
		end
		local removed, taken, is_taken = {}, {}, {}
		local slots, n = user_slots(list)
		for i = 1, n do
			local item = slots[i]
			if item and S.users and not S.users[item.value] then
				local path = absolute(S.root, item.value)
				taken[#taken + 1], is_taken[path] = path, true
			end
		end
		-- A file taken is not removed, though its old row went: Pi's, replaced by the user's own.
		for value, entry in pairs(S.managed) do
			if not present[value] and not is_taken[entry.path] then
				removed[#removed + 1] = entry.path
			end
		end
		for value in pairs(S.users or {}) do
			local path = absolute(S.root, value)
			if not present[value] and not is_taken[path] then
				removed[#removed + 1] = path
			end
		end
		if #removed == 0 and #taken == 0 then
			return
		end
		for _, path in ipairs(removed) do
			drop(path)
		end
		for _, path in ipairs(taken) do
			drop(path)
		end
		for _, pi in pairs(S.pis) do
			pcall(pi.notify, "nvim-harpoon:changed", { removed = removed, taken = taken })
		end
	end

	-- `given`: the list harpoon is handing out, if not yet its own to ask for.
	function S.reconcile(given)
		S.scheduled = false
		S.unfinished = true
		if not S.harpoon or menu_open() then
			-- The menu's edits arrive with its save; its closing brings this back.
			return
		end
		if next(S.pis) == nil then
			-- The last Pi went while the menu was open: gone now, its items known by what they are.
			-- What the user did in it is theirs, with no Pi to tell.
			S.unpatch()
			return
		end
		local list = given or S.harpoon:list()
		local root = list.config.get_root_dir()
		if list ~= S.list then
			-- Another list (the user changed directory): Pi's items leave the old one, unannounced,
			-- once what the user did to it (in a menu closed here, say) is seen.
			if S.list then
				noticed(S.list)
				strip(S.list)
			end
			S.list, S.managed, S.users = list, {}, nil
		end
		noticed(list)

		local slots, n = user_slots(list)
		-- The user's items, by value as they spelled it, and by the file it is.
		local users, owned = {}, {}
		for i = 1, n do
			local item = slots[i]
			if item then
				users[item.value] = true
				owned[absolute(root, item.value)] = true
			end
		end

		-- Each Pi's own limits, on what it would add.
		local function limited(kind, skip)
			local counts = {}
			return merged(list, kind, function(pi, _, id, value)
				local limit, count = pi.limits[kind], counts[pi] or 0
				-- Nor one the list would know as a user's item: it would be taken for Pi's, and go.
				if skip(id) or users[value] or (limit and count >= limit) then
					return false
				end
				counts[pi] = count + 1
				return true
			end, function(pi)
				local limit = pi.limits[kind]
				return limit and (counts[pi] or 0) >= limit
			end)
		end
		local pinned = limited("pinned", function(id)
			return owned[id]
		end)
		local is_pinned = {}
		for _, entry in ipairs(pinned) do
			is_pinned[entry.path] = true
		end
		local tracked = limited("tracked", function(id)
			return owned[id] or is_pinned[id]
		end)

		local existing = {}
		for i = 1, list._length do
			local item = list.items[i]
			if item then
				existing[item.value] = item
			end
		end
		local items, managed = {}, {}
		for i = 1, n do
			items[i] = slots[i]
		end
		for _, group in ipairs({ { "pinned", pinned }, { "tracked", tracked } }) do
			for _, entry in ipairs(group[2]) do
				n = n + 1
				items[n] = existing[entry.value] or { value = entry.value, context = { row = 1, col = 0 } }
				managed[entry.value] = {
					path = entry.path, group = group[1], owners = entry.owners, time = entry.time, line = entry.line,
				}
			end
		end
		list.items, list._length = items, n
		S.managed, S.users, S.root, S.failed, S.unfinished = managed, users, root, nil, false
		S.laid = signature(list)
	end

	function S.schedule()
		if S.scheduled then
			return
		end
		S.scheduled = true
		vim.schedule(function()
			if package.loaded[KEY] == S then
				S.reconcile()
			end
		end)
	end

	-- harpoon's functions and listeners as they were; the list as it is.
	local function unhook()
		for name, fn in pairs(S.original) do
			S.List[name] = fn
		end
		if S.UI then
			S.UI.select_menu_item = S.pick
			S.UI.toggle_quick_menu = S.toggle or S.UI.toggle_quick_menu
		end
		local listeners = S.harpoon._extensions.listeners
		for i = #listeners, 1, -1 do
			if listeners[i] == S.listener then
				table.remove(listeners, i)
			end
		end
		pcall(vim.api.nvim_del_augroup_by_id, S.group)
		S.harpoon = nil
	end

	-- Pi's items out of the list, and harpoon as it was.
	local function release()
		if S.list then
			strip(S.list)
		end
		unhook()
		S.list, S.users = nil, nil
	end

	-- Hook into harpoon, once it can be found (loading it if lazy): false if it cannot.
	function S.patch()
		if S.harpoon and S.harpoon == package.loaded.harpoon then
			return true
		end
		-- harpoon reloaded (as a plugin manager does): the old one let go, the new one hooked.
		if S.harpoon then
			release()
		end
		local ok, harpoon = pcall(require, "harpoon")
		if not ok or type(harpoon) ~= "table" or not harpoon.list then
			return false
		end
		local List = require("harpoon.list")
		local original = {
			add = List.add,
			prepend = List.prepend,
			replace_at = List.replace_at,
			remove_at = List.remove_at,
			remove = List.remove,
			select = List.select,
			next = List.next,
			prev = List.prev,
			encode = List.encode,
			clear = List.clear,
		}

		-- Adding an item of Pi's is the user taking it: it leaves Pi's place to be added as theirs.
		local function claiming(fn)
			return function(self, item)
				item = item or self.config.create_list_item(self.config)
				if self == S.list and item and S.managed[item.value] then
					S.managed[item.value] = nil
					for i = 1, self._length do
						if self.items[i] and self.items[i].value == item.value then
							self.items[i] = nil
						end
					end
				end
				return fn(self, item)
			end
		end
		-- A change not yet laid out is, before any key acts on the list: keys in a macro, or typed ahead
		-- while Neovim is busy, run with no scheduled layout between them. Not the menu's own pick: its
		-- line is of the list as the menu left it.
		local function settle(self)
			if self == S.list and S.scheduled and not S.picking then
				pcall(S.reconcile, self)
			end
		end
		local function settled(fn)
			return function(self, ...)
				settle(self)
				return fn(self, ...)
			end
		end
		local UI = require("harpoon.ui")
		local pick = UI.select_menu_item
		UI.select_menu_item = function(...)
			S.picking = true
			local ok, err = pcall(pick, ...)
			S.picking = false
			if not ok then
				error(err, 0)
			end
		end
		-- The menu opened shows the list as laid out.
		local toggle = UI.toggle_quick_menu
		UI.toggle_quick_menu = function(self, list, ...)
			if list and self.win_id == nil then
				settle(list)
			end
			return toggle(self, list, ...)
		end
		List.add = settled(claiming(original.add))
		List.prepend = settled(claiming(original.prepend))
		for _, name in ipairs({ "remove_at", "select", "next", "prev" }) do
			List[name] = settled(original[name])
		end
		-- One of Pi's items is removed as the file it is: a config's own items (absolute, say) spell it
		-- otherwise than Pi's.
		List.remove = settled(function(self, item)
			item = item or self.config.create_list_item(self.config)
			if self == S.list and item and item.value and not S.managed[item.value] then
				local root = self.config.get_root_dir()
				local id = absolute(root, item.value)
				for i = 1, self._length do
					local other = self.items[i]
					if other and S.managed[other.value] and absolute(root, other.value) == id then
						item = other
						break
					end
				end
			end
			return original.remove(self, item)
		end)
		-- A slot counts the user's own only: one of Pi's items is never overwritten, and one past
		-- theirs is where harpoon alone would put it, Pi's items below.
		List.replace_at = function(self, idx, item)
			item = item or self.config.create_list_item(self.config)
			settle(self)
			local n = self == S.list and select(2, user_slots(self))
			if n and type(idx) == "number" and idx > n then
				-- Pi's part closes up over the file if it is one of Pi's, so that no hole is left there.
				for i = self._length, n + 1, -1 do
					if self.items[i] and self.items[i].value == item.value then
						for j = i, self._length - 1 do
							self.items[j] = self.items[j + 1]
						end
						self.items[self._length] = nil
						self._length = self._length - 1
					end
				end
				idx = self._length + idx - n
			end
			return original.replace_at(self, idx, item)
		end
		-- harpoon's `clear()` says nothing: laid out soon, so that Pi hears of it, not at its next send.
		List.clear = function(self, ...)
			local result = original.clear(self, ...)
			if self == S.list then
				S.schedule()
			end
			return result
		end
		-- Pi's items are never saved: only the user's slots are written.
		List.encode = function(self)
			if self ~= S.list or not next(S.managed) then
				return original.encode(self)
			end
			local slots, n = user_slots(self)
			local out = {}
			for i = 1, n do
				if slots[i] then
					out[i] = self.config.encode(slots[i])
				end
			end
			return out
		end

		-- Drawn in the menu, not in the list, so that its lines and numbers are those of the files:
		-- with separatorsBetweenGroups (if any Pi wants them), a line naming the group below, between
		-- groups (never above the first); and after a pin at a line, the line, until the user's first
		-- jump to it has gone there.
		local ns = vim.api.nvim_create_namespace("nvim_harpoon_menu")
		local function decorate(event)
			if harpoon.ui.active_list ~= S.list then
				return
			end
			local separators, before = any("separators"), nil
			for i = 1, S.list._length do
				local item = S.list.items[i]
				if item then
					local managed = S.managed[item.value]
					local group = managed and managed.group or "user"
					if separators and before and group ~= before then
						local label = { { { "── " .. group .. " ──", "Comment" } } }
						vim.api.nvim_buf_set_extmark(event.bufnr, ns, i - 1, 0, { virt_lines = label, virt_lines_above = true })
					end
					before = group
					if group == "pinned" and managed.line and S.jumped[managed.path] ~= managed.time then
						vim.api.nvim_buf_set_extmark(event.bufnr, ns, i - 1, 0, { virt_text = { { ":" .. managed.line, "Comment" } } })
					end
				end
			end
		end

		-- A pin at a line: the user's first jump to it puts their cursor there, as harpoon would
		-- not for a file already open. Later jumps are harpoon's own.
		local function landed(event)
			if not (S.list and event and event.buffer) then
				return
			end
			local id, pin = identity(vim.api.nvim_buf_get_name(event.buffer)), nil
			for _, managed in pairs(S.managed) do
				if managed.path == id then
					pin = managed
				end
			end
			if not (pin and pin.line and S.jumped[pin.path] ~= pin.time) then
				return
			end
			S.jumped[pin.path] = pin.time
			local line = math.min(pin.line, vim.api.nvim_buf_line_count(event.buffer))
			if pcall(vim.api.nvim_win_set_cursor, 0, { line, 0 }) then
				vim.cmd("normal! zvzz")
			end
		end

		local schedule = function()
			S.schedule()
		end
		-- harpoon handing out another list than the one laid out, as when its key changed with no
		-- event of ours (a branch checked out outside Neovim): laid out before it is used, so that
		-- its menu shows Pi's items, and adding one is taking it.
		local function handed(list)
			if list == S.list or list == S.failed or not next(S.pis) then
				return
			end
			if list.name ~= require("harpoon.config").DEFAULT_LIST then
				return
			end
			-- Failing here would fail the user's harpoon key, and again at each: once, left to the
			-- scheduled layout, which shows the error.
			if not pcall(S.reconcile, list) then
				S.failed = list
				S.schedule()
			end
		end
		local listener = {
			ADD = schedule,
			REMOVE = schedule,
			REORDER = schedule,
			LIST_CHANGE = schedule,
			LIST_READ = handed,
			LIST_CREATED = handed,
			UI_CREATE = decorate,
			NAVIGATE = landed,
			REPLACE = function(event)
				if event and event.list == S.list and event.item then
					S.managed[event.item.value] = nil
				end
				S.schedule()
			end,
		}
		harpoon:extend(listener)
		local group = vim.api.nvim_create_augroup("nvim_harpoon", { clear = true })
		vim.api.nvim_create_autocmd({ "DirChanged", "WinClosed" }, { group = group, callback = schedule })
		S.harpoon, S.List, S.original, S.listener, S.group = harpoon, List, original, listener, group
		S.UI, S.pick, S.toggle = UI, pick, toggle
		return true
	end

	-- The last Pi gone: its items out of the list, and harpoon as it was.
	function S.unpatch()
		package.loaded[KEY] = nil
		if S.harpoon then
			release()
		end
	end

	-- The older version's hooks swapped for these. The list stays as laid out, Pi's items in it: a menu
	-- open shows them, and its closing is seen as ever.
	if older and S.harpoon then
		unhook()
		local ok, hooked = pcall(S.patch)
		if ok and hooked then
			S.schedule()
		else
			-- Not hooked again (this code fails as it hooks harpoon): Pi's items out of the list, as
			-- nothing would keep harpoon from saving them as the user's.
			if S.list then
				strip(S.list)
			end
			S.list, S.users = nil, nil
			if not ok then
				error(hooked, 0)
			end
		end
	end
	S.version = VERSION
end

local channel = remote.channel
local auto = {}
remote.nvim_harpoon = auto

-- This Pi's files: `pinned` and `tracked`, lists of { path, time, line? }, newest first; `limits`, how
-- many of each to show (false for all); `separators`, whether to name groups in the menu; `key`, a
-- digest of them.
-- Whether harpoon is there to show them in; nil if not asked, as there
-- was nothing to show.
function auto.set(state)
	-- `key`, a digest of the rest: the same again changes nothing to lay out.
	local same = state.key ~= nil and S.pis[channel] ~= nil and S.pis[channel].key == state.key
	if not same then
		S.pis[channel] = {
			notify = function(...)
				remote.notify(...)
			end,
			pinned = state.pinned,
			tracked = state.tracked,
			limits = state.limits,
			separators = state.separators,
			key = state.key,
		}
	end
	-- Nothing to show needs no harpoon: it is not loaded for it.
	if not S.harpoon and #state.pinned == 0 and #state.tracked == 0 then
		return vim.NIL
	end
	local hooked = S.harpoon
	if not S.patch() then
		return false
	end
	-- Laid out anew if anything changed, harpoon's hooks included (reloaded, or lost), or the list
	-- since its last layout; or if that layout did not finish. The list changed with no event
	-- (harpoon's `clear()`) is laid out now, so that Pi hears of it before this send returns: a prompt
	-- waiting on it then tells it.
	if S.list and S.signature(S.list) ~= S.laid then
		S.reconcile()
	elseif not same or S.harpoon ~= hooked or S.unfinished then
		S.schedule()
	end
	return true
end

-- The list as laid out now: each slot's value, its absolute path, group (user, pinned, tracked,
-- or hole), and whether this Pi gave it; harpoon loaded for it, if lazy. False if it cannot be.
function auto.inspect()
	if not S.patch() then
		return false
	end
	S.reconcile()
	local list = S.harpoon:list()
	local root = list.config.get_root_dir()
	-- With a menu open, S.managed still describes the menu's list, which may be another root's.
	local known = list == S.list and S.managed or {}
	local slots = {}
	for i = 1, list._length do
		local item = list.items[i]
		local managed = item and known[item.value]
		slots[i] = {
			value = item and item.value or "",
			path = item and S.absolute(root, item.value) or "",
			group = managed and managed.group or (item and "user" or "hole"),
			mine = managed and vim.tbl_contains(managed.owners, channel) or false,
		}
	end
	return { slots = slots, pis = vim.tbl_count(S.pis), menu = S.harpoon.ui.win_id ~= nil }
end

remote.on_detach(function()
	-- A change of the user's with no event (harpoon's clear()) seen now, while this Pi, if it detaches
	-- rather than crashed, can still be told.
	if S.harpoon and S.list then
		pcall(S.reconcile)
	end
	S.pis[channel], S.dropped[channel] = nil, nil
	-- With the menu open, harpoon stays as it is until it closes: its save would otherwise make
	-- Pi's items the user's.
	if next(S.pis) == nil and not S.menu_open() then
		S.unpatch()
	else
		S.schedule()
	end
end)
