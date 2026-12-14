#!/usr/bin/env bash
# 职责：pro-sub2api 监督巡检前置检查（只读）；命中异常返回 0 唤醒监督者，健康返回 1 零消耗跳过。
# 边界与依赖：仅读本地 git 状态与目录，不写任何仓库文件、不触网。
# 核心不变量：单切片距上次 commit 超 35 分钟、脏文件超 80、或主工作树偏离 pro-main/出现已跟踪脏改动即告警。
set -euo pipefail

MAIN_REPO="/Volumes/ROG ESD-S1C Media/pro-sub2api"
WT_ROOT="/Users/leon/orca/workspaces/pro-sub2api"
MAX_COMMIT_AGE_SEC=2100
MAX_DIRTY_FILES=80

[ -d "$MAIN_REPO/.git" ] || exit 1

branch=$(git -C "$MAIN_REPO" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
if [ "$branch" != "pro-main" ]; then
  echo "ALERT: main repo off pro-main ($branch)"
  exit 0
fi

tracked_dirty=$(git -C "$MAIN_REPO" status --porcelain 2>/dev/null | grep -cv '^??' || true)
if [ "$tracked_dirty" -gt 0 ]; then
  echo "ALERT: main repo has $tracked_dirty tracked dirty files"
  exit 0
fi

now=$(date +%s)
[ -d "$WT_ROOT" ] || exit 1

for wt in "$WT_ROOT"/*; do
  [ -d "$wt" ] || continue
  git -C "$wt" rev-parse --is-inside-work-tree >/dev/null 2>&1 || continue
  last_ts=$(git -C "$wt" log -1 --format=%ct 2>/dev/null || echo "$now")
  age=$((now - last_ts))
  dirty=$(git -C "$wt" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
  if [ "$age" -ge "$MAX_COMMIT_AGE_SEC" ]; then
    echo "ALERT: $(basename "$wt") no commit for ${age}s (dirty=${dirty})"
    exit 0
  fi
  if [ "$dirty" -ge "$MAX_DIRTY_FILES" ]; then
    echo "ALERT: $(basename "$wt") dirty files=${dirty} >= ${MAX_DIRTY_FILES}"
    exit 0
  fi
done

exit 1
