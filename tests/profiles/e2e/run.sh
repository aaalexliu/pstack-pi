#!/usr/bin/env bash
# Manual end-to-end check of the auth profiles extension against real Pi and a loopback
# Anthropic stand-in. Uses a throwaway agent folder and fake keys; never reads ~/.pi/agent.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
root="$(mktemp -d "${TMPDIR:-/tmp}/pstack-profiles-e2e.XXXXXX")"
agent="$root/agent"
port="${PROFILES_E2E_PORT:-47811}"
mock=""
hub=""
failures=0
sock="pstack-profiles-e2e-$$"

cleanup() {
  [ -n "$mock" ] && kill "$mock" 2>/dev/null || true
  [ -n "$hub" ] && kill "$hub" 2>/dev/null || true
  tmux -L "$sock" kill-server 2>/dev/null || true
  rm -rf "$root"
}
trap cleanup EXIT

mkdir -p "$root/work/client-a/repo" "$root/work/nologin" "$root/work/other" "$root/work/hubless" "$agent/pstack-pi/profiles/client-a" "$agent/pstack-pi/profiles/hub"
printf '{"providers":{"anthropic":{"baseUrl":"http://127.0.0.1:%s"}}}\n' "$port" > "$agent/models.json"
# "hub" covers all of work/ and sends anthropic to a second stand-in; deeper profiles keep the first.
printf '{"profiles":{"hub":{"dirs":["%s"],"providers":["anthropic"],"baseUrls":{"anthropic":"http://127.0.0.1:%s"}},"client-a":{"dirs":["%s"],"providers":["anthropic"]},"nologin":{"dirs":["%s"],"providers":["anthropic"]},"hubless":{"dirs":["%s"],"providers":["anthropic"],"baseUrls":{"anthropic":"http://127.0.0.1:%s"}}}}\n' \
  "$root/work" "$((port + 1))" "$root/work/client-a" "$root/work/nologin" "$root/work/hubless" "$((port + 1))" > "$agent/pstack-pi/profiles.json"
printf '{"extensions":["%s","%s"],"defaultProvider":"anthropic","defaultModel":"claude-haiku-5-5","defaultThinkingLevel":"off","quietStartup":true,"enableInstallTelemetry":false,"compaction":{"keepRecentTokens":1}}\n' \
  "$repo/extensions/profiles/index.ts" "$repo/extensions/interactive-subagents/pi-extension/subagents/index.ts" > "$agent/settings.json"
printf '{"anthropic":{"type":"api_key","key":"sk-ant-api03-DEFAULT"}}\n' > "$agent/auth.json"
printf '{"anthropic":{"type":"api_key","key":"sk-ant-api03-CLIENT_A"}}\n' > "$agent/pstack-pi/profiles/client-a/auth.json"
printf '{"anthropic":{"type":"api_key","key":"sk-ant-api03-HUB"}}\n' > "$agent/pstack-pi/profiles/hub/auth.json"
chmod 600 "$agent/auth.json" "$agent/pstack-pi/profiles/client-a/auth.json" "$agent/pstack-pi/profiles/hub/auth.json"

: > "$root/requests.log"
: > "$root/hub.log"
CHILD_MODEL=anthropic/claude-haiku-5-5 node "$repo/tests/profiles/e2e/mock-anthropic.mjs" "$port" "$root/requests.log" &
mock=$!
CHILD_MODEL=anthropic/claude-haiku-5-5 CHILD_CWD="$root/work/client-a/repo" node "$repo/tests/profiles/e2e/mock-anthropic.mjs" "$((port + 1))" "$root/hub.log" &
hub=$!
sleep 1

direct() { "$@"; }

# in_tmux <command...>: run the command in a pane of a private tmux server whose environment has no
# profile or other multiplexer, and print its output. Subagents then open as tmux panes from any terminal.
in_tmux() {
  env -u PI_AUTH_PROFILE -u TMUX -u TMUX_PANE -u CMUX_SOCKET_PATH -u PI_SUBAGENT_MUX \
    tmux -L "$sock" -f /dev/null new-session -d -c "$PWD" "$(printf '%q ' "$@")> $(printf '%q' "$root/tmux.out") 2>&1; tmux wait-for -S e2e"
  tmux -L "$sock" wait-for e2e
  cat "$root/tmux.out"
}

# expect <cwd> <inherited profile or -> <prompt> <expected last line>, run through $launch
launch=direct
expect() {
  local cwd="$1" inherited="$2" prompt="$3" want="$4" got
  local env=(env -u PI_AUTH_PROFILE "PI_CODING_AGENT_DIR=$agent" PI_OFFLINE=1)
  [ "$inherited" != - ] && env+=("PI_AUTH_PROFILE=$inherited")
  got="$(cd "$cwd" && "$launch" "${env[@]}" pi -p --session-dir "$root/sessions" "$prompt" 2>&1 | tail -n 1)"
  if [ "$got" = "$want" ]; then
    printf 'pass  %-34s %-8s %s\n' "${cwd#"$root"/}" "$inherited" "$got"
  else
    printf 'FAIL  %-34s %-8s want %s, got %s\n' "${cwd#"$root"/}" "$inherited" "$want" "$got"
    failures=$((failures + 1))
  fi
}

expect "$root/work/client-a/repo" - hi key=client-a
expect "$root/work/other" - hi key=hub
expect "$root/work/nologin" - hi key=default
expect "$root/work/hubless" - hi key=default
expect /tmp client-a hi key=client-a
resume_session="$(ls -t "$root"/sessions/*.jsonl | head -n 1)"
expect "$root/work/client-a/repo" default hi key=client-a
expect "$root/work/client-a/repo" hub hi key=client-a
# child_check <where>: the request before the parent's last one came from its child, with client-a.
child_check() {
  local child
  child="$(tail -n 2 "$root/requests.log" | head -n 1)"
  case "$child" in
    *'"label":"client-a"'*) echo "pass  subagent child in /tmp used client-a$1" ;;
    *) echo "FAIL  subagent child$1: $child"; failures=$((failures + 1)) ;;
  esac
}
expect "$root/work/client-a/repo" - DELEGATE "parent-after-subagent key=client-a"
child_check ""
launch=in_tmux
expect "$root/work/client-a/repo" - DELEGATE "parent-after-subagent key=client-a"
child_check " (tmux pane)"
# A parent in /tmp that inherited client-a resumes the /tmp session in a tmux pane. Its last line
# depends on when the child's result arrives, so only the child's request is checked.
(cd /tmp && in_tmux env "PI_CODING_AGENT_DIR=$agent" PI_OFFLINE=1 PI_AUTH_PROFILE=client-a pi -p --session-dir "$root/sessions" "RESUME $resume_session" > /dev/null)
resumed="$(grep '"resumed":true' "$root/requests.log" || true)"
if [ -n "$resumed" ] && ! printf '%s\n' "$resumed" | grep -qv '^{"label":"client-a"'; then
  echo 'pass  resumed child in /tmp used client-a (tmux pane)'
else
  echo "FAIL  resumed child: ${resumed:-no request}"; failures=$((failures + 1))
fi
launch=direct
hub_lines=$(wc -l < "$root/hub.log")
direct_lines=$(wc -l < "$root/requests.log")
expect "$root/work/other" - DELEGATE "parent-after-subagent key=hub"
child="$(tail -n +"$((direct_lines + 1))" "$root/requests.log")"
case "$child" in
  '{"label":"client-a"'*) [ "$(printf '%s\n' "$child" | wc -l)" -eq 1 ] && echo 'pass  subagent child of a hub parent in client-a/repo used client-a, not the hub' \
    || { echo "FAIL  hub parent's child sent more than one direct request: $child"; failures=$((failures + 1)); } ;;
  *) echo "FAIL  hub parent's child: ${child:-no direct request}"; failures=$((failures + 1)) ;;
esac
[ "$(wc -l < "$root/hub.log")" -eq $((hub_lines + 2)) ] || { echo "FAIL  hub stand-in saw $(( $(wc -l < "$root/hub.log") - hub_lines )) request(s) from the delegating run, want 2 (parent only)"; failures=$((failures + 1)); }
# Ctrl+P, and /model naming the current model, put Pi on a model object it built at startup, before the profile
# set its base URL (the second fires no model_select). The hub key must still go to the hub, with that model,
# for a prompt and for a /compact right after Ctrl+P (compaction fires no turn_start).
hub_lines=$(wc -l < "$root/hub.log")
direct_lines=$(wc -l < "$root/requests.log")
pane_has() {
  for _ in $(seq 150); do tmux -L "$sock" capture-pane -p -t cycle | grep -q "$1" && return 0; sleep 0.2; done
  echo "FAIL  the interactive pane never showed $1"; failures=$((failures + 1)); return 1
}
# answered <n>: wait until the interactive Pi has sent n requests to either stand-in.
answered() {
  for _ in $(seq 150); do
    [ $(( $(wc -l < "$root/hub.log") - hub_lines + $(wc -l < "$root/requests.log") - direct_lines )) -ge "$1" ] && return 0; sleep 0.2
  done
  echo "FAIL  the interactive Pi sent fewer than $1 request(s); its pane ends:"; tmux -L "$sock" capture-pane -p -t cycle | grep . | tail -n 8
  failures=$((failures + 1)); return 1
}
(cd "$root/work/other" && env -u PI_AUTH_PROFILE -u TMUX -u TMUX_PANE -u CMUX_SOCKET_PATH -u PI_SUBAGENT_MUX \
  tmux -L "$sock" -f /dev/null new-session -d -s cycle -x 200 -y 50 \
  "$(printf '%q ' env "PI_CODING_AGENT_DIR=$agent" PI_OFFLINE=1 pi --session-dir "$root/sessions" --models anthropic/claude-haiku-5-5,anthropic/claude-fable-5)")
if pane_has claude-haiku-5-5; then
  tmux -L "$sock" send-keys -t cycle C-p
  pane_has claude-fable-5 && tmux -L "$sock" send-keys -t cycle hi Enter && answered 1 &&
    tmux -L "$sock" send-keys -t cycle '/model anthropic/claude-fable-5' Enter && pane_has 'Model: claude-fable-5' &&
    tmux -L "$sock" send-keys -t cycle hi Enter && answered 2 &&
    tmux -L "$sock" send-keys -t cycle C-p && sleep 1 && tmux -L "$sock" send-keys -t cycle /compact Enter && answered 3
fi
tmux -L "$sock" kill-session -t cycle 2>/dev/null || true
# Two prompts on claude-fable-5, then the compaction requests (one or two) on claude-haiku-5-5, all at the hub.
cycled="$(tail -n +"$((hub_lines + 1))" "$root/hub.log" | sed -E 's/^\{"label":"([a-z-]+)","model":"([a-z0-9-]+)".*/\1 \2/' | uniq | tr '\n' ',')"
if [ "$cycled" = 'hub claude-fable-5,hub claude-haiku-5-5,' ] && [ "$(wc -l < "$root/requests.log")" -eq "$direct_lines" ]; then
  echo 'pass  after Ctrl+P, /model naming the current model, and /compact after Ctrl+P, the hub key still went to the hub'
else
  echo "FAIL  after Ctrl+P, /model and /compact: hub saw ${cycled:-nothing}; direct saw $(tail -n +"$((direct_lines + 1))" "$root/requests.log")"; failures=$((failures + 1))
fi
grep -q '"label":"default"' "$root/hub.log" && { echo 'FAIL  the default login reached the hub'; failures=$((failures + 1)); }
grep -q '"label":"hub"' "$root/requests.log" && { echo 'FAIL  the hub key reached the direct endpoint'; failures=$((failures + 1)); }

[ ! -e "$agent/pstack-pi/profiles/nologin" ] || { echo 'FAIL  created a profile file without a login'; failures=$((failures + 1)); }
echo "$failures failure(s)"
exit $((failures > 0))
