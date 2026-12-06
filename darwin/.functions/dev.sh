#!/bin/bash

# Thank you Cody
# https://github.com/cfbender/dotfiles/blob/1650ace463e7716c1a834fbf991a29ade7c1d9d4/.zshrc#L191-L204
function mix_test() {
  local file_match="${1:-}"
  if [ -z "$file_match" ]; then
    echo "No file match provided, running all tests."
    mix test
    return
  fi

  local matches
  matches=$(
    {
      find lib test -type f -iname "*${file_match}*_test.exs" -exec rg "test\s" --vimgrep -s {} \; 2>/dev/null
      rg "(test\s|describe\s).*${file_match}" -g '*_test.exs' --vimgrep -s lib test 2>/dev/null
    } | cut -d':' -f1,2 | sort -u
  )
  if [ -z "$matches" ]; then
    echo "No matching tests found for '$file_match'."
    return 1
  fi
  printf '%s\n' "$matches" | xargs mix test
}

function mix_test_watch() {
  fswatch lib test | mix test --listen-on-stdin --stale
}
