#!/bin/bash

alias hct='hc-tui'

_herdr_sudo() {
  if [ -n "${HC_TERMINAL_ID:-}" ] && [ -z "${BUSY_ACTIVE:-}" ] && command -v busy >/dev/null 2>&1; then
    local arg target="" skip_next=0
    for arg in "$@"; do
      if [ "$skip_next" -eq 1 ]; then
        skip_next=0
        continue
      fi
      case "$arg" in
        --)
          skip_next=2
          continue
          ;;
        -C | -D | -R | -T | -U | -g | -h | -p | -r | -t | -u)
          [ "$skip_next" -eq 2 ] && { target="$arg"; break; }
          skip_next=1
          continue
          ;;
        -*)
          [ "$skip_next" -eq 2 ] && { target="$arg"; break; }
          continue
          ;;
        *=*)
          [ "$skip_next" -eq 2 ] && { target="$arg"; break; }
          continue
          ;;
        *)
          target="$arg"
          break
          ;;
      esac
    done

    case "${target##*/}" in
      pacman | pacman-key | apt | apt-get | dnf | yum | zypper | apk | xbps-install | emerge | reflector | nixos-rebuild | systemctl | docker | podman)
        busy sudo "$@"
        return $?
        ;;
    esac
  fi

  command sudo "$@"
}

alias sudo='_herdr_sudo '
