# 人に確かめるコメント（`blocked` で終えるとき）

どの仕事でも、人に確かめることがあって `blocked` で終える前に、確認事項を Issue のコメントに書きます。そのコメントの書き方と、`/done` での知らせ方です。単独の仕事ではありません（`/claim` の `job` が `questions` になることはありません）。

係は、ここで知らせたコメントの文を、人の番の Slack の DM に出します。DM の「答える」で開く入力欄は、下の形のコメントから、問いごとの選択肢と自由記述の欄を作ります（`docs/runbooks/slack.md`）。形が合わないコメントでも止まりませんが、入力欄は自由記述の欄 1 つだけになります。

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
- 選択肢があるときは、見出しの下に箇条書き（`- `）で並べます。1 つの問いに 10 個まで、1 つは 75 字までにします（超えると、入力欄で選べなくなるか、文が切られます）。選択肢が無い問い（自由に答えてもらう問い）は、箇条書きを置きません。
- 見出しの下の、字下げしていない箇条書きは、どれも選択肢として読まれます。補足は箇条書きにせず、ふつうの段落で書きます（字下げした箇条書きとコードの囲みの中は読まれません）。
- 同じ番号の見出しを 2 つ書くと、形が合わないコメントとして扱われます。
- 人は、選択肢を 1 つ選ぶか、自由に書くか、その両方で答えます。「どれでもない」を選択肢に足す必要はありません。
- 秘密の値・合言葉は書きません。

push の前のレビューで 3 回続けて差し戻されたとき（[prereview.md](prereview.md)）のように、問いではなく要点を書くコメントは、印と見出しを付けず、ふつうの文で書きます。その場合も、下の `comment_id` は知らせます。

## コメントを書いて、番号を控える

```bash
COMMENT_ID=$(gh api -X POST "repos/{owner}/{repo}/issues/$ISSUE/comments" -F "body=@/tmp/questions.md" --jq '.id')
```

確認事項は 1 つのコメントにまとめます（係が DM に出すのは、知らせた 1 つだけです）。

## 終わりの知らせ方（`/done` に項目を足す）

指示文（`docs/routine/prompt.md`）の手順 4 で `/done` を `blocked` で呼ぶとき、本文に `comment_id`（上で控えた数）を足します。

```bash
CLAIM_FILE="/tmp/factory-claim-$ISSUE-$RUN.json"
if [ -f "$CLAIM_FILE" ]; then TOKEN=$(jq -r .token "$CLAIM_FILE"); fi
curl -sS -X POST "$FACTORY_WORKER_URL/done" \
  -H "X-Factory-Done-Token: $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"issue\": $ISSUE, \"run\": $RUN, \"outcome\": \"blocked\", \"comment_id\": $COMMENT_ID}"
```

- `prereview` も付けるとき（[prereview.md](prereview.md)）は、同じ本文に両方を並べます。
- コメントを書けなかった・番号を取れなかったときは、`comment_id` を付けずに呼びます（DM は定型の文で届きます）。
- `blocked` のほかの終わり方では付けません。
- 係は、形の合わない値を捨てて `/done` そのものは受けます。400 が返ったら（本文が JSON として読めない）、`comment_id` を外して、指示文の例の形でもう一度だけ呼びます。
