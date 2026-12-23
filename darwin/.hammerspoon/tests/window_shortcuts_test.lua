local module_path = (arg[0]:match("(.*/)") or "") .. "../?.lua"
package.path = module_path .. ";" .. package.path

local callback
local enabled = true
local present = true
local selections = {}
local pid = 1234
local bundleID = "org.chromium.Chromium"
local app = {
  pid = function()
    return pid
  end,
  bundleID = function()
    return bundleID
  end,
  findMenuItem = function(_, path)
    assert(pid ~= -1 or bundleID ~= "org.chromium.Chromium", "invalid Chromium must bypass menu lookup")
    assert(path[1] == "Window")
    return present and { enabled = enabled } or nil
  end,
  selectMenuItem = function(_, path)
    selections[#selections + 1] = table.concat(path, ">")
    return true
  end,
}
local frontmost = app
_G.hs = {
  plist = { read = function() end },
  keycodes = {
    map = {
      f = 3,
      c = 8,
      left = 123,
      right = 124,
      up = 126,
      down = 125,
      home = 115,
      ["end"] = 119,
      pageup = 116,
      pagedown = 121,
      r = 15,
    },
  },
  application = {
    frontmostApplication = function()
      return frontmost
    end,
  },
  eventtap = {
    event = {
      types = { keyDown = 10, keyUp = 11 },
      properties = { keyboardEventAutorepeat = 8 },
    },
    new = function(types, handler)
      assert(types[1] == 10 and types[2] == 11)
      callback = handler
      return {
        start = function(self)
          return self
        end,
      }
    end,
  },
}
require("window_shortcuts").start()

local function send(key, flags, eventType, repeated)
  return callback({
    getKeyCode = function()
      return hs.keycodes.map[key] or 0
    end,
    getFlags = function()
      return flags or { fn = true, ctrl = true }
    end,
    getType = function()
      return eventType or 10
    end,
    getProperty = function()
      return repeated or 0
    end,
  })
end

for _, key in ipairs({ "f", "c", "r", "left", "right", "up", "down" }) do
  assert(send(key), "window shortcut chord must be consumed")
end
assert(
  table.concat(selections, ",")
    == "Window>Fill,Window>Center,Window>Move & Resize>Return to Previous Size,Window>Move & Resize>Left,Window>Move & Resize>Right,Window>Move & Resize>Top,Window>Move & Resize>Bottom"
)
assert(send("f", nil, 11), "key release must be consumed")
assert(send("f", nil, 10, 1), "autorepeat must be consumed")
assert(send("up", nil, 11), "key release must be consumed")
assert(send("up", nil, 10, 1), "autorepeat must be consumed")
assert(#selections == 7, "release and repeat must not reapply window shortcuts")

for _, key in ipairs({ "f", "c", "r", "up" }) do
  for _, flags in ipairs({
    {},
    { ctrl = true },
    { fn = true },
    { fn = true, ctrl = true, shift = true },
    { fn = true, ctrl = true, alt = true },
    { fn = true, ctrl = true, cmd = true },
  }) do
    assert(not send(key, flags), "unrelated modifier combinations must pass through")
  end
end
for _, key in ipairs({ "home", "end", "pageup", "pagedown" }) do
  assert(send(key), "translated Fn-arrow must be consumed")
  assert(send(key, nil, 11), "translated key release must be consumed")
  assert(send(key, nil, 10, 1), "translated autorepeat must be consumed")
  assert(not send(key, { ctrl = true }), "ordinary Ctrl-navigation must pass through")
  assert(not send(key, { fn = true }), "ordinary Fn-navigation must pass through")
end
assert(
  table.concat(selections, ",")
    == "Window>Fill,Window>Center,Window>Move & Resize>Return to Previous Size,Window>Move & Resize>Left,Window>Move & Resize>Right,Window>Move & Resize>Top,Window>Move & Resize>Bottom,Window>Move & Resize>Left,Window>Move & Resize>Right,Window>Move & Resize>Top,Window>Move & Resize>Bottom"
)
assert(not send("x"), "unrelated keys must pass through")
enabled = false
assert(send("f"), "disabled fill must be consumed")
assert(send("c"), "disabled center must be consumed")
assert(send("r"), "unavailable restore must be consumed")
assert(send("up"), "disabled tiling must be consumed")
present = false
assert(send("f"), "missing fill must be consumed")
assert(send("down"), "missing tiling must be consumed")
pid = -1
for _, key in ipairs({ "f", "c", "r", "left", "right", "up", "down", "home", "end", "pageup", "pagedown" }) do
  assert(not send(key), "invalid Chromium application must pass through")
  assert(not send(key, nil, 11), "invalid Chromium key release must pass through")
  assert(not send(key, nil, 10, 1), "invalid Chromium autorepeat must pass through")
end
bundleID = "dev.herdr.app"
assert(send("f"), "Chromium exception must not change other applications")
bundleID = "org.chromium.Chromium"
pid = 1234
assert(send("up"), "valid Chromium must still suppress unavailable tiling")
frontmost = nil
assert(send("left"), "missing application must be handled")
assert(#selections == 11, "unavailable commands must not be selected")
print("window_shortcuts tests passed")
