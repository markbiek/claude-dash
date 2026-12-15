# claude-dash

A dashboard for Claude Code usage limits and live sessions, built to run in a
[Rex](https://www.superlogical.com/rex) terminal.

<img width="1485" height="640" alt="image" src="https://github.com/user-attachments/assets/2daf4583-0810-4772-8515-becbc759c70b" />


## Commands

    claude-dash              # the TUI
    claude-dash --once       # print one frame and exit
    claude-dash --json       # print one snapshot and exit
    claude-dash --focus PID  # show a session's Rex tab and focus its pane
    claude-dash --watch      # the usage-alert daemon

## Keys

    j / k    move the selection
    Tab      expand or collapse the idle list
    Enter    focus the selected session
    click    select that session; an idle one expands to show the end of
             Claude's last reply
    double-click  focus that session
    r        refetch the usage limits
    q        quit

Mouse reporting is on only while the TUI runs, and only in its own pane.
Plain click-drag does not select text there; shift-drag still does.

## Develop

    bun run test
    bun run typecheck
    bun run build     # writes dist/claude-dash

## Install

### The binary

The Dock control and the launchd job both point at `~/bin/claude-dash`, so a
rebuild only takes effect once it is copied there:

    mkdir -p ~/bin
    bun run build
    install -m 755 dist/claude-dash ~/bin/claude-dash

Use `install`, not `cp`. `cp` writes into the destination file in place. If the
old binary is still running, macOS invalidates the new image and sends SIGKILL
on every exec, so the dashboard dies at startup with `killed` and no output.
`install` unlinks the destination first, which avoids this.

### The watch daemon

`claude-dash --watch` sends an alert when a usage limit crosses 50, 80 or 95
percent. It also refreshes the idle-session summaries and pull request cache.
It sends no alert when a session waits on you: Claude Code reports its status
to Rex, and Rex raises that alert itself.

The alert goes to the command in `CLAUDE_DASH_NOTIFY`. It runs under bash with
the alert text as `$1`, for example `. ~/my-notify.sh && send_message "$1"`.
With the variable unset, the daemon sends nothing. Set it in the plist's
`EnvironmentVariables`.

Run it under launchd:

    sed "s|/Users/example|$HOME|g" install/com.markbiek.claude-dash-watch.plist \
      > ~/Library/LaunchAgents/com.markbiek.claude-dash-watch.plist
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.markbiek.claude-dash-watch.plist

The plist uses `/Users/example` as a stand-in for your home directory, because
launchd does not expand `$HOME` or `~`. The `sed` fills it in.

It logs to `~/.cache/claude-dash/watch.log` and `watch.err`. Both stay empty
when it is healthy.

The daemon also fills two caches that the dashboard reads:

- `~/.cache/claude-dash/summaries/` holds one summary for each idle session:
  needs you, done, or parked, with the topic, the next step and what you must
  do. A headless `claude -p --model haiku` writes it when a session goes idle
  with new conversation. That call needs `claude` on the job's `PATH`.
- `~/.cache/claude-dash/prs/` holds the pull request for each worktree branch:
  number, checks and review state. `gh pr list` refreshes it every three
  minutes. If a git host is reachable only through a proxy, add
  `CLAUDE_DASH_GH_PROXY` to the plist's `EnvironmentVariables`. The daemon
  sets it as `HTTPS_PROXY` for every `gh` call.

### The cmux Dock

Dock is a beta feature in cmux and is off by default. Until it is on, every
Dock command fails with `Dock placement is disabled` or
`Right sidebar mode 'dock' is not available`. Turn it on in
Settings > Beta Features > Dock, or from a shell:

    defaults write com.cmuxterm.app "rightSidebar.beta.dock.enabled" -bool true

It takes effect at once. No restart or `cmux reload-config` is needed.

Then give the Dock a control that runs the dashboard. Back up
`~/.config/cmux/dock.json` before touching it, then add the object from
`install/dock-control.json` to its `controls` array by hand, with
`/Users/example` replaced by your home directory:

    cp ~/.config/cmux/dock.json ~/.config/cmux/dock.json.bak-$(date +%Y%m%d-%H%M%S)

If there is no `dock.json` yet, wrap the object yourself:

    {
      "controls": [
        { "id": "claude-dash", "title": "Claude", "command": "/Users/example/bin/claude-dash", "height": 420 }
      ]
    }

A malformed `dock.json` takes out the Dock, so the backup is the way back.

`dock.json` only seeds an empty Dock. Once cmux has saved a Dock layout it
restores that snapshot on every launch and ignores the file, so if a plain
terminal is already in the Dock, run the dashboard in it or close it first:

    cmux right-sidebar dock
    cmux tree | grep dock
