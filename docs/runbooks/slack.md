# 人の番を Slack で知らせる（Issue #71）

Issue が人の番に入ったら、対応する人に DM を送ります。1 時間に 1 回、決めたチャンネルに、人の番の Issue と Approve を待っている PR を、人ごとにまとめて出します。まとめの先頭には、係の詰まり具合（作業中の本数・待ちの列・人ごとの枠の使われ方）も 1 行で出します（Issue #193）。

## 仕組み

- 対応する人は、Issue の担当者（assignees）です。いなければ、Issue を作った人です。GitHub のログイン名と Slack の利用者の ID の対応は、Worker の変数 `SLACK_USERS` で持ちます。対応の無い人には DM を送らず、まとめの中ではログイン名のまま出します。
- **DM**: 指揮（`src/director.ts`）が番を人の番に移すと、その「入り」を指揮の台帳（`human_entries`）に書き、知らせの依頼を知らせのキュー（`routines-metrics-slack`）に渡します（先に台帳、あとで外へ）。キューに渡せなくても、番の移り・起動・ラベルの写しは止めず、次の書き込みかアラームで渡し直します。受け手（`src/slack.ts`）は、GitHub の Issue を 1 件読んで宛先を決め、`chat.postMessage` で送ります。
  - 入りごとに ID を付け、宛先ごとに D1 の 1 行（`slack_notices`）で送ったかを持つので、配り直しでも 2 通になりません。人の番から出て、また入ると、新しい ID でもう 1 通送ります。
  - 知らせるのは、係が人の番に移したときです（理由は `src/core/flow.json` の `waits` の `slack`。`null` のもの、つまり人が `needs:*` を付けて止めた `human` は知らせない）。係が着手する前に人が合図を外したとき（人が進めている）も知らせません。
  - 受け手は、送る前に指揮へ「その入りが、まだ今の人の番か」を聞きます。人の番から出た・入り直した後に届いた古い知らせは送らず、`left` として残します。
- **人待ちの再通知**（Issue #197）: 理由のある人待ち（係が人の番に移したもの。上の DM を送るもの）が、入ってから暦の 24 時間（`HUMAN_REMIND_MS`。土日も数え、時刻を寄せない）続いたら、持ち主に DM をもう一度だけ送ります（文は「人の番のまま 24 時間たちました（理由の文）」）。その後は毎時のまとめだけです。
  - 指揮は、入りごとに再通知の時刻（`human_entries.remind_at`。入った時刻 + 24 時間）と、渡したか（`reminded`）を台帳に持ち、その時刻にアラームを掛けます。入り直すたびに作り直すので、再通知は入りごとに 1 回です。理由の無い人待ち（人が自分で止めた）と、列を足す前からある行（`remind_at` が `NULL`）は送りません。
  - 知らせの ID は、入りの ID に `:remind` を付けたもの（1 通めと別の ID）です。D1 の行は宛先ごとに `<知らせの ID>:<Slack の ID>` なので、配り直しでも 2 通になりません。知らせには `remind: true` が付きます。
  - 受け手が送る前に指揮に聞くのは 1 通めと同じです（`:remind` を外した入りの ID で確かめる）。24 時間たつ前に人待ちを出た・入り直した後の古い再通知は送らず、`left` として残します。
  - 影のとき（`DIRECTOR_MODE` が `live` でない）は送らず、送らないと決めた記録（`skipped`・`not-live`）を D1 に残します。
- **Approve 待ち**（Issue #122）: 係が PR を Ready にした後、人の Approve を待つ間は、番は外の番のまま（人の番にしない）です。指揮は入りを台帳（`approval_entries`）に書き、Ready から 24 時間（`APPROVAL_REMIND_MS`）動かなければ（マージ・直しに戻る・人の番になる、のどれも起きなければ）、担当者に DM を 1 回送ります（理由 `approval`。文は「Approve を待っています」。人の番の DM とは分ける）。受け手が送る前に指揮に聞くのは人の番と同じで、Approve 待ちを出た・入り直した後の古い知らせは送りません。
- **毎時のまとめ**: 毎時の Cron の突き合わせが読んだ、開いている Issue の一覧（題・担当者・作った人。API を余計に呼ばない）と、指揮の人の番の一覧・Approve 待ちの一覧から、人ごとのまとめ（メンション・件数・番号・題・理由・人の番に入ってからの時間。古い順）を作り、知らせのキューに渡します。Approve 待ちは「Approve を待っている PR」の見出しで、人の番とは別に出します（番号・題・PR・Approve 待ちに入ってからの時間）。まとめの ID は時間帯で決まるので、同じ時間帯に 2 通出しません。突き合わせが GitHub を読めなかった回（トークンが無いときも）は出しません。
- **待ちの列と枠の行**（Issue #193）: まとめの先頭に、指揮の待ちの列と枠の数字（`queueStats()`）を 1 行で出します。

  ```text
  作業中 3 本（枠 alice 2/3・bob 1/3・全体 3/10）・待ち 2 本（最長 1 時間）
  ```

  - 作業中は、着手の関門の枠と同じ数え方です（AI の番と、Approve 待ちでない外の番。作業中の Issue は回の持ち主、待ちの Issue は今の持ち主で数える）。枠は `WIP_LIMIT_PER_OWNER`（人ごと）と `WIP_LIMIT_TOTAL`（全体。置いたときだけ `全体 n/m` を出す）です。持ち主の分からない Issue は `持ち主なし` にまとめます。人の名前はログイン名のまま出します（メンションにしない）。
  - 待ちは、待ちの番の Issue の本数と、いちばん長く待っている時間です（時間の書き方は人の番と同じ）。待ちが 0 件なら最長の時間を出しません。作業中も待ちも 0 件なら、この行を出しません。
  - 指揮の `plan_issues` から数えます。関門と同じく、リファインメントの枠（`WIP_LIMIT_REFINE_PER_OWNER`）を分けて、`alice 実装 2/3 リファインメント 1/3` の形で出します。

- **指揮の SQLite の行**（Issue #285）: 指揮の SQLite の今日（UTC）の読み・書きの行のどちらかが、上限に対する割合のしきい値（`DIRECTOR_ROWS_ALERT_RATIO`。既定 0.8）を**超えた**ときだけ、待ちの列と枠の行の次に 1 行足します（ちょうどしきい値・超えていないときは何も足さない）。両方超えたら `・` でつなぎます。

  ```text
  指揮の SQLite: 今日の書きの行が上限の 85%（85,000 / 100,000）
  ```

  - 割合は切り捨ての百分率です。数え方・上限の既定と出どころは [director.md](../design/director.md) の「指揮の読み書きの行の数え」にあります。
  - この行だけでは、まとめを出しません（下の「送る・送らない」は変えない）。指揮の数えを読めなかったときは、行を足さずにまとめを出します。

- **送る・送らない**: 人の番・Approve 待ち・待ちの列の**どれか**が 1 件以上なら送ります。3 つとも 0 件なら送りません（`runDigest` の答えは `empty`）。作業中の本数だけがあるときも送りません。
- **どのアカウントも休みになった知らせ**（Issue #326）: ある人（持ち主）の口のアカウントが、どれも使用量の上限で休みになったとき（[routines.md](../design/routines.md) の「使用量の上限で休んだアカウントの口を飛ばす」）、その人に DM を 1 回だけ送ります（文は「起動の口のアカウントが、どれも使用量の上限で休みになりました」と、いちばん早く休みが解ける時刻。時刻は Slack の日時の書き方で、読む人の時間帯で出る）。
  - **いつ**: 指揮がアカウントを休ませた直後に、その持ち主の口の帳面のアカウントが、どれも休みの行（`account_rests`）を持つかを見ます（`src/core/account-rest.ts` の `allAccountsResting`）。休みの終わりを過ぎて試している最中のアカウントも、行が消える（試した回で取れて休みが解ける）までは休みとして数えます。`account` を書いていない口が 1 つでもある人は、全部休みになりません。
  - **1 回だけの決め方**: 全部休みに入ったら、指揮の SQLite の `rest_notices`（持ち主ごとに 1 行）に、入った時刻と知らせの ID（`account-rest:<持ち主>:<入った時刻>`）を書きます。全部休みの間は行を作り直さないので、見直しをくり返しても・試した回が失敗して休みが延びても、2 回めは出ません。どれかのアカウントの休みが解けたら行を消し、次に全部休みになれば新しい ID で 1 回出ます。休みが解けたときの知らせは出しません。
  - **だれに**: 持ち主のログイン名から `SLACK_USERS` で Slack の ID を引きます（GitHub は読まない）。持ち主なし（`ROUTINE_FIRE_PORTS_DEFAULT` の口）・`SLACK_USERS` に対応が無いときは送らず、`skipped`（`no-slack-user`）で残します。
  - キューへの渡し方は人の番の DM と同じです（渡せなければ行を残して、次の書き込みかアラームで渡し直す。受け手が ID で重複を捨てる）。429・5xx の受け直しも同じです。
  - **影**のとき（`DIRECTOR_MODE` が `live` でない）は、指揮が送らずに、送るはずだった記録（`kind` `rest`・`skipped`・`not-live`）を D1 に残します。受け手に届いたときも、影なら送らずに同じく残します。
- 文面に入れるのは、Issue の番号・題・理由の文・すること（`src/core/flow.json` の `slack` の `text` と `action`）と、Issue と PR へのリンクだけです（本文・コードは入れない。題の `<`・`>`・`&` は逃がし、メンションを効かせない）。すること は、人待ちの DM・再通知・Approve 待ちの DM に出し、毎時のまとめには出しません。
  - 例外は、答え待ち（理由 `answer`）の人待ちの DM と再通知に出す**問いの文**です（Issue #403）。問いの文は D1・指揮には残さないが、人の番の DM には出します。
    - Routine が `/done` に任意の `comment_id`（問いを書いたコメントの番号）を添えると、指揮は番号だけを回（`claims`）と答え待ちの入り（`human_entries`）に持ち、知らせの依頼に入れます。文は持ちません。
    - 受け手は、送るときにそのコメントを GitHub から読み（`GET /repos/{owner}/{repo}/issues/comments/{id}`）、文の区画の次の区画に出します。`text` には入れません。番号が無い・読めない（誤り・上限。受け直さない）・答えの `issue_url` が今のリポジトリのその Issue でないときは、今の定型文のまま送ります。
    - 区画の上限（3,000 字）に、見出しと「続きは Issue」を含めて収めます。切る位置は逃がす前の文で決め、その後で `<`・`>`・`&` を逃がします（逃がした記号の途中で切らない。メンションとリンクの形は効かない）。
  - 人待ちの DM・再通知・Approve 待ちの DM は、Block Kit の `blocks` で送ります（Issue #402）。文の区画（番号と題・理由・すること）の下に、「Issue を開く」と、PR があるときだけ「PR を開く」のリンクのボタン（`url` 付きの `button`）を置き、1 回押すだけで開けるようにします。リンクのボタンは URL を開くだけで、押しても Worker には届きません。
  - `text` には、URL を除いた同じ文（番号と題・理由・すること）を入れます。通知と、ブロックを出せない所に出る文です。
  - 毎時のまとめと休みの DM は `blocks` を使わず、文のまま（まとめの番号は mrkdwn のリンク）です。
- **「答えた・続ける」のボタン**（Issue #431）: 人が外すと続く人の番の DM と再通知に置きます（Approve 待ちの DM・外して続かない理由（`interactive`・`approve`・`missing`・`other`）・休みの DM には置かない）。押すと、理由に合う `needs:answer` か `needs:help` だけを、ボット（`GITHUB_WRITE_TOKEN`）が GitHub で外します。指揮の番は、今までどおり外れた出来事（`unlabeled`）で動きます。
  - 受け口 `POST /slack` は、Slack の署名（`SLACK_SIGNING_SECRET`）と時刻（前後 5 分）を確かめ、押した人を `SLACK_USERS` で逆に引いてログイン名にし、その Issue の担当者（いなければ作った人）か書き込みの権限のある人（`GITHUB_READ_TOKEN` で聞く）かを確かめてから、GitHub への写しのキューに積んで 200 で答えます（Slack は 3 秒で待つのをやめるため、ここでは書かない）。合わない人には、GitHub に何も書かず、押した人にだけ見える文（ephemeral）で断ります。秘密の値が無いときは、受け口は全部断ります（401）。
  - 受け手は、押しの鍵（入りの ID と待ちの種類。1 通めと再通知・押し直し・Slack の送り直しで同じ）を D1 の `slack_actions` に取ってから、指揮に「その入りが、まだ今の人の番か」を聞きます。古ければ書かず、押した人にだけ知らせます。外せずに受け直す・あきらめるときは鍵を戻すので、受け直しや押し直しで、もう一度書けます。
  - 外した後、押した DM の `channel`・`ts` が `slack_notices` に残っていれば、`chat.update` でボタンの無い「続けるよう頼んだ」の文に書き換えます。残っていない DM（`0032` より前に送った DM）は書き換えません。書き換えに失敗しても、外したラベルは戻しません。
- Slack が 429 を返したら `Retry-After` を待って受け直します。5xx・通信の失敗は間を空けて受け直します。やり直しても無駄な答え（`channel_not_found`・`not_in_channel`・`invalid_auth` など）と、受け直しの上限（20 回）では、あきらめて D1 に残します。
- `DIRECTOR_MODE` が `live` でないとき・`SLACK_BOT_TOKEN` が無いときは、Slack を呼ばず、送るはずだった中身（宛先の種類・Issue の番号・理由。まとめは件数）だけを D1 に残します。

## D1 の記録（`slack_notices`。`migrations/0018_slack_notices.sql`・`0029_rest_notice.sql`・`0032_slack_message_ref.sql`）

1 通を 1 行に残します。文面・題・トークンは残しません。

| 列            | 中身                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`        | `dm`・`digest`・`rest`（どのアカウントも休みになった知らせ。Issue #326）                                                              |
| `issue`       | DM の Issue の番号（`digest`・`rest` は NULL）                                                                                        |
| `count`       | まとめの件数（人の番と Approve 待ちの合計）                                                                                           |
| `slack_id`    | 宛先の Slack の ID（DM は利用者・まとめはチャンネル。送らなかったときは NULL）                                                        |
| `reason`      | DM の理由（`answer`・`help`・`expired`・`fire`・`pr-closed`・`reopened`・`pr-merged`・`approve`・`interactive`・`other`・`approval`） |
| `result`      | `sent`・`skipped`・`retry`・`gave-up`（NULL は送っている途中）                                                                        |
| `detail`      | `skipped` の理由（`not-live`・`no-token`・`left`・`bad-slack-users`・`no-slack-user`・`no-channel`・`closed`・`github`）              |
| `http_status` | 最後に受けた Slack の応答の状態                                                                                                       |
| `slack_error` | Slack の答えの `error` の語                                                                                                           |
| `channel`     | 送った人の番の DM の会話の ID（後から DM を書き換えるため。`digest`・`rest`・答えに無いときは NULL）                                  |
| `ts`          | 送った人の番の DM の時刻の印（`channel` と同じ）                                                                                      |
| `attempts`    | Slack を呼んだ回数                                                                                                                    |
| `at`          | 結果が決まった時刻                                                                                                                    |

## 持ち主がすること

1. Slack の App を作ります（https://api.slack.com/apps の「Create New App」）。「OAuth & Permissions」の Bot Token Scopes に `chat:write` と `im:write` を足し、ワークスペースに入れます。「App Home」で Messages Tab を有効にします（DM を App とのメッセージに出すため）。
2. bot のトークン（`xoxb-` で始まる）を、Worker の GitHub の環境の Secrets に `WORKER_SECRET_SLACK_BOT_TOKEN` で置きます（[deploy.md](deploy.md)）。ファイルには書きません。

3. まとめを出すチャンネルに App を招きます（チャンネルで `/invite @<App の名前>`）。
4. 次の 2 つを、環境の Secrets に `WORKER_VAR_<名前>` で置き、配ります。漏れてもなりすましや書き込みはできないので Worker の変数ですが、ID の入る値なので Secrets に置きます（[deploy.md](deploy.md) の「置き場」の規則。Variables か `WORKER_SECRET_` に置くと、配りが止まります）。

   | 名前                   | 形                                                                  | 例（作り物）              |
   | ---------------------- | ------------------------------------------------------------------- | ------------------------- |
   | `SLACK_USERS`          | GitHub のログイン名 → Slack の利用者の ID の JSON                   | `{"octocat":"U0123ABCD"}` |
   | `SLACK_DIGEST_CHANNEL` | まとめを出すチャンネルの ID（`C` か `G` で始まる。名前ではなく ID） | `C0123ABCD`               |

   `SLACK_USERS` が JSON として読めない・形の合わない組があるときは、DM を送らず `bad-slack-users` として残します（設定を直す）。

   利用者の ID は、Slack のプロフィールの「︙」→「メンバー ID をコピー」で、チャンネルの ID はチャンネルの詳細の下にあります。

5. 知らせのキューを作ります: `npx wrangler queues create routines-metrics-slack`。
6. D1 のマイグレーション（`0018_slack_notices.sql`）を当ててから、Worker をデプロイします（順を逆にすると、表が無い間の知らせは受け直しの上限の後に捨てられ、Worker のログにだけ残ります）。
7. どのアカウントも休みになった知らせ（Issue #326）を含む Worker を配る前に、D1 のマイグレーション `0029_rest_notice.sql`（`slack_notices.kind` に `rest` を足す作り直し）を当てます。順を逆にすると、`rest` の行の書き込みが CHECK で落ちます（影の記録は指揮の送り待ちに残って書き直され、受け手の知らせは受け直しの上限の後にログにだけ残る）。
8. 送った DM の `channel`・`ts` を残す Worker（Issue #430）を配る前に、D1 のマイグレーション `0032_slack_message_ref.sql`（`slack_notices` に `channel`・`ts` を足し、押しの鍵の表 `slack_actions` を作る）を当てます。順を逆にすると、結果を書く `UPDATE` が列の無い表に当たって落ち、DM は送られますが `sent` の記録が欠けます。

9. 「答えた・続ける」のボタン（Issue #431）を使うときは、次をします。
   - App の「Interactivity & Shortcuts」を有効にし、Request URL を `https://<Worker>/slack` にします（`<Worker>` は配った Worker の URL）。足すスコープはありません（`chat.update` は、bot が送ったメッセージなら `chat:write` で書き換えられる）。
   - App の「Basic Information」の Signing Secret を、Worker の GitHub の環境の Secrets に `WORKER_SECRET_SLACK_SIGNING_SECRET` で置きます（[deploy.md](deploy.md)）。置かないと、受け口は全部断ります。
   - 担当者でない人の押しを、書き込みの権限で通すには `GITHUB_READ_TOKEN` が要ります（無ければ、担当者（いなければ作った人）の押しだけが通る）。

10. DM をリンクのボタンにした Worker（Issue #402）を配った後、実際の Slack で人の番の DM を 1 通受け、「Issue を開く」「PR を開く」のボタンに警告の印が出ないか・押して開けるかを確かめます（App の「Interactivity & Shortcuts」を切ったままのとき）。印が出ても、mrkdwn のリンクには戻しません（Slack の受け口（Issue #404）を入れれば消える見込み）。

DM の宛先を決めるために、受け手は GitHub の Issue を 1 件読みます（`GITHUB_READ_TOKEN`。無ければ `GITHUB_WRITE_TOKEN`）。毎時のまとめは、突き合わせ（`GITHUB_READ_TOKEN` が要る）が読んだ一覧を使います。

D1 か指揮に届かない状態が受け直しの上限（20 回）まで続いた知らせは、D1 に書けないので、Worker のログ（「知らせをあきらめました」と、種類・ID・Issue・件数）にだけ残して受け取ります。

## 確かめ方

`slack_notices` を読みます。

```sql
SELECT kind, issue, count, result, detail, http_status, slack_error, attempts,
       datetime(at / 1000, 'unixepoch') AS at
FROM slack_notices ORDER BY at DESC LIMIT 50;
```
