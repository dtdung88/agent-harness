#!/bin/sh
# agent-harness L0 global git hook dispatcher.
# Installed as ~/.agent-harness/git-hooks/_dispatch.sh; every hook name is a thin shim that calls:
#   _dispatch.sh <hook-name> "$@"
# A global core.hooksPath makes git ignore .git/hooks/ in every repo, so after running the
# harness checks this dispatcher ALWAYS chains to the repository's own hook if one exists.
#
# Git >= 2.54 also runs "_dispatch.sh --checks-only <hook-name>" from the global config (hook.agent-harness-*), even in
# a repository that sets its own core.hooksPath (D16). The shim then leaves the checks to it and only chains.
#
# Human-only overrides (agents are blocked from setting these by the L0 guard):
#   HARNESS_ALLOW_PROTECTED_PUSH=1   e.g. the first push of a brand-new personal repo
#   HARNESS_ALLOW_FORCE_PUSH=1

checks_only=""
if [ "$1" = "--checks-only" ]; then checks_only=1; shift; fi
hook="$1"; shift
HERE=$(cd "$(dirname "$0")" && pwd)
PROTECTED_FILE="$HERE/protected-branches"

is_protected() {
  [ -f "$PROTECTED_FILE" ] || return 1
  while IFS= read -r pat || [ -n "$pat" ]; do
    [ -z "$pat" ] && continue
    case "$1" in $pat) return 0 ;; esac
  done < "$PROTECTED_FILE"
  return 1
}

is_zero() { case "$1" in *[!0]*) return 1 ;; *) return 0 ;; esac; }

fail() { echo "agent-harness L0: $*" >&2; exit 1; }

# The owner's exemptions from the protected branches (D15), listed in ~/.agent-harness/policy.local.json.
is_exempt() { command -v node >/dev/null 2>&1 && node "$HERE/../guard.mjs" --pre-push-exempt "$1" "$2" </dev/null; }

# True when git itself runs the L0 checks for this hook from the config. Older git has no "git hook list".
runs_from_config() {
  case "$hook" in pre-commit|commit-msg|pre-push) ;; *) return 1 ;; esac
  git hook list "$hook" 2>/dev/null | grep -qx "agent-harness-$hook"
}

stdin_data=""
case "$hook" in
  pre-push|pre-receive|post-receive|post-rewrite|reference-transaction) stdin_data=$(cat) ;;
esac

checks="$hook"
if [ -z "$checks_only" ] && runs_from_config; then checks=""; fi

case "$checks" in
  pre-push)
    printf '%s\n' "$stdin_data" | while read -r local_ref local_sha remote_ref remote_sha; do
      [ -z "$remote_ref" ] && continue
      branch=${remote_ref#refs/heads/}
      # Your own feature branches are yours to push and rewrite (D14).
      is_protected "$branch" || continue
      if [ -z "$HARNESS_ALLOW_PROTECTED_PUSH" ]; then
        if is_zero "$local_sha"; then
          fail "deleting protected branch '$branch' is blocked (SCM-001)."
        fi
        is_exempt "$2" "$branch" ||
          fail "direct push to protected branch '$branch' is blocked (SCM-001). Push a feature branch and open a merge request. Human override for a brand-new repo: HARNESS_ALLOW_PROTECTED_PUSH=1 git push ..."
      fi
      # Reached with the human override or an exemption. Rewriting history needs both overrides.
      if ! is_zero "$remote_sha" && ! is_zero "$local_sha" && { [ -z "$HARNESS_ALLOW_PROTECTED_PUSH" ] || [ -z "$HARNESS_ALLOW_FORCE_PUSH" ]; }; then
        if ! git merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null; then
          fail "non-fast-forward (force) push to protected branch '$branch' is blocked (SCM-003). If the remote has new commits, fetch and integrate them first."
        fi
      fi
    done || exit 1
    ;;
  commit-msg)
    # Personal rule: no AI attribution in commits, whichever agent or tool wrote the message.
    # Removes AI co-author trailers and "Generated with ..." lines; human co-authors are kept.
    msg_file="$1"
    if [ -f "$msg_file" ]; then
      awk '
        { l = tolower($0) }
        l ~ /^co-authored-by:.*(claude|anthropic|openai|codex|chatgpt|gpt-|copilot|gemini|cursor|devin|aider|codeium|windsurf|tabnine|amazon q|codewhisperer)/ { next }
        l ~ /generated (with|by) .*(claude|codex|chatgpt|copilot|gemini|cursor|devin|aider|ai agent)/ { next }
        { lines[++n] = $0 }
        END { while (n > 0 && lines[n] ~ /^[[:space:]]*$/) n--; for (i = 1; i <= n; i++) print lines[i] }
      ' "$msg_file" > "$msg_file.harness.tmp" && mv "$msg_file.harness.tmp" "$msg_file"
    fi
    ;;
  pre-commit)
    if command -v gitleaks >/dev/null 2>&1; then
      if gitleaks git --help >/dev/null 2>&1; then
        out=$(gitleaks git --pre-commit --staged --redact --no-banner 2>&1)
      else
        out=$(gitleaks protect --staged --redact --no-banner 2>&1)
      fi
      [ $? -eq 0 ] || { printf '%s\n' "$out" >&2; fail "possible secret in staged changes (SEC-001)."; }
    fi
    ;;
esac

[ -n "$checks_only" ] && exit 0

# Chain to the repository's own hook (.git/hooks/<name>), which a global hooksPath would otherwise disable.
common_dir=$(git rev-parse --git-common-dir 2>/dev/null) || exit 0
local_hook="$common_dir/hooks/$hook"
if [ -x "$local_hook" ] && [ "$(cd "$(dirname "$local_hook")" && pwd)" != "$HERE" ]; then
  if [ -n "$stdin_data" ]; then
    printf '%s\n' "$stdin_data" | "$local_hook" "$@"
  else
    "$local_hook" "$@"
  fi
  exit $?
fi
exit 0
