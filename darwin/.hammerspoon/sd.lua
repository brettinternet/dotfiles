local loaded, streamdeck = pcall(require, "streamdeck")
if not loaded then
  print("Stream Deck integration unavailable")
  return
end

local caffeine = require("caffeine")
local actionCatalog = require("streamdeck.actions")

-- Keep local actions whose behavior intentionally differs from the catalog.
local applicationAction = require("application")
local actions = {
  (require("caffeinate")),
  (require("idlesim_action")),
  applicationAction,
}

local refreshGeneration = 0

local function refreshAll()
  refreshGeneration = refreshGeneration + 1
  for _, action in ipairs(actions) do
    streamdeck.refresh(action.id)
  end
end

for _, action in ipairs(actions) do
  local press = action.press
  action.press = function(context)
    local generation = refreshGeneration
    press(context)
    if generation == refreshGeneration then
      refreshAll()
    end
  end
  streamdeck.register(action)
end

caffeine.subscribe(refreshAll)
require("idlesim").subscribe(refreshAll)
local relevantApplicationEvents = {
  [hs.application.watcher.activated] = true,
  [hs.application.watcher.deactivated] = true,
  [hs.application.watcher.hidden] = true,
  [hs.application.watcher.unhidden] = true,
  [hs.application.watcher.launched] = true,
  [hs.application.watcher.terminated] = true,
}

local applicationRefreshTimer = nil
local function scheduleApplicationRefresh()
  if applicationRefreshTimer then
    return
  end
  applicationRefreshTimer = hs.timer.doAfter(0, function()
    applicationRefreshTimer = nil
    streamdeck.refresh(applicationAction.id)
  end)
end

local applicationWatcher = hs.application.watcher.new(function(_name, event, _application)
  if relevantApplicationEvents[event] then
    scheduleApplicationRefresh()
  end
end)
applicationWatcher:start()

actionCatalog.registerAll(streamdeck)
actionCatalog.register(streamdeck, { "command" })
streamdeck.start()

-- Return watchers so package.loaded.sd keeps them alive across Lua GC.
return {
  applicationWatcher = applicationWatcher,
}
