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

if not S then
	-- pis: by channel, { notify, pinned, tracked, limits, gaps }, each entry { path, time }; a limit
	-- false for none.
	-- managed: by value, what was last placed: { path, group, owners }.
	-- users: the user's values when last laid out; nil until first, so that those there are no news.
	-- dropped: by path, when the user last removed or took it: entries touched before stay out.
	S = { pis = {}, managed = {}, dropped = {} }
	package.loaded[KEY] = S

	local function now()
		local sec, usec = vim.uv.gettimeofday()
		return sec * 1000 + math.floor(usec / 1000)
	end

	local function menu_open()
		local ui = S.harpoon and S.harpoon.ui
		return ui and ui.win_id ~= nil and vim.api.nvim_win_is_valid(ui.win_id)
	end

	-- The user's slots of `list`, in order, holes and all, but not those after the first item of
	-- Pi's: those are where Pi's items were. And how many.
	local function user_slots(list)
		local slots, n, past = {}, 0, false
		for i = 1, list._length do
			local item = list.items[i]
			if item and S.managed[item.value] then
				past = true
			elseif item or not past then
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

	local function absolute(list, value)
		if value:sub(1, 1) == "/" then
			return value
		end
		return vim.fs.normalize(list.config.get_root_dir() .. "/" .. value)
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

	-- Entries of every Pi's `kind`, by value: newest first, each once, with the Pis that gave it.
	-- `take(pi, entry, value)` says whether to keep an entry.
	local function merged(list, kind, take)
		local Path = require("plenary.path")
		local root = list.config.get_root_dir()
		local by = {}
		for channel, pi in pairs(S.pis) do
			for _, entry in ipairs(pi[kind]) do
				local dropped = S.dropped[entry.path]
				local value = Path:new(entry.path):make_relative(root)
				if not (dropped and entry.time <= dropped) and take(pi, entry, value) then
					local found = by[value]
					if not found then
						found = { value = value, path = entry.path, time = entry.time, owners = {} }
						by[value] = found
					end
					found.time = math.max(found.time, entry.time)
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

	function S.reconcile()
		S.scheduled = false
		if not S.harpoon or menu_open() then
			-- The menu's edits arrive with its save; its closing brings this back.
			return
		end
		local list = S.harpoon:list()
		if list ~= S.list then
			-- Another list (the user changed directory): Pi's items leave the old one, unannounced.
			if S.list then
				strip(S.list)
			end
			S.list, S.managed, S.users = list, {}, nil
		end

		-- What the user did since the last layout: removed items, or added (taken) ones.
		local present = {}
		for i = 1, list._length do
			local item = list.items[i]
			if item then
				present[item.value] = true
			end
		end
		local removed, taken = {}, {}
		for value, entry in pairs(S.managed) do
			if not present[value] then
				removed[#removed + 1] = entry.path
			end
		end
		local slots, n = user_slots(list)
		local users = {}
		for i = 1, n do
			local item = slots[i]
			if item then
				users[item.value] = true
				if S.users and not S.users[item.value] then
					taken[#taken + 1] = absolute(list, item.value)
				end
			end
		end
		for value in pairs(S.users or {}) do
			if not present[value] then
				removed[#removed + 1] = absolute(list, value)
			end
		end
		if #removed > 0 or #taken > 0 then
			local at = now()
			for _, path in ipairs(removed) do
				S.dropped[path] = at
			end
			for _, path in ipairs(taken) do
				S.dropped[path] = at
			end
			for _, pi in pairs(S.pis) do
				pcall(pi.notify, "nvim-harpoon:changed", { removed = removed, taken = taken })
			end
		end

		-- Each Pi's own limits, on what it would add.
		local function limited(kind, skip)
			local counts = {}
			return merged(list, kind, function(pi, _, value)
				local limit, count = pi.limits[kind], counts[pi] or 0
				if skip(value) or (limit and count >= limit) then
					return false
				end
				counts[pi] = count + 1
				return true
			end)
		end
		local pinned = limited("pinned", function(value)
			return users[value]
		end)
		local is_pinned = {}
		for _, entry in ipairs(pinned) do
			is_pinned[entry.value] = true
		end
		local tracked = limited("tracked", function(value)
			return users[value] or is_pinned[value]
		end)

		local existing = {}
		for i = 1, list._length do
			local item = list.items[i]
			if item then
				existing[item.value] = item
			end
		end
		local items, managed = {}, {}
		local gaps = any("gaps")
		for i = 1, n do
			items[i] = slots[i]
		end
		for _, group in ipairs({ { "pinned", pinned }, { "tracked", tracked } }) do
			-- A hole between groups (if any Pi wants them), never before the first or after the last.
			-- Harpoon's add fills the first hole: with none of their own, the user's next item lands at
			-- the end of their group.
			if gaps and n > 0 and #group[2] > 0 then
				n = n + 1
			end
			for _, entry in ipairs(group[2]) do
				n = n + 1
				items[n] = existing[entry.value] or { value = entry.value, context = { row = 1, col = 0 } }
				managed[entry.value] = { path = entry.path, group = group[1], owners = entry.owners }
			end
		end
		list.items, list._length = items, n
		S.managed, S.users = managed, users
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

	-- Hook into harpoon, once it can be found (loading it if lazy): false if it cannot.
	function S.patch()
		if S.harpoon then
			return true
		end
		local ok, harpoon = pcall(require, "harpoon")
		if not ok or type(harpoon) ~= "table" or not harpoon.list then
			return false
		end
		local List, UI = require("harpoon.list"), require("harpoon.ui")
		local original = {
			add = List.add, prepend = List.prepend, encode = List.encode,
			select = List.select, next = List.next, prev = List.prev,
		}
		S.original_menu = UI.select_menu_item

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
		List.add = claiming(original.add)
		List.prepend = claiming(original.prepend)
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

		-- With skipEmptySlotsInNumbering (if any Pi wants it), a number is the nth file, empty slots
		-- not counted; the menu still opens the line under the cursor.
		local function files(list)
			local slots = {}
			for i = 1, list._length do
				if list.items[i] then
					slots[#slots + 1] = i
				end
			end
			return slots
		end
		local function skipping(list)
			return list == S.list and not S.by_line and any("skip")
		end
		List.select = function(self, index, options)
			if skipping(self) then
				index = files(self)[index] or self._length + 1
			end
			return original.select(self, index, options)
		end
		UI.select_menu_item = function(...)
			S.by_line = true
			local ok, err = pcall(S.original_menu, ...)
			S.by_line = false
			if not ok then
				error(err, 0)
			end
		end
		-- And next and prev step from file to file, over empty slots.
		local function stepping(fn, forward)
			return function(self, opts)
				if not skipping(self) then
					return fn(self, opts)
				end
				local slots = files(self)
				if #slots == 0 then
					return
				end
				local wrap = opts and opts.ui_nav_wrap
				local at
				for k = forward and 1 or #slots, forward and #slots or 1, forward and 1 or -1 do
					if forward and slots[k] > self._index or not forward and slots[k] < self._index then
						at = k
						break
					end
				end
				if not at then
					-- Past the end: round to the other, if wrapping; else stay at this one.
					local first, last = forward and 1 or #slots, forward and #slots or 1
					at = wrap and first or last
				end
				self._index = slots[at]
				return original.select(self, self._index)
			end
		end
		List.next = stepping(original.next, true)
		List.prev = stepping(original.prev, false)

		local schedule = function()
			S.schedule()
		end
		local listener = {
			ADD = schedule,
			REMOVE = schedule,
			REORDER = schedule,
			LIST_CHANGE = schedule,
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
		S.harpoon, S.original, S.listener, S.group = harpoon, original, listener, group
		return true
	end

	-- The last Pi gone: its items out of the list, and harpoon as it was.
	function S.unpatch()
		package.loaded[KEY] = nil
		if not S.harpoon then
			return
		end
		if S.list then
			strip(S.list)
		end
		local List = require("harpoon.list")
		for name, fn in pairs(S.original) do
			List[name] = fn
		end
		require("harpoon.ui").select_menu_item = S.original_menu
		local listeners = S.harpoon._extensions.listeners
		for i = #listeners, 1, -1 do
			if listeners[i] == S.listener then
				table.remove(listeners, i)
			end
		end
		pcall(vim.api.nvim_del_augroup_by_id, S.group)
	end
end

local channel = remote.channel
local auto = {}
remote.nvim_harpoon = auto

-- This Pi's files: `pinned` and `tracked`, lists of { path, time }, newest first; `limits`, how
-- many of each to show (false for all); `gaps`, whether to separate groups; `skip`, whether numbers
-- count files only. Whether harpoon is there to show them in; nil if not asked, as there
-- was nothing to show.
function auto.set(state)
	S.pis[channel] = {
		notify = function(...)
			remote.notify(...)
		end,
		pinned = state.pinned,
		tracked = state.tracked,
		limits = state.limits,
		gaps = state.gaps,
		skip = state.skip,
	}
	-- Nothing to show needs no harpoon: it is not loaded for it.
	if not S.harpoon and #state.pinned == 0 and #state.tracked == 0 then
		return vim.NIL
	end
	if not S.patch() then
		return false
	end
	S.schedule()
	return true
end

-- The list as laid out now: each slot's value, its absolute path, group (user, pinned, tracked,
-- or hole), and whether this Pi gave it. Nil while harpoon is not in use.
function auto.inspect()
	if not S.harpoon then
		return vim.NIL
	end
	S.reconcile()
	local list = S.harpoon:list()
	local slots = {}
	for i = 1, list._length do
		local item = list.items[i]
		local managed = item and S.managed[item.value]
		slots[i] = {
			value = item and item.value or "",
			path = item and S.absolute(list, item.value) or "",
			group = managed and managed.group or (item and "user" or "hole"),
			mine = managed and vim.tbl_contains(managed.owners, channel) or false,
		}
	end
	return { slots = slots, pis = vim.tbl_count(S.pis), menu = S.harpoon.ui.win_id ~= nil }
end

remote.on_detach(function()
	S.pis[channel] = nil
	if next(S.pis) == nil then
		S.unpatch()
	else
		S.schedule()
	end
end)
