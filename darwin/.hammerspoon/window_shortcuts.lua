local browser = require("browser").bundleID
local M = {}

function M.start()
  local function moveAndResize(item)
    return { "Window", "Move & Resize", item }
  end
  local commands = {
    [hs.keycodes.map.f] = { "Window", "Fill" },
    [hs.keycodes.map.c] = { "Window", "Center" },
    [hs.keycodes.map.r] = moveAndResize("Return to Previous Size"),
    [hs.keycodes.map.left] = moveAndResize("Left"),
    [hs.keycodes.map.right] = moveAndResize("Right"),
    [hs.keycodes.map.up] = moveAndResize("Top"),
    [hs.keycodes.map.down] = moveAndResize("Bottom"),
    -- macOS can translate Fn-arrows before the event reaches Hammerspoon.
    [hs.keycodes.map.home] = moveAndResize("Left"),
    [hs.keycodes.map["end"]] = moveAndResize("Right"),
    [hs.keycodes.map.pageup] = moveAndResize("Top"),
    [hs.keycodes.map.pagedown] = moveAndResize("Bottom"),
  }

  return hs.eventtap
    .new({ hs.eventtap.event.types.keyDown, hs.eventtap.event.types.keyUp }, function(event)
      local flags = event:getFlags()
      local path = commands[event:getKeyCode()]
      if not path or not flags.fn or not flags.ctrl or flags.cmd or flags.alt or flags.shift then
        return false
      end

      local app = hs.application.frontmostApplication()
      -- Shell-launched browser profiles can have an invalid application PID.
      -- Their menus are inaccessible to Hammerspoon; leave native input intact.
      if app and app:bundleID() == browser and app:pid() == -1 then
        return false
      end
      local menuItem = app and app:findMenuItem(path)

      -- Invoke the native command ourselves so apps cannot reinterpret the chord.
      if
        event:getType() == hs.eventtap.event.types.keyDown
        and event:getProperty(hs.eventtap.event.properties.keyboardEventAutorepeat) == 0
        and menuItem
        and menuItem.enabled
      then
        app:selectMenuItem(path)
      end
      return true
    end)
    :start()
end

return M
