#!/bin/bash
# P0: lane audit and baseline (verification only, no product code changes).
# Writes only new files named bench/results/*p0-* in the main worktree (and bench output inside each lane worktree).
set -u
G="/Volumes/ROG ESD-S1C Media/client"
ISO_SB="$G/bench/results/card0-2026-12-01T04-43-48Z/automation.sb"
OUT="$G/bench/results/p0-evidence"
mkdir -p "$OUT"
log() { echo "[p0 $(date +%H:%M:%S)] $*" | tee -a "$OUT/p0.log"; }

log "state"
{
  date
  for b in main card1-a card1-b card1-c; do echo "$b $(git -C "$G" rev-parse $b)"; done
  for d in "$G" "$G/.worktrees/card1-a" "$G/.worktrees/card1-b" "$G/.worktrees/card1-c"; do echo "== status $d"; git -C "$d" status --short; done
} > "$OUT/state.txt" 2>&1

log "merge-tree"
{
  for pair in "card1-a card1-c" "main card1-a" "main card1-c"; do
    set -- $pair
    git -C "$G" merge-tree --write-tree --name-only "$1" "$2" > "$OUT/merge-tree-$1-$2.txt" 2>&1
    echo "$1+$2 exit=$?"
  done
} > "$OUT/merge-tree.txt"
cat "$OUT/merge-tree.txt" | tee -a "$OUT/p0.log"

run_bench() { # dir label extra-args...
  local dir="$1" label="$2"; shift 2
  log "bench $label in $dir"
  ( cd "$dir" && sandbox-exec -f "$ISO_SB" node bench/run.mjs --label="$label" "$@" ) > "$OUT/bench-$label.log" 2>&1
  local rc=$?
  echo "$rc" > "$OUT/bench-$label.exit"
  if [ "$dir" != "$G" ]; then
    local j; j=$(ls -t "$dir"/bench/results/*-"$label".json 2>/dev/null | head -1)
    [ -n "$j" ] && cp "$j" "$G/bench/results/"
    [ -f "$dir/bench/results/latest-$label.md" ] && cp "$dir/bench/results/latest-$label.md" "$G/bench/results/"
  fi
  log "bench $label exit=$rc"
}

run_bench "$G" p0-main
run_bench "$G/.worktrees/card1-a" p0-card1a
run_bench "$G/.worktrees/card1-c" p0-card1c
run_bench "$G" p0-c2 --only=C --skip-build

log "must-pass table"
node -e '
const fs=require("fs"),path=require("path");
const dir=process.argv[1];
const pick=(re)=>fs.readdirSync(dir).filter(f=>re.test(f)).sort().pop();
const files={base:"2026-12-01T04-50-57-card0-benchmark-core.json",main:pick(/-p0-main\.json$/),card1a:pick(/-p0-card1a\.json$/),card1c:pick(/-p0-card1c\.json$/),c2:pick(/-p0-c2\.json$/)};
const rows={};
for(const [k,f] of Object.entries(files)){ if(!f) continue; const j=JSON.parse(fs.readFileSync(path.join(dir,f),"utf8")); for(const r of j.scorecard){ if(r.kind!=="must"&&r.kind!=="extra") continue; (rows[r.id]??={kind:r.kind})[k]=r.status; } }
const cols=Object.keys(files);
let out="| id | kind | "+cols.join(" | ")+" |\n|---|---|"+cols.map(()=>"---").join("|")+"|\n";
for(const id of Object.keys(rows).sort()){ out+=`| ${id} | ${rows[id].kind} | `+cols.map(c=>rows[id][c]??"-").join(" | ")+" |\n"; }
out+="\nfiles: "+JSON.stringify(files)+"\n";
fs.writeFileSync(path.join(dir,"p0-evidence","must-pass-table.md"),out); console.log(out);
' "$G/bench/results" | tee -a "$OUT/p0.log"
log "done"
