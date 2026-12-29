#!/bin/sh

# shellcheck disable=SC3045
ulimit -n 4096 2>/dev/null || true

# To allow for some customization across workspaces
profile_workspace_only_env="$HOME/.envrc"
if [ -f "$profile_workspace_only_env" ]; then
  # shellcheck source=/dev/null
  . "$profile_workspace_only_env"
fi

# Set custom gopath because I prefer it to be a hidden folder
export GOPATH="$HOME/.go"

profile_rust_env_file="$HOME/.cargo/env"
if [ -f "$profile_rust_env_file" ]; then
  # shellcheck source=/dev/null
  . "$profile_rust_env_file"
fi

_profile_prepend_path() {
  if [ -n "$1" ]; then
    PATH=":$PATH:"
    while :; do
      case "$PATH" in
        *":$1:"*) PATH="${PATH%%":$1:"*}:${PATH#*":$1:"}" ;;
        *) break ;;
      esac
    done
    PATH="${PATH#:}"
    PATH="${PATH%:}"
    PATH="$1${PATH:+:$PATH}"
  fi
}

_profile_append_path() {
  if [ -n "$1" ]; then
    case ":$PATH:" in
      *":$1:"*) ;;
      *) PATH="$PATH:$1" ;;
    esac
  fi
}

# Prepend in reverse priority order so personal binaries (~/.bin) win.
# Global NPM packages: https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally
_profile_prepend_path "/opt/bin"
_profile_prepend_path "$HOME/.cargo/bin"
_profile_prepend_path "$GOPATH/bin"
if [ -d "$HOME/.local/share/mise/shims" ]; then
  _profile_prepend_path "$HOME/.local/share/mise/shims"
fi
_profile_prepend_path "$HOME/.local/bin"
_profile_prepend_path "$HOME/.npm-global/bin"
_profile_prepend_path "$HOME/.bun/bin"
_profile_prepend_path "$HOME/.bin"
_profile_append_path "$HOME/.config/emacs/bin"
export PATH
unset -f _profile_prepend_path _profile_append_path

# Prefer the context-aware launcher, then Neovim. Vim is the fallback for
# machines where Neovim is not available yet.
if [ -x "$HOME/.bin/context-editor" ]; then
  export VISUAL="$HOME/.bin/context-editor"
elif command -v nvim >/dev/null 2>&1; then
  export VISUAL=nvim
else
  export VISUAL=vim
fi
export EDITOR="$VISUAL"
export SYSTEMD_EDITOR="$EDITOR"

vim() {
  if command -v nvim >/dev/null 2>&1; then
    command nvim "$@"
  else
    command vim "$@"
  fi
}

# https://wiki.archlinux.org/index.php/Environment_variables#Default_programs
if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ] && [ "$(uname)" != "Darwin" ] && command -v w3m >/dev/null 2>&1; then
  export BROWSER=w3m
fi

# If we haven't set the shell yet, use bash
if [ -z "$SHELL" ]; then
  export SHELL=/bin/bash
fi

if [ -f /usr/bin/virtualenvwrapper_lazy.sh ]; then
  # https://wiki.archlinux.org/index.php/Python/Virtual_environment#virtualenvwrapper
  export WORKON_HOME="$HOME/.virtualenvs"
  # shellcheck source=/dev/null
  . /usr/bin/virtualenvwrapper_lazy.sh
elif [ -f /opt/homebrew/bin/virtualenvwrapper_lazy.sh ]; then
  export WORKON_HOME="$HOME/.virtualenvs"
  export VIRTUALENVWRAPPER_PYTHON=/opt/homebrew/bin/python3
  # shellcheck source=/dev/null
  . /opt/homebrew/bin/virtualenvwrapper_lazy.sh
fi

# Don't timeout in terminal multiplexers or graphical sessions
if [ "${TERM#screen}" = "$TERM" ] && [ -z "${TMUX:-}" ] && [ -z "${HC_TERMINAL_ID:-}" ] && [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ] && [ "$(uname)" != "Darwin" ]; then
  # Automatically logout inactive consoles after 10 min: https://wiki.archlinux.org/index.php/Security#Automatic_logout
  # Applies to SSH sessions as well, but unintended for terminal emulation where DISPLAY/WAYLAND_DISPLAY is set
  profile_ten_minutes="$((60 * 10))"
  export TMOUT="$profile_ten_minutes"
else
  unset TMOUT
fi

# https://unix.stackexchange.com/a/94508
profile_dircolors="$HOME/.dircolors"
if [ -f "$profile_dircolors" ] && command -v dircolors >/dev/null 2>&1; then
  eval "$(dircolors "$profile_dircolors")"
  export LS_COLORS="${LS_COLORS:+$LS_COLORS:}ow=01;31:tw=01;33"
elif command -v eza >/dev/null 2>&1; then
  export LS_COLORS="${LS_COLORS:+$LS_COLORS:}ow=01;31:tw=01;33"
elif [ "$(uname)" = "Darwin" ]; then
  export LSCOLORS="exfxcxdxbxegedabagxxxx"
fi

if [ -x "$(command -v bat)" ]; then
  alias cat='bat --theme=ansi'
fi

if [ -x "$(command -v kubecolor)" ]; then
  alias kubectl='kubecolor'
fi
alias k='kubectl'

unset profile_workspace_only_env profile_rust_env_file profile_ten_minutes \
  profile_dircolors
