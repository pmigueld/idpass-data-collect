#!/usr/bin/env bash
# Pipe synthetic PreToolUse payloads into git-safeguards.sh.
# Exit 2 = blocked, exit 0 = allowed. No dependencies beyond bash.

set -u

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
HOOK="$SCRIPT_DIR/git-safeguards.sh"

passed=0
failed=0
hook_status=0
hook_output=""
push_block_message=""

run_hook() {
  local cmd="$1"
  local json="{\"command\":\"${cmd}\"}"
  hook_status=0
  hook_output=$(printf '%s' "$json" | "$HOOK" 2>&1) || hook_status=$?
}

pass() {
  printf 'PASS exit %s: %s\n' "$1" "$2"
  passed=$((passed + 1))
}

fail() {
  printf 'FAIL %s\n' "$1" >&2
  failed=$((failed + 1))
}

expect_push_block() {
  local cmd="$1"
  run_hook "$cmd"
  if [[ "$hook_status" -ne 2 ]]; then
    fail "expected 2 got ${hook_status}: ${cmd}"
    printf '  output: %s\n' "$hook_output" >&2
    return
  fi
  if [[ "$hook_output" != *"requires explicit human action"* ]]; then
    fail "missing human-action message: ${cmd}"
    printf '  output: %s\n' "$hook_output" >&2
    return
  fi
  if [[ -z "$push_block_message" ]]; then
    push_block_message=$hook_output
  elif [[ "$hook_output" != "$push_block_message" ]]; then
    fail "push block message differs: ${cmd}"
    printf '  expected: %s\n' "$push_block_message" >&2
    printf '  got: %s\n' "$hook_output" >&2
    return
  fi
  pass 2 "$cmd"
}

expect_allow() {
  local cmd="$1"
  run_hook "$cmd"
  if [[ "$hook_status" -ne 0 ]]; then
    fail "expected 0 got ${hook_status}: ${cmd}"
    printf '  output: %s\n' "$hook_output" >&2
    return
  fi
  if [[ -n "$hook_output" ]]; then
    fail "expected no output: ${cmd}"
    printf '  output: %s\n' "$hook_output" >&2
    return
  fi
  pass 0 "$cmd"
}

expect_other_block() {
  local cmd="$1"
  local needle="$2"
  run_hook "$cmd"
  if [[ "$hook_status" -ne 2 ]]; then
    fail "expected 2 got ${hook_status}: ${cmd}"
    printf '  output: %s\n' "$hook_output" >&2
    return
  fi
  if [[ "$hook_output" != *"$needle"* ]]; then
    fail "message missing '${needle}': ${cmd}"
    printf '  output: %s\n' "$hook_output" >&2
    return
  fi
  pass 2 "$cmd"
}

echo "=== blocked pushes (exit 2) ==="
blocked_pushes=(
  "git push --force"
  "git push -f"
  "git push -f origin x"
  "git push -uf origin my-branch"
  "git push -fu origin my-branch"
  "git push --force-with-lease"
  "git push --force-with-lease=refs/heads/main origin main"
  "git push --force-if-includes origin my-branch"
  "git push origin +main"
  "git push origin +HEAD:branch"
  "git push origin '+main'"
  "git push --mirror"
  "git push --mirror --dry-run"
  "git push --delete origin my-branch"
  "git push -d origin my-branch"
  "git push -ud origin my-branch"
  "git push origin :branch"
  "git push origin ':refs/heads/old'"
  "git push origin main --force"
  "git status && git push -f origin x"
  "git -C repo push --force"
  "git -C repo push -uf origin my-branch"
  "git -c user.email=dev@example.com push --force-with-lease"
  "git --no-pager -C repo push origin :branch"
  "git --git-dir=/tmp/repo push --mirror"
  "GIT_TERMINAL_PROMPT=0 git push --force origin my-branch"
)
for cmd in "${blocked_pushes[@]}"; do
  expect_push_block "$cmd"
done

echo "=== allowed (exit 0) ==="
allowed=(
  "git push"
  "git push -u origin my-branch"
  "git push origin HEAD"
  "git push --set-upstream origin x"
  "git push origin HEAD:branch"
  "git push origin main"
  "git push --follow-tags"
  "git push --dry-run origin my-branch"
  "git push --no-verify -u origin my-branch"
  "git push git@github.com:org/repo.git HEAD"
  "git status && git push -u origin my-branch"
  "git -C repo push"
  "git -C repo push -u origin my-branch"
  "git --no-pager push origin HEAD"
  "git --git-dir=/tmp/repo push --set-upstream origin x"
  "GIT_TERMINAL_PROMPT=0 git push -u origin my-branch"
  "git -C repo status"
  "git status"
  "git branch -d merged"
  "git reset HEAD"
  "git checkout main"
  "git stash push"
)
for cmd in "${allowed[@]}"; do
  expect_allow "$cmd"
done

echo "=== other rules still blocked (exit 2) ==="
expect_other_block "git remote set-url origin https://example.com/repo.git" "git remote set-url is not allowed"
expect_other_block "git reset --hard HEAD" "git reset --hard is not allowed"
expect_other_block "git clean -fd" "git clean -f is not allowed"
expect_other_block "git checkout -- file.txt" "git checkout -- is not allowed"
expect_other_block "git restore file.txt" "git restore is not allowed"
expect_other_block "git branch -D feature" "git branch -D is not allowed"
expect_other_block "git stash drop" "git stash drop/clear is not allowed"
expect_other_block "git stash clear" "git stash drop/clear is not allowed"
expect_other_block "gh pr merge 12" "gh pr merge is not allowed"
expect_other_block "gh pr close 12" "gh pr close is not allowed"
expect_other_block "gh release create v1.0.0" "Managing releases requires explicit human action."
expect_other_block "gh release delete v1.0.0" "Managing releases requires explicit human action."
expect_other_block "gh release edit v1.0.0" "Managing releases requires explicit human action."
expect_other_block "gh repo delete org/repo" "gh repo delete is not allowed"
expect_other_block "git push origin HEAD && git reset --hard" "git reset --hard is not allowed"

echo
printf '%s passed, %s failed\n' "$passed" "$failed"
[[ "$failed" -eq 0 ]]
