# zsh reads only this file for non-interactive commands such as `ssh host cmd`.
# Daemons started that way (an auto-started herdr-core server)
# otherwise get sshd's bare PATH, macOS's system python3, and the POSIX locale
# (breaking multibyte prompt width calculation in zsh/zle). Interactive shells
# still configure PATH in .profile/.zshrc; mise activate takes precedence there.
if [[ -z "$LANG" && -z "$LC_ALL" ]]; then
  export LANG=en_US.UTF-8
fi

# zinit installs the mise binary where only interactive shells would find it.
for _zshenv_dir in "$HOME/.zinit/plugins/mise/mise/bin" "$HOME/.local/share/mise/shims" "$HOME/.local/bin" "$HOME/.bin"; do
  if [[ -d "$_zshenv_dir" && ":$PATH:" != *":$_zshenv_dir:"* ]]; then
    export PATH="$_zshenv_dir:$PATH"
  fi
done
unset _zshenv_dir
