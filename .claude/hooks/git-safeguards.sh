#!/usr/bin/env bash
# Git safeguards hook — runs as PreToolUse on every Bash call.
#
# Blocks force and remote-destructive pushes, remote rewiring, and operations
# that irreversibly destroy local work. Ordinary `git push` is allowed.
# Exit 2 = block + show message. Exit 0 = allow.

input=$(cat)
command=$(echo "$input" | grep -o '"command":"[^"]*' | cut -d'"' -f4 | head -1)

block() {
  echo "🚫 Blocked by git-safeguards: $1" >&2
  echo "💡 $2" >&2
  exit 2
}

block_push() {
  block "force or destructive git push is not allowed" \
    "Force-pushing or deleting remote refs requires explicit human action."
}

# Strip one matching pair of surrounding quotes from a command token.
unquote_token() {
  local t="$1"
  if [[ ${#t} -ge 2 && ( "$t" == \'*\' || "$t" == \"*\" ) ]]; then
    t="${t:1:$((${#t} - 2))}"
  fi
  printf '%s' "$t"
}

# Block force and remote-destructive push arguments. Ordinary refspecs,
# -u / --set-upstream, and other non-destructive flags are allowed.
check_push_args() {
  local token opt cluster
  local end_opts=0

  for token in "$@"; do
    token=$(unquote_token "$token")
    [[ -z "$token" ]] && continue

    if [[ "$end_opts" -eq 0 && "$token" == "--" ]]; then
      end_opts=1
      continue
    fi
    if [[ "$end_opts" -eq 0 && "$token" == --* ]]; then
      opt="${token%%=*}"
      case "$opt" in
        --force|--force-*|--mirror|--delete) block_push ;;
      esac
      continue
    fi
    # Short clusters: -f / -uf force; -d / -ud delete.
    if [[ "$end_opts" -eq 0 && "$token" == -* ]]; then
      cluster="${token#-}"
      if [[ "$cluster" == *f* || "$cluster" == *d* ]]; then
        block_push
      fi
      continue
    fi
    # Leading + forces the update; a leading : deletes the remote ref.
    if [[ "$token" == +* || "$token" == :* ]]; then
      block_push
    fi
  done
}

# Inspect each simple command. `git [global opts] push` is allowed unless
# the push itself is forced or remote-destructive. Leading VAR=value
# assignments and global options (-C, -c, --git-dir, ...) are skipped.
block_dangerous_pushes() {
  local cmd="$1"
  local segment token opt
  local -a tokens=()
  local i=0

  while IFS= read -r segment || [[ -n "${segment:-}" ]]; do
    segment="${segment#"${segment%%[![:space:]]*}"}"
    segment="${segment%"${segment##*[![:space:]]}"}"
    [[ -z "$segment" ]] && continue

    read -ra tokens <<< "$segment"
    [[ ${#tokens[@]} -eq 0 ]] && continue

    i=0
    token=""
    while [[ "$i" -lt ${#tokens[@]} ]]; do
      token=$(unquote_token "${tokens[$i]}")
      if [[ "$token" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
        i=$((i + 1))
        continue
      fi
      break
    done
    [[ "$i" -ge ${#tokens[@]} || "$token" != "git" ]] && continue

    i=$((i + 1))
    while [[ "$i" -lt ${#tokens[@]} ]]; do
      token=$(unquote_token "${tokens[$i]}")
      if [[ "$token" == "push" ]]; then
        if [[ $((i + 1)) -lt ${#tokens[@]} ]]; then
          check_push_args "${tokens[@]:$((i + 1))}"
        fi
        break
      fi
      # Global options only; anything else is a different subcommand.
      if [[ "$token" != -* ]]; then
        break
      fi
      opt="${token%%=*}"
      case "$opt" in
        -C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)
          if [[ "$token" != *=* ]]; then
            i=$((i + 1))
          fi
          ;;
      esac
      i=$((i + 1))
    done
  done < <(printf '%s\n' "$cmd" | tr ';|&' '\n')
}

# ── Remote writes ────────────────────────────────────────────────────────────

block_dangerous_pushes "$command"

# git remote set-url (rewiring remotes)
if echo "$command" | grep -qE '(^|[;&|])\s*git\s+remote\s+set-url'; then
  block "git remote set-url is not allowed" \
    "Modifying remote URLs requires explicit human action."
fi

# ── Destructive local operations ─────────────────────────────────────────────

# git reset --hard (discards all uncommitted changes)
if echo "$command" | grep -qE '(^|[;&|])\s*git\s+reset\s+.*--hard'; then
  block "git reset --hard is not allowed" \
    "Use 'git stash' to save work before resetting, or 'git reset' (soft/mixed) to move HEAD safely."
fi

# git clean (removes untracked files — irreversible)
if echo "$command" | grep -qE '(^|[;&|])\s*git\s+clean\s+.*-[a-zA-Z]*f'; then
  block "git clean -f is not allowed" \
    "Removing untracked files is irreversible. Do it manually if intentional."
fi

# git checkout -- / git restore (discards working tree changes)
if echo "$command" | grep -qE '(^|[;&|])\s*git\s+checkout\s+--\s+'; then
  block "git checkout -- is not allowed" \
    "Use 'git stash' to save changes rather than discarding them."
fi
if echo "$command" | grep -qE '(^|[;&|])\s*git\s+restore\s+'; then
  block "git restore is not allowed" \
    "Use 'git stash' to save changes rather than discarding them."
fi

# git branch -D (force-deletes a branch, even if unmerged)
if echo "$command" | grep -qE '(^|[;&|])\s*git\s+branch\s+.*-[a-zA-Z]*D'; then
  block "git branch -D is not allowed" \
    "Force-deleting branches requires explicit human action. Use 'git branch -d' for merged branches."
fi

# git stash drop / clear (loses stashed work)
if echo "$command" | grep -qE '(^|[;&|])\s*git\s+stash\s+(drop|clear)'; then
  block "git stash drop/clear is not allowed" \
    "Dropping stashes is irreversible. Do it manually if intentional."
fi

# ── GitHub CLI remote-mutating operations ────────────────────────────────────

# gh pr merge
if echo "$command" | grep -qE '(^|[;&|])\s*gh\s+pr\s+merge'; then
  block "gh pr merge is not allowed" \
    "Merging pull requests requires explicit human action."
fi

# gh pr close
if echo "$command" | grep -qE '(^|[;&|])\s*gh\s+pr\s+close'; then
  block "gh pr close is not allowed" \
    "Closing pull requests requires explicit human action."
fi

# gh release create/delete/edit
if echo "$command" | grep -qE '(^|[;&|])\s*gh\s+release\s+(create|delete|edit)'; then
  block "gh release $() is not allowed" \
    "Managing releases requires explicit human action."
fi

# gh repo delete
if echo "$command" | grep -qE '(^|[;&|])\s*gh\s+repo\s+delete'; then
  block "gh repo delete is not allowed" \
    "Deleting repositories requires explicit human action."
fi

exit 0
