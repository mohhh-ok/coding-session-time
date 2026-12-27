#!/bin/sh
# prepare から呼ぶ。git の作業ツリーの最上位でないとき（Docker の COPY・tarball）と
# lefthook が無いとき（devDependencies を入れない install）だけ何もせず通す。
# それ以外で lefthook install が失敗したら install ごと止める。
cd "$(dirname "$0")/.." || exit 1
# --show-toplevel と pwd の比較は、Git for Windows でパスの形（C:/ と /c/）が違い一致しない
prefix=$(git rev-parse --show-prefix 2>/dev/null) || exit 0
[ -z "$prefix" ] || exit 0
[ -x node_modules/.bin/lefthook ] || exit 0
exec node_modules/.bin/lefthook install
