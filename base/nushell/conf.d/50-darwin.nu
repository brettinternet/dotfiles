if $nu.os-info.name == "macos" {
    $env.DEV_DIR = ($env.HOME | path join "dev")
    $env.PERSONAL_DIR = ($env.MY_PROJECTS? | default ($env.DEV_DIR | path join "me"))
}

alias c = code .
def --env dev [] { cd $env.DEV_DIR }
def --env me [] { cd $env.PERSONAL_DIR }
def --env sandbox [] { cd ($env.DEV_DIR | path join "sandbox") }
def --env work [] { cd ($env.DEV_DIR | path join "work") }
def --env ai [] { cd ($env.PERSONAL_DIR | path join "ai") }
def --wrapped claude [...rest] { ^claude --ide ...$rest }

def flush_dns [] {
    ^sudo dscacheutil -flushcache
    ^sudo killall -HUP mDNSResponder
}

def mix_test [file_match?: string] {
    if $file_match == null {
        print "No file match provided, running all tests."
        ^mix test
        return
    }

    let named_files = (
        ^find lib test -type f -iname $"*($file_match)*_test.exs"
        | lines
    )
    let all_test_files = (
        glob "lib/**/*_test.exs"
        | append (glob "test/**/*_test.exs")
    )
    let matching_lines = (
        if ($all_test_files | is-empty) {
            []
        } else {
            ^rg $"(test\\s|describe\\s).*($file_match)" ...$all_test_files --vimgrep -s
            | lines
        }
    )
    let named_file_lines = (
        $named_files
        | each {|file| ^rg 'test\s' --vimgrep -s $file | lines }
        | flatten
    )
    let locations = (
        $named_file_lines
        | append $matching_lines
        | parse --regex '^(?<file>.*?):(?<line>\d+):'
        | each {|match| $"($match.file):($match.line)" }
        | uniq
    )

    ^mix test ...$locations
}

def mix_test_watch [] {
    ^fswatch lib test | ^mix test --listen-on-stdin --stale
}
