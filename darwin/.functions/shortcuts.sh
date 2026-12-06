#!/bin/bash

# Applications
alias c="code ."

# Navigation
alias dev='cd "$HOME/dev"'
alias me='cd "${MY_PROJECTS:-$HOME/dev/me}"'
alias sandbox='cd "$HOME/dev/sandbox"'
alias work='cd "$HOME/dev/work"'
alias ai='cd "${MY_PROJECTS:-$HOME/dev/me}/ai"'

alias claude='claude --ide'

function flush_dns() {
  sudo dscacheutil -flushcache
  sudo killall -HUP mDNSResponder
}
