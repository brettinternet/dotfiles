-- A better push to talk / toggle mute
local muteAlertId = nil

local function clearMuteAlert()
  if muteAlertId then
    hs.alert.closeSpecific(muteAlertId)
    muteAlertId = nil
  end
end

local function setMute(mute)
  local audio = hs.audiodevice.defaultInputDevice()
  if not audio then
    return false
  end
  audio:setInputMuted(mute)
  return true
end

local function getMuteState()
  local audio = hs.audiodevice.defaultInputDevice()
  if not audio then
    return nil
  end
  return audio:inputMuted()
end

local holdingToTalk = false
local function pushToTalk()
  holdingToTalk = true
  local muted = getMuteState()
  if muted then
    clearMuteAlert()
    muteAlertId = hs.alert.show("🎤 Microphone on", true)
    setMute(false)
  end
end

local function toggleMute()
  local muted = getMuteState()
  if muted == nil then
    return
  end
  setMute(not muted)
end

local function toggleMuteOrPTT()
  local muted = getMuteState()
  if muted == nil then
    return
  end
  local muting = not muted
  if holdingToTalk then
    holdingToTalk = false
    setMute(true)
    muting = true
  else
    setMute(muting)
  end
  clearMuteAlert()
  if muting then
    muteAlertId = hs.alert.show("📵 Microphone muted")
  else
    muteAlertId = hs.alert.show("🎤 Microphone on")
  end
end

-- hs.hotkey.bind({"cmd", "shift"}, "a", nil, toggleMuteOrPTT, pushToTalk)
hs.hotkey.bind(nil, "f18", nil, toggleMute)
