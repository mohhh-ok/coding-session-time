#!/bin/sh
# git の hook（lefthook install が張る .git/hooks/*）が呼ぶ lefthook を探して実行する。
#
# lefthook 2.x の lefthook install は、install した checkout の lefthook の絶対パスを、全 worktree が
# 共有する hook に書く（https://github.com/evilmartians/lefthook/issues/1398 ）。その checkout を消すと
# ほかの checkout のコミットが止まるので、lefthook.yml の `lefthook:` で主の作業ツリーのこの
# スクリプトを指し、実体は毎回ここで探す。
# 探す順: コミットしている checkout の node_modules → 主の作業ツリーの node_modules → PATH。
#
# lefthook は lefthook.yml が前回の install と違うと、実行のたびに hook を張り直す。`lefthook:` の行が
# 無い古いブランチの worktree でコミットすると、hook がこのスクリプトを呼ばない形に戻るので、
# --no-auto-install で止める（環境変数 LEFTHOOK_NO_AUTO_INSTALL は 2.2.3 より前では効かない）。
# lefthook.yml に hook の種類を足したときは、主の作業ツリーで bun install を流して張る。
if [ "${1:-}" = run ]; then
  shift
  set -- run --no-auto-install "$@"
fi

resolve() {
  if command -v realpath >/dev/null 2>&1; then
    realpath "$1" 2>/dev/null || printf '%s\n' "$1"
  else
    printf '%s\n' "$1"
  fi
}

self=$(resolve "$0")
top=$(git rev-parse --show-toplevel) || exit 1
common=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1
main=$(dirname "$common")

for cand in "$top/node_modules/.bin/lefthook" "$main/node_modules/.bin/lefthook"; do
  if [ -x "$cand" ]; then
    exec "$cand" "$@"
  fi
done

old_ifs=$IFS
IFS=:
for dir in $PATH; do
  IFS=$old_ifs
  # 空の要素と相対パスはコミットしているリポの中を指すので読み飛ばす（そこの lefthook を実行しない）
  case $dir in
    /*) ;;
    *) continue ;;
  esac
  cand="$dir/lefthook"
  if [ -f "$cand" ] && [ -x "$cand" ] && [ "$(resolve "$cand")" != "$self" ]; then
    exec "$cand" "$@"
  fi
done
IFS=$old_ifs

echo "Commit blocked: lefthook was not found (scripts/lefthook.sh)." >&2
echo "Run 'bun install' in $main, then commit again." >&2
exit 1
