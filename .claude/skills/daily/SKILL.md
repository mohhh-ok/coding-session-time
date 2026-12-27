---
name: daily
description: このリポの毎日の確認。依存と Bun の脆弱性を見て、あれば直して確かめ、main に入れるところまで進める。「daily」「デイリー」「脆弱性を見て」などと言われたとき、または `/daily` で発火する。
metadata:
  internal: true
---

# daily

`metadata.internal` は消さない。`npx skills add mohhh-ok/coding-session-time` で入れる人に、このスキルまで配られないようにする印（https://github.com/vercel-labs/skills/blob/main/docs/creating-skills.md ）。

## 1. 脆弱性を見る

GitHub のアラートは `bun.lock` の中を見ないので、アラートが 0 件でも脆弱性が無いとは扱わない。次を全部見る。取れなかった物（403・通信の失敗）は当たりなしと扱わず、報告する。

- `bun audit`
- `gh api --paginate "repos/mohhh-ok/coding-session-time/dependabot/alerts?state=open"`
- `gh api "/advisories?ecosystem=npm&affects=bun@$(bun --version)"`（配る `skills/coding-session-time/bin/coding-session-time.js` は、リリースする人の Bun で作る。CI は `latest` を使う）

当たりが無ければ 2 と 3 は飛ばす。

## 2. 直す

1. 上げる前に、下の「確かめ」を流して結果を取り、`dist/index.js` をリポの外に写しておく
2. 当たったパッケージだけを上げる。先に `bun audit fix --dry-run` で中身を見てから `bun audit fix` を流す。親の指定で止まる物は `bun why <パッケージ>` で親を見て、親を上げる。Bun に当たりがあれば、手元の Bun を修正の入った版へ上げる
3. `bun.lock` の差分を読む。同じパッケージの版が新しく分かれていないか、組で使う物の片方だけが上がっていないかを見る
4. 「確かめ」と 1 をもう一度流す
5. 直せない物は「直せないと確かめた物」に、勧告の URL・理由・確かめ方を足す

### 直せないと確かめた物

なし。

## 3. 確かめ

- `bunx tsc --noEmit`・`bun test`・`bun run build:npm`
- `node dist/index.js --days 2 --total --json` が、プロジェクトごとの時間を JSON で返す
- 開発用の依存だけを上げたときは、`dist/index.js` が上げる前の写しと同じ（`diff`）。`package.json` の中身も `dist/index.js` に入るので、`package.json` を変えたときは、その行だけが違う
- `release-it` かその依存を上げたときは、`node_modules/.bin/release-it --version` が動く

`bun run build` は、配る `skills/coding-session-time/bin/coding-session-time.js` も作り直す。このファイルはリリースのときにだけ作り直してコミットするので、確かめには `build:npm` を使う。

## 4. 出し方

- コミットして `main` に push し、CI の `test` が通るまで見る
- 使う人に届くのは、`skills/coding-session-time/bin/coding-session-time.js` に入る `commander`・`picocolors` と、それを作る Bun だけ。ここが直ったときはリリース（`bun run release`）が要るので、出す前にユーザーに聞く。ほかの依存は開発用で、`main` に入れば終わり

## 5. 報告

直した物・`main` に入ったか・リリースが要るか・直せない物の変化だけを報告する。当たりも変化も無い日は「脆弱性なし」の 1 行にする。
