#!/bin/sh
# Installs LaTeX Local's one helper program (sharing on this network, your TeX installation, GitHub, AI agents, Run cells /
# Settings > This computer) on macOS for every Chrome-family browser that is present.
# Every computer that shares or joins needs it once. From the extension package double-click "Install Sharing Helper",
# or run  sh sharing-helper/install.sh   (repository: sh scripts/install-lan-helper.sh)   [--uninstall]
set -eu
NAME=com.cenker.latex_local   # the one native-messaging host name; the program serves every purpose (it picks by operation)
EXTENSION_ID=oekjjadnainlmdbgbdjokegaikafafke
SUPPORT="$HOME/Library/Application Support"
APP_DIR="$SUPPORT/LaTeX Local"
BINARY="$APP_DIR/latex-local-host"
# Before the single helper there were four programs under four host names; an update removes them (see migrate).
OLD_NAMES="com.cenker.latex_lan com.cenker.latex_agent com.cenker.latex_research"
OLD_PROGRAMS="latex-local-lan latex-local-agent latex-local-research"   # in $APP_DIR
VSCODE_MCP="$SUPPORT/Code/User/mcp.json"
FIREWALL=/usr/libexec/ApplicationFirewall/socketfilterfw
# Each browser reads native-messaging hosts from <its support folder>/NativeMessagingHosts.
BROWSERS="Google/Chrome
Google/Chrome Beta
Google/Chrome Dev
Google/Chrome Canary
Google/Chrome for Testing
Chromium
Microsoft Edge
Microsoft Edge Beta
Microsoft Edge Dev
Microsoft Edge Canary
BraveSoftware/Brave-Browser
BraveSoftware/Brave-Browser-Beta
Vivaldi
Arc/User Data"

# AI agents are set up through their own commands, so this script never edits their settings itself. Output is dropped: it may quote settings.
# newest <pattern>: the copy bundled with the agent's VS Code extension
newest() { for found in "$HOME/.vscode/extensions/"$1; do [ -x "$found" ] && last="$found"; done; printf '%s' "${last:-}"; }
find_claude() { command -v claude 2>/dev/null || newest 'anthropic.claude-code-*/resources/native-binary/claude'; }
find_codex() { command -v codex 2>/dev/null || newest 'openai.chatgpt-*/bin/*/codex'; }
find_code() { command -v code 2>/dev/null || { app="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"; if [ -x "$app" ]; then printf '%s' "$app"; fi; }; }
quiet() { "$@" >/dev/null 2>&1 </dev/null; }
remove_claude() { quiet "$1" mcp remove --scope user latex-local || ! quiet "$1" mcp get latex-local; }
remove_codex() { ! quiet "$1" mcp get latex_local || quiet "$1" mcp remove latex_local; }

if [ "${1:-}" = "--uninstall" ]; then
  # Before the helper goes: an entry that stays would point at a missing program.
  tool=$(find_claude) || true; if [ -n "$tool" ]; then remove_claude "$tool" || echo "Claude Code: could not remove latex-local; run: claude mcp remove --scope user latex-local"; fi
  tool=$(find_codex) || true; if [ -n "$tool" ]; then remove_codex "$tool" || echo "Codex: could not remove latex_local; run: codex mcp remove latex_local"; fi
  for program in "$BINARY" "$APP_DIR/latex-local-agent"; do   # the old agent program can remove the VS Code entry too
    if [ -x "$program" ]; then "$program" remove-vscode "$VSCODE_MCP" || echo "VS Code: remove \"latex-local\" with the command MCP: Open User Configuration."; break; fi
  done
  echo "$BROWSERS" | while IFS= read -r browser; do for host in $NAME $OLD_NAMES; do rm -f -- "$SUPPORT/$browser/NativeMessagingHosts/$host.json"; done; done
  if [ -x "$BINARY" ] && "$FIREWALL" --getglobalstate 2>/dev/null | grep -q enabled && "$FIREWALL" --listapps 2>/dev/null | grep -qF "$BINARY"; then   # only an entry that is there, and only if asked
    if [ -r /dev/tty ] && [ -w /dev/tty ]; then printf 'Remove the helper from the firewall list too? Your password is asked. [y/N] ' >/dev/tty; read -r answer </dev/tty || answer=n; else answer=n; fi
    case "$answer" in y|Y|yes|YES) sudo "$FIREWALL" --remove "$BINARY" >/dev/null || echo "Firewall entry not removed; run: sudo $FIREWALL --remove \"$BINARY\"" ;; esac
  fi
  rm -f -- "$BINARY" "$APP_DIR/settings.json"; for program in $OLD_PROGRAMS; do rm -f -- "$APP_DIR/$program"; done; rm -f -- "$APP_DIR/agent/"*.sock; rmdir -- "$APP_DIR/agent" 2>/dev/null || true; rmdir -- "$APP_DIR" 2>/dev/null || true
  echo "Removed the sharing helper and its browser registrations."
  exit 0
fi

[ "$(uname -s)" = Darwin ] || { echo "This installer is for macOS." >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
if [ -f "$HERE/latex-local-host" ]; then SOURCE="$HERE/latex-local-host"   # ready-built copy shipped with the extension
else
  [ -f runtime/chrome-extension/native/Cargo.toml ] || { echo "Run this from the extension's sharing-helper folder or the repository root." >&2; exit 1; }
  BUILD_DIR=$(mktemp -d); trap 'rm -rf -- "$BUILD_DIR"' EXIT
  CARGO_TARGET_DIR="$BUILD_DIR" cargo build --offline --release --quiet --manifest-path runtime/chrome-extension/native/Cargo.toml
  SOURCE="$BUILD_DIR/release/latex-local-host"
fi
mkdir -p -- "$APP_DIR"
cp -- "$SOURCE" "$BINARY.new"; chmod 755 "$BINARY.new"
xattr -d com.apple.quarantine "$BINARY.new" 2>/dev/null || true   # copied via AirDrop/ZIP: macOS would refuse to start it
mv -f -- "$BINARY.new" "$BINARY"   # an agent may be running the old copy

# Migration from the four-program helper: unregister its three other host names and remove its programs. Agent entries are
# re-pointed below; an agent that still runs the old program keeps it open until it ends.
for old in $OLD_NAMES; do
  echo "$BROWSERS" | while IFS= read -r browser; do rm -f -- "$SUPPORT/$browser/NativeMessagingHosts/$old.json"; done
done
for program in $OLD_PROGRAMS; do rm -f -- "$APP_DIR/$program"; done

count=0
for browser in $(echo "$BROWSERS" | tr ' ' '\001'); do
  browser=$(echo "$browser" | tr '\001' ' ')
  [ -d "$SUPPORT/$browser" ] || continue   # browser not installed or never opened
  mkdir -p -- "$SUPPORT/$browser/NativeMessagingHosts"
  printf '{"name":"%s","description":"LaTeX Local: sharing, your TeX installation, AI agents and Python/R on this computer","path":"%s","type":"stdio","allowed_origins":["chrome-extension://%s/"]}\n' \
    "$NAME" "$BINARY" "$EXTENSION_ID" > "$SUPPORT/$browser/NativeMessagingHosts/$NAME.json"
  chmod 644 "$SUPPORT/$browser/NativeMessagingHosts/$NAME.json"
  echo "Registered for $browser"; count=$((count + 1))
done
[ "$count" -gt 0 ] || { echo "No Chrome-family browser found. Open Chrome once, then run this again." >&2; exit 1; }

# Q2: every supported agent found here gets the latex-local entry; agents that are not installed are skipped.
if [ -f "$BINARY" ]; then
  set_up=""
  tool=$(find_claude) || true
  if [ -n "$tool" ]; then
    if remove_claude "$tool" && quiet "$tool" mcp add --scope user latex-local -- "$BINARY" mcp; then set_up="$set_up Claude Code,"; else echo "Claude Code was not set up; see INSTALL.txt."; fi
  fi
  tool=$(find_codex) || true
  if [ -n "$tool" ]; then
    if remove_codex "$tool" && quiet "$tool" mcp add latex_local -- "$BINARY" mcp; then set_up="$set_up Codex,"; else echo "Codex was not set up; see INSTALL.txt."; fi
  fi
  tool=$(find_code) || true
  if [ -n "$tool" ]; then
    [ -f "$VSCODE_MCP" ] && quiet "$BINARY" remove-vscode "$VSCODE_MCP"   # an entry from the four-program helper names a program that is gone; removing ours first keeps this repeatable
    if quiet "$tool" --add-mcp "{\"name\":\"latex-local\",\"type\":\"stdio\",\"command\":\"$BINARY\",\"args\":[\"mcp\"]}"; then set_up="$set_up VS Code,"; else echo "VS Code was not set up; see INSTALL.txt."; fi
  fi
  if [ -n "$set_up" ]; then echo "AI agents set up:${set_up%,}. They reach a project only while agent access is on for it in LaTeX Local."; else echo "No AI agent was set up."; fi
fi

# The owner's computer must accept incoming connections from the participants. The firewall is changed only when the person
# types y here; with no terminal (or any other answer) nothing is changed and macOS asks itself when sharing starts.
if "$FIREWALL" --getglobalstate 2>/dev/null | grep -q enabled; then
  echo "The macOS firewall is on. Sharing from this computer needs the helper allowed to accept connections."
  if [ -r /dev/tty ] && [ -w /dev/tty ]; then printf 'Allow it in the firewall now? Your password is asked. [y/N] ' >/dev/tty; read -r answer </dev/tty || answer=n; else answer=n; fi
  case "$answer" in
    y|Y|yes|YES)
      if sudo "$FIREWALL" --add "$BINARY" >/dev/null && sudo "$FIREWALL" --unblockapp "$BINARY" >/dev/null; then echo "Firewall: allowed."
      else echo "Firewall not changed. To allow it later: sudo $FIREWALL --add \"$BINARY\"; sudo $FIREWALL --unblockapp \"$BINARY\""; fi ;;
    *) echo "Firewall not changed. macOS will ask when you first share, or allow it later: sudo $FIREWALL --add \"$BINARY\"; sudo $FIREWALL --unblockapp \"$BINARY\"" ;;
  esac
fi
echo "Installed. Quit and reopen the browser (Cmd+Q), then use Share or Join."
