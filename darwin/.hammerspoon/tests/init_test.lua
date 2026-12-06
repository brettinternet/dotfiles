local initPath = (arg[0]:match("(.*/)") or "") .. "../init.lua"
local installed = false
local starts, loaded, reloads = 0, false, 0
local watcherCallback = nil
local function noop() end
local prefix = { bind = noop }
local stub = {
  start = function()
    return {}
  end,
}
local environment = setmetatable({
  hs = {
    ipc = { cliInstall = noop },
    reload = function()
      reloads = reloads + 1
    end,
    hotkey = { modal = {
      new = function()
        return prefix
      end,
    }, bind = noop },
    fs = {
      attributes = function(path)
        assert(path == "/Library/Application Support/local.lid-awake")
        return installed and {} or nil
      end,
    },
    pathwatcher = {
      new = function(_path, callback)
        watcherCallback = callback
        return stub
      end,
    },
    alert = {
      show = function()
        loaded = true
      end,
    },
  },
  require = function(name)
    if name == "lid_awake" then
      assert(installed, "module 'lid_awake' not found on an unconfigured desktop")
      return {
        start = function()
          starts = starts + 1
        end,
      }
    end
    return stub
  end,
}, { __index = _G })

local init = assert(loadfile(initPath, "t", environment))
init()
assert(loaded and starts == 0, "Desktop startup must finish without the optional module")
assert(environment.configWatcher ~= nil, "Config pathwatcher must be retained against GC")
watcherCallback({ "/Users/test/.dotfiles/darwin/.hammerspoon/tests/init_test.lua" })
assert(reloads == 0, "Editing test files must not reload Hammerspoon")
watcherCallback({ "/Users/test/.dotfiles/darwin/.hammerspoon/init.lua" })
assert(reloads == 1, "Editing config files must reload Hammerspoon")
installed, loaded = true, false
init()
assert(loaded and starts == 1, "Opted-in machines must still start lid-awake")
print("init tests passed")
