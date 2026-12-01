#!/bin/sh
# Installs the "Share on this network" helper, and the research helper for Run cells / Settings > This computer, on macOS
# for every Chrome-family browser that is present.
# Every computer that shares or joins needs it once. From the extension package double-click "Install Sharing Helper",
# or run  sh sharing-helper/install.sh   (repository: sh scripts/install-lan-helper.sh)   [--uninstall]
set -eu
NAME=com.cenker.latex_lan
TEX_NAME=com.cenker.latex_local   # stage 3: runs the TeX installation the participant chooses, for "Help compile for the group"
EXTENSION_ID=oekjjadnainlmdbgbdjokegaikafafke
SUPPORT="$HOME/Library/Application Support"
APP_DIR="$SUPPORT/LaTeX Local"
BINARY="$APP_DIR/latex-local-lan"
TEX_BINARY="$APP_DIR/latex-local-host"
RESEARCH_NAME=com.cenker.latex_research
RESEARCH="$APP_DIR/latex-local-research"
AGENT_NAME=com.cenker.latex_agent
AGENT="$APP_DIR/latex-local-agent"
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
Vivaldi"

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
  if [ -x "$AGENT" ]; then "$AGENT" remove-vscode "$VSCODE_MCP" || echo "VS Code: remove \"latex-local\" with the command MCP: Open User Configuration."; fi
  echo "$BROWSERS" | while IFS= read -r browser; do rm -f -- "$SUPPORT/$browser/NativeMessagingHosts/$NAME.json" "$SUPPORT/$browser/NativeMessagingHosts/$TEX_NAME.json" "$SUPPORT/$browser/NativeMessagingHosts/$RESEARCH_NAME.json" "$SUPPORT/$browser/NativeMessagingHosts/$AGENT_NAME.json"; done
  rm -f -- "$BINARY" "$TEX_BINARY" "$RESEARCH" "$AGENT" "$APP_DIR/settings.json"; rm -f -- "$APP_DIR/agent/"*.sock; rmdir -- "$APP_DIR/agent" 2>/dev/null || true; rmdir -- "$APP_DIR" 2>/dev/null || true
  echo "Removed the sharing helper and its browser registrations."
  exit 0
fi

[ "$(uname -s)" = Darwin ] || { echo "This installer is for macOS." >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
if [ -f "$HERE/latex-local-lan" ]; then SOURCE="$HERE/latex-local-lan"; TEX_SOURCE="$HERE/latex-local-host"; RESEARCH_SOURCE="$HERE/latex-local-research"; AGENT_SOURCE="$HERE/latex-local-agent"   # ready-built copies shipped with the extension
else
  [ -f runtime/chrome-extension/lan/Cargo.toml ] || { echo "Run this from the extension's sharing-helper folder or the repository root." >&2; exit 1; }
  BUILD_DIR=$(mktemp -d); trap 'rm -rf -- "$BUILD_DIR"' EXIT
  CARGO_TARGET_DIR="$BUILD_DIR" cargo build --offline --release --quiet --manifest-path runtime/chrome-extension/lan/Cargo.toml
  CARGO_TARGET_DIR="$BUILD_DIR" cargo build --offline --release --quiet --manifest-path runtime/chrome-extension/native/Cargo.toml
  CARGO_TARGET_DIR="$BUILD_DIR" cargo build --offline --release --quiet --manifest-path runtime/chrome-extension/research-host/Cargo.toml
  CARGO_TARGET_DIR="$BUILD_DIR" cargo build --offline --release --quiet --manifest-path runtime/chrome-extension/agent/Cargo.toml
  SOURCE="$BUILD_DIR/release/latex-local-lan"; TEX_SOURCE="$BUILD_DIR/release/latex-local-host"; RESEARCH_SOURCE="$BUILD_DIR/release/latex-local-research"; AGENT_SOURCE="$BUILD_DIR/release/latex-local-agent"
fi
mkdir -p -- "$APP_DIR"
cp -- "$SOURCE" "$BINARY"
cp -- "$TEX_SOURCE" "$TEX_BINARY"
chmod 755 "$BINARY" "$TEX_BINARY"
xattr -d com.apple.quarantine "$BINARY" "$TEX_BINARY" 2>/dev/null || true   # copied via AirDrop/ZIP: macOS would refuse to start it
if [ -f "$RESEARCH_SOURCE" ]; then cp -- "$RESEARCH_SOURCE" "$RESEARCH"; chmod 755 "$RESEARCH"; xattr -d com.apple.quarantine "$RESEARCH" 2>/dev/null || true; fi
if [ -f "$AGENT_SOURCE" ]; then cp -- "$AGENT_SOURCE" "$AGENT.new"; chmod 755 "$AGENT.new"; xattr -d com.apple.quarantine "$AGENT.new" 2>/dev/null || true; mv -f -- "$AGENT.new" "$AGENT"; fi   # an agent may be running the old one

count=0
for browser in $(echo "$BROWSERS" | tr ' ' '\001'); do
  browser=$(echo "$browser" | tr '\001' ' ')
  [ -d "$SUPPORT/$browser" ] || continue   # browser not installed or never opened
  mkdir -p -- "$SUPPORT/$browser/NativeMessagingHosts"
  printf '{"name":"%s","description":"LaTeX Local: Share on this network","path":"%s","type":"stdio","allowed_origins":["chrome-extension://%s/"]}\n' \
    "$NAME" "$BINARY" "$EXTENSION_ID" > "$SUPPORT/$browser/NativeMessagingHosts/$NAME.json"
  printf '{"name":"%s","description":"LaTeX Local: your chosen TeX installation","path":"%s","type":"stdio","allowed_origins":["chrome-extension://%s/"]}\n' \
    "$TEX_NAME" "$TEX_BINARY" "$EXTENSION_ID" > "$SUPPORT/$browser/NativeMessagingHosts/$TEX_NAME.json"
  chmod 644 "$SUPPORT/$browser/NativeMessagingHosts/$NAME.json" "$SUPPORT/$browser/NativeMessagingHosts/$TEX_NAME.json"
  if [ -f "$RESEARCH" ]; then
    printf '{"name":"%s","description":"LaTeX Local: Python, R and Jupyter on this computer","path":"%s","type":"stdio","allowed_origins":["chrome-extension://%s/"]}\n' \
      "$RESEARCH_NAME" "$RESEARCH" "$EXTENSION_ID" > "$SUPPORT/$browser/NativeMessagingHosts/$RESEARCH_NAME.json"
    chmod 644 "$SUPPORT/$browser/NativeMessagingHosts/$RESEARCH_NAME.json"
  fi
  if [ -f "$AGENT" ]; then
    printf '{"name":"%s","description":"LaTeX Local: AI agents on this computer","path":"%s","type":"stdio","allowed_origins":["chrome-extension://%s/"]}\n' \
      "$AGENT_NAME" "$AGENT" "$EXTENSION_ID" > "$SUPPORT/$browser/NativeMessagingHosts/$AGENT_NAME.json"
    chmod 644 "$SUPPORT/$browser/NativeMessagingHosts/$AGENT_NAME.json"
  fi
  echo "Registered for $browser"; count=$((count + 1))
done
[ "$count" -gt 0 ] || { echo "No Chrome-family browser found. Open Chrome once, then run this again." >&2; exit 1; }

# Q2: every supported agent found here gets the latex-local entry; agents that are not installed are skipped.
if [ -f "$AGENT" ]; then
  set_up=""
  tool=$(find_claude) || true
  if [ -n "$tool" ]; then
    if remove_claude "$tool" && quiet "$tool" mcp add --scope user latex-local -- "$AGENT" mcp; then set_up="$set_up Claude Code,"; else echo "Claude Code was not set up; see INSTALL.txt."; fi
  fi
  tool=$(find_codex) || true
  if [ -n "$tool" ]; then
    if remove_codex "$tool" && quiet "$tool" mcp add latex_local -- "$AGENT" mcp; then set_up="$set_up Codex,"; else echo "Codex was not set up; see INSTALL.txt."; fi
  fi
  tool=$(find_code) || true
  if [ -n "$tool" ]; then
    if quiet "$tool" --add-mcp "{\"name\":\"latex-local\",\"type\":\"stdio\",\"command\":\"$AGENT\",\"args\":[\"mcp\"]}"; then set_up="$set_up VS Code,"; else echo "VS Code was not set up; see INSTALL.txt."; fi
  fi
  if [ -n "$set_up" ]; then echo "AI agents set up:${set_up%,}. They reach a project only while agent access is on for it in LaTeX Local."; else echo "No AI agent was set up."; fi
fi

# The owner's computer must accept incoming connections from the participants.
if "$FIREWALL" --getglobalstate 2>/dev/null | grep -q enabled; then
  echo "The macOS firewall is on: allowing the helper to accept connections (your password may be asked)."
  if sudo "$FIREWALL" --add "$BINARY" >/dev/null && sudo "$FIREWALL" --unblockapp "$BINARY" >/dev/null; then echo "Firewall: allowed."
  else echo "Firewall not changed. To share from this computer later, run: sudo $FIREWALL --add \"$BINARY\"; sudo $FIREWALL --unblockapp \"$BINARY\""; fi
fi
echo "Installed. Quit and reopen the browser (Cmd+Q), then use Share or Join."
