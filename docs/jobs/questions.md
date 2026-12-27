# 人に確かめるコメント（`blocked` で終えるとき）

どの仕事でも、人に確かめることがあって `blocked` で終える前に、確認事項を Issue のコメントに書きます。そのコメントの書き方と、`/done` での知らせ方です。単独の仕事ではありません（`/claim` の `job` が `questions` になることはありません）。

オーケストレーターは、ここで知らせたコメントの文を、人の番の Slack の DM に出します。下の形のコメントは、問いごとに見出しと選択肢を並べて出します（`docs/runbooks/slack.md`）。形が合わないコメントでも止まりませんが、文のまま出ます。

## コメントの形

```markdown
<!-- routines-metrics:questions run=<回> -->

（なぜ止まったかの短い説明。無くてもよい）

### 1. <問いの文>

- <選択肢の文>
- <選択肢の文>

（問いの補足。無くてもよい）

### 2. <問いの文>
```

- 1 行めは隠しの印です。`<回>` は `/claim` で使った `run` の数です。
- 問いは `### <番号>. <問いの文>` の見出しにし、番号は 1 から順に振ります。問いの文は 1 行にします。
- 選択肢があるときは、見出しの下に箇条書き（`- `）で並べます。選択肢は短い 1 行にします（DM に並べて出すため）。選択肢が無い問い（自由に答えてもらう問い）は、箇条書きを置きません。
- 見出しの下の、字下げしていない箇条書きは、どれも選択肢として読まれます。補足は箇条書きにせず、ふつうの段落で書きます（字下げした箇条書きとコードの囲みの中は読まれません）。
- 同じ番号の見出しを 2 つ書くと、形が合わないコメントとして扱われます。
- 人は、選択肢から選ぶか、自由に書いて答えます。「どれでもない」を選択肢に足す必要はありません。
- 秘密の値・合言葉は書きません。

push の前のレビューで 3 回続けて差し戻されたとき（[prereview.md](prereview.md)。レビュー役のいないリポジトリだけ）のように、問いではなく要点を書くコメントは、印と見出しを付けず、ふつうの文で書きます。その場合も、下の `comment_id` は知らせます。

## コメントを書いて、番号を控える

```bash
COMMENT_ID=$(gh api -X POST "repos/{owner}/{repo}/issues/$ISSUE/comments" -F "body=@/tmp/questions.md" --jq '.id')
```

確認事項は 1 つのコメントにまとめます（オーケストレーターが DM に出すのは、知らせた 1 つだけです）。

## 終わりの知らせ方（`/done` に項目を足す）

回の進め方（[start.md](start.md)）の「終わりを知らせる」で `/done` を `blocked` で呼ぶとき、本文に `comment_id`（上で控えた数）を足します。

```bash
ISSUE=$(jq -r .issue /tmp/claim.json)
RUN=$(jq -r .run /tmp/claim.json)
TOKEN=$(jq -r .token /tmp/claim.json)
DONE_URL=$(jq -r .done_url /tmp/claim.json)
curl -sS -X POST "$DONE_URL" \
  -H "X-Factory-Done-Token: $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"issue\": $ISSUE, \"run\": $RUN, \"outcome\": \"blocked\", \"comment_id\": $COMMENT_ID}"
```

- `prereview` も付けるとき（[prereview.md](prereview.md)）は、同じ本文に両方を並べます。
- コメントを書けなかった・番号を取れなかったときは、`comment_id` を付けずに呼びます（DM は定型の文で届きます）。
- `blocked` のほかの終わり方では付けません。
- オーケストレーターは、形の合わない値を捨てて `/done` そのものは受けます。400 が返ったら（本文が JSON として読めない）、`comment_id` を外して、[start.md](start.md) の例の形でもう一度だけ呼びます。
