#!/bin/bash

# Source: https://github.com/ohmyzsh/ohmyzsh/blob/c52e646bb7b109e15f6dc4047b29ca8c8e029433/lib/functions.zsh
function shell_stats {
  fc -l 1 \
    | awk '{ CMD[$2]++; count++; } END { for (a in CMD) print CMD[a] " " CMD[a]*100/count "% " a }' \
    | grep -v "./" | sort -nr | head -20 | column -c3 -s " " -t | nl
}

function disk_ids {
  find /dev/disk/by-id/ -type l -print0 | xargs -0 -I{} ls -l {} | grep -v -E '[0-9]$' | sort -k11 | cut -d' ' -f9,10,11,12
}

# Print console colors
function palette {
  local n
  for n in $(seq 0 255); do
    printf '\033[38;5;%dm%03d\033[0m ' "$n" "$n"
    if (( (n + 1) % 16 == 0 )); then
      printf '\n'
    fi
  done
}

# Moving around
alias home='cd ~'
alias ..='cd ../'
alias ...='cd ../../'
alias ....='cd ../../../'
alias cdb='cd -'
alias cls='clear;ls'
alias :q='exit'

# "up 6" to "cd ../../../../../.."
function up {
  if [[ "$#" -lt 1 ]] ; then
    cd .. || return
  elif [[ ! "$1" =~ ^[1-9][0-9]*$ ]]; then
    printf 'up: levels must be a positive integer\n' >&2
    return 1
  else
    local CDSTR=""
    local i
    for ((i=0; i<$1; i++))
    do
      CDSTR="../$CDSTR"
    done
    cd "$CDSTR" || return
  fi
}

# https://wiki.archlinux.org/index.php/Sudo#Passing_aliases
alias sudo="sudo "

# Directories
alias dotfiles='cd ~/.dotfiles'

# ls is selected after Zinit installs the platform-appropriate eza binary.
alias ll='ls -lhF'
alias lla='ls -lhAF'
alias la='ls -AF'
alias lsa='la'
alias lsg='lla | grep'

# PS
alias psa="ps aux"
alias psg="ps aux | grep -v grep | grep"
alias ka9='killall -9'
alias k9='kill -9'

# Show human friendly numbers and colors
alias df='df -h'
alias du='du -h -d 2'

alias grep='grep --color=auto'

# Common shell functions
function title {
  printf '\033]0;%s\007' "${1-}"
}

alias less='less -R'
alias tf='tail -f'
alias l='less'
alias lh='ls -alt | head' # see the last modified files

# Editors
alias e='emacs'
alias vi='vim'
alias v='vim'

# Zippin
alias gz='tar -zcvf'

# Tools
alias ta='tmux attach -t'
alias tad='tmux attach -d -t'
alias ts='tmux new-session -s'
alias tl='tmux list-sessions'
alias tksv='tmux kill-server'
alias tkss='tmux kill-session -t'

alias ce="context-editor"
alias lg="lazygit"
