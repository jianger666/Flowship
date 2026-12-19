#!/usr/bin/env bash
# Per-repo ship helper: commit workspace changes, verify diff against target branch,
# push feature branch (fail-fast, never force-push or merge target into feature),
# and print structured metadata for submit_mr.
#
# Usage:
#   scripts/ship-repo-push.sh <repo_path> <target_branch> [commit_message]
set -euo pipefail

REPO_PATH="${1:?missing repo_path}"
TARGET="${2:-test}"
COMMIT_MSG="${3:-}"

cd "$REPO_PATH"

BRANCH=$(git branch --show-current)
if [ -z "$BRANCH" ]; then
  echo "[error] 当前是 detached HEAD、不在任何分支上、停止本仓 ship"
  exit 1
fi

if ! git fetch origin "$TARGET" 2>&1; then
  echo "[error] git fetch origin/$TARGET 失败、停止本仓 ship（不要当成无改动跳过）"
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  if [ -z "$COMMIT_MSG" ]; then
    echo "[error] 工作区有未提交改动但未提供 commit_message"
    exit 1
  fi
  git add -A
  git commit -m "$COMMIT_MSG"
fi

CHANGES=$(git diff "origin/$TARGET...$BRANCH" --name-only)
if [ -z "$CHANGES" ]; then
  echo "[skip] 本仓相对 origin/$TARGET 无改动、跳过 push + MR"
  exit 0
fi

if ! git push -u origin "$BRANCH" 2>&1; then
  echo "[error] git push 失败、停止本仓 ship（绝不 force push、绝不把 test merge 进 feature、报给用户处理）"
  exit 1
fi

HEAD_SHA=$(git rev-parse HEAD)
REMOTE_URL=$(git config --get remote.origin.url)
PROJECT_PATH=$(echo "$REMOTE_URL" | sed -E 's#^ssh://[^/]+/##; s#^https?://[^/]+/##; s#^[^@]+@[^:]+:##; s#\.git$##')

echo "[ok] TARGET=$TARGET BRANCH=$BRANCH HEAD=$HEAD_SHA PROJECT=$PROJECT_PATH"
