-- Todo: modify https://github.com/dbalatero/SkyRocket.spoon

hs.ipc.cliInstall()

-- Print helper
function dump(o)
  if type(o) == "table" then
    local s = "{ "
    for k, v in pairs(o) do
      local key = k
      if type(key) ~= "number" then
        key = '"' .. key .. '"'
      end
      s = s .. "[" .. key .. "] = " .. dump(v) .. ","
    end
    return s .. "} "
  else
    return tostring(o)
  end
end

-- Prefix modal for app/system commands

local prefix = hs.hotkey.modal.new("cmd", ";")
prefix:bind("", "escape", function()
  prefix:exit()
end)

local commandModeAlert = nil

function prefix:entered()
  commandModeAlert = hs.alert.show("Command mode", true)
end

function prefix:exited()
  if commandModeAlert then
    hs.alert.closeSpecific(commandModeAlert)
    commandModeAlert = nil
  end
end

local function prefixFn(fn)
  return function()
    fn()
    prefix:exit()
  end
end
local focusIndicator = require("focus_indicator")
local launchApplication = require("launch_application")

local function getNextVisibleWindow(application, currentWindow)
  local windows = {}
  for _, window in ipairs(application:visibleWindows()) do
    local windowID = window:id()
    if windowID and window:isStandard() then
      table.insert(windows, { id = windowID, window = window })
    end
  end
  table.sort(windows, function(left, right)
    return left.id < right.id
  end)

  if #windows < 2 then
    return nil
  end

  local currentWindowID = currentWindow and currentWindow:id()
  for index, entry in ipairs(windows) do
    if entry.id == currentWindowID then
      return windows[index % #windows + 1].window
    end
  end

  return windows[1].window
end

local function getLaunchOrFocusFn(bundleIDs)
  if type(bundleIDs) == "string" then
    bundleIDs = { bundleIDs }
  end

  return function()
    local currentApp = hs.application.frontmostApplication()
    local currentBundleID = currentApp and currentApp:bundleID()
    local alreadyFocused = false
    for _, bundleID in ipairs(bundleIDs) do
      if currentBundleID == bundleID and not currentApp:isHidden() then
        alreadyFocused = true
        break
      end
    end

    if not alreadyFocused then
      for _, bundleID in ipairs(bundleIDs) do
        if launchApplication(bundleID) then
          break
        end
      end
    end

    local currentWindow = hs.window.focusedWindow()
    if alreadyFocused then
      local nextWindow = getNextVisibleWindow(currentApp, currentWindow)
      if nextWindow then
        nextWindow:focus()
        currentWindow = nextWindow
        focusIndicator.show(currentWindow, currentApp:name())
      else
        focusIndicator.show(currentWindow, currentApp:name())
      end
    end

    if currentWindow then
      local currentFrame = currentWindow:frame()
      hs.mouse.absolutePosition(
        hs.geometry.point(currentFrame.x + currentFrame.w / 2, currentFrame.y + currentFrame.h / 2)
      )
    end
  end
end

local lastApp = nil
function getLaunchFocusOrHideAndSwitchBackFn(bundleid, kill)
  kill = kill or false
  return function()
    local currentApp = hs.application.frontmostApplication()
    if currentApp and (currentApp:bundleID() == bundleid) and not currentApp:isHidden() then
      if kill then
        currentApp:kill()
      else
        currentApp:hide()
      end
      if lastApp and lastApp.activate and currentApp ~= lastApp then
        lastApp:activate(true)
      end
    else
      launchApplication(bundleid)
      lastApp = currentApp
    end

    -- Center mouse on Window after focus or switch occurs
    local currentWindow = hs.window.focusedWindow()
    if currentWindow then
      local currentFrame = currentWindow:frame()
      local cfx = currentFrame.x + (currentFrame.w / 2)
      local cfy = currentFrame.y + (currentFrame.h / 2)
      local cfp = hs.geometry.point(cfx, cfy)
      hs.mouse.absolutePosition(cfp)
    end
  end
end

local browserBundleIDs = { "org.chromium.Chromium", "com.google.Chrome", "com.apple.Safari" }

-- Applications
prefix:bind("", ";", prefixFn(getLaunchOrFocusFn("com.mitchellh.ghostty")))
prefix:bind("shift", ";", prefixFn(getLaunchOrFocusFn("dev.herdr.app")))
prefix:bind("", "J", prefixFn(getLaunchOrFocusFn(require("browser").bundleID)))
prefix:bind("shift", "J", prefixFn(getLaunchOrFocusFn("com.apple.Safari")))
prefix:bind("", "H", prefixFn(getLaunchOrFocusFn("com.apple.finder")))
prefix:bind("", "K", prefixFn(getLaunchOrFocusFn("com.tinyspeck.slackmacgap")))
prefix:bind("", "T", prefixFn(getLaunchOrFocusFn("com.microsoft.teams2")))
prefix:bind("", "L", prefixFn(getLaunchOrFocusFn("com.hnc.Discord")))
prefix:bind("", "C", prefixFn(getLaunchFocusOrHideAndSwitchBackFn("com.microsoft.VSCode")))
prefix:bind("", "G", prefixFn(getLaunchFocusOrHideAndSwitchBackFn("com.github.GitHubClient")))
prefix:bind("", "S", prefixFn(getLaunchFocusOrHideAndSwitchBackFn("com.spotify.client")))
prefix:bind("", "M", prefixFn(getLaunchFocusOrHideAndSwitchBackFn("com.apple.MobileSMS")))
prefix:bind("", "P", prefixFn(getLaunchFocusOrHideAndSwitchBackFn("us.zoom.xos")))
prefix:bind("", "O", prefixFn(getLaunchFocusOrHideAndSwitchBackFn("com.obsproject.obs-studio")))

-- System
prefix:bind("cmd", "R", prefixFn(hs.reload))
prefix:bind({ "cmd", "shift" }, "R", prefixFn(hs.relaunch))
prefix:bind(
  "cmd",
  "U",
  prefixFn(function()
    hs.caffeinate.lockScreen()
  end)
)
-- prefix:bind(
--   "cmd",
--   "Y",
--   prefixFn(function()
--     hs.caffeinate.systemSleep()
--   end)
-- )
local caffeine = require("caffeine").start()
-- The helper installation is the machine-local opt-in, including loading its module.
if hs.fs.attributes("/Library/Application Support/local.lid-awake") then
  require("lid_awake").start()
end
prefix:bind("cmd", "K", prefixFn(caffeine.toggle))
prefix:bind(
  "cmd",
  "J",
  prefixFn(function()
    local systemIdlePrevention = caffeine.toggleSystemIdle() and "enabled" or "disabled"
    local displayIdlePrevention = caffeine.isEnabled() and "enabled" or "disabled"
    hs.alert.show(
      "System-idle prevention: " .. systemIdlePrevention .. "\nDisplay-idle prevention: " .. displayIdlePrevention
    )
  end)
)
local idlesim = require("idlesim")
prefix:bind(
  "cmd",
  "I",
  prefixFn(function()
    idlesim.toggle()
  end)
)
hs.shutdownCallback = function()
  idlesim.stop()
end
prefix:bind(
  "cmd",
  "C",
  prefixFn(function()
    hs.pasteboard.clearContents()
    hs.alert.show("Clipboard Cleared")
  end)
)

-- Info helpers
prefix:bind(
  "cmd",
  "B",
  prefixFn(function()
    local app = hs.application.frontmostApplication()
    local bundleID = app and app:bundleID()
    if bundleID then
      hs.pasteboard.setContents(bundleID)
      hs.alert.show("BundleID Copied")
    end
  end)
)
prefix:bind(
  "cmd",
  "D",
  prefixFn(function()
    local app = hs.application.frontmostApplication()
    local title = app and app:title()
    if title then
      hs.pasteboard.setContents(title)
      hs.alert.show("Title Copied")
    end
  end)
)
prefix:bind(
  "",
  "\\",
  prefixFn(function()
    hs.execute('/Applications/BetterDisplay.app/Contents/MacOS/BetterDisplay toggle -name="Dell AW3423DW" -connected')
  end)
)

-- Utils

-- Get around paste blockers with cmd+alt+v
hs.hotkey.bind({ "alt", "cmd", "shift" }, "V", function()
  local contents = hs.pasteboard.getContents()
  if contents then
    hs.eventtap.keyStrokes(contents)
  end
end)

-- Reserve native window shortcuts before applications can reinterpret them.
windowShortcutGuard = require("window_shortcuts").start()

-- Load all modules

require("audio")
require("media")
require("system")
require("http")
require("sd")
focusIndicator.start({
  closeFocusBundleIDs = {
    "com.apple.finder",
    "com.mitchellh.ghostty",
    "com.spotify.client",
    "com.tinyspeck.slackmacgap",
    table.unpack(browserBundleIDs),
  },
})

-- Reload config on change (keep global reference so Lua GC does not collect it)
local home = os.getenv("HOME")
configWatcher = hs.pathwatcher
  .new(home .. "/.dotfiles/darwin/.hammerspoon/", function(files)
    for _, file in ipairs(files or {}) do
      if not file:match("/tests/") then
        hs.reload()
        return
      end
    end
  end)
  :start()
hs.alert.show("Hammerspoon config loaded")
