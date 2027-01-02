# Routine の仕事ごとの手順

オーケストレーター（Worker）は、Routine を起動すると、`/claim` の答えの `job` で「この回の仕事」を渡します。Routine に貼る指示文（`docs/routine/prompt.md`）も、`/claim` の前の手順（`docs/routine/entry.md`）も、仕事の中身を持ちません。回の進め方（[start.md](start.md)）を読み、そこから `job` に合う手順（このディレクトリの `<job>.md`）を読んで、それに従います。手順の文は、Worker に束ねて `/claim` の答え（`guides`）で渡します（`src/flow/guides.ts`）。Routine は、仕事をするリポジトリの `docs/jobs/` を読みません。ここを直しても、配るまで Routine には届きません。仕事を足すときは、指示文を貼り替えずに、ここにファイルを足します。

## 仕事の一覧

仕事・意味・受ける終わり方は `src/flow/core/flow.json` の `jobs` と `ends`、手順はこのディレクトリの `<job>.md` です。

仕事に合わない終わり方（例: `refine` の回の `pr-created`）は、Worker が 409 で受けません。そのときは、同じ合言葉で `failed` を送り直せます。

サブエージェントは、モデルを指定しなければ本体と同じモデルで動きます。安くするのは、間違えても後の関門で止まる役だけで、手間の小さい Issue のコードを書く役（[delegate.md](delegate.md)）と、動かして確かめる役（[verify.md](verify.md)）は `sonnet` を指定します。push の前のレビューと変更の区分は、見落とすと人が見ないままマージされるので、本体と同じモデルのままです。どのモデルがいくら使ったかは `queries/cost-by-model.sql` で見ます。試した記録は `docs/results/cheap-subagents.md` です。

`implement` と `fix` は、commit の後・push の前に、差分を別の文脈のサブエージェントに見せます（[prereview.md](prereview.md)。Issue #68）。3 回続けて差し戻されたら、push せずに `blocked` で終えます。回数と結果は `/done` の任意の項目 `prereview` で知らせ、オーケストレーターは D1 の `routine_dones` の `prereview_*` の列に残します（項目が無い `/done` も、今までどおり受けます）。

レビューに合格した（または呼べずに飛ばした）後、動くものを変えた回は、別のサブエージェントに変更前と変更後を動かして確かめさせます（[verify.md](verify.md)）。結果は PR に見せるだけで、番も Ready も動かしません。

変更の区分（大きい・小さい・守りを弱めるなど）は、push の前のレビュー役が合格の返事と一緒に決め、PR の本文に 1 行で残します（[classify.md](classify.md)）。別に呼ぶと、同じ差分の読み直しに、レビューとほぼ同じ額がかかったためです。確かめた結果が想定と違ったときと、人の承認を待つ PR では、別のサブエージェントに決め直させます。こちらはマージの条件に使い、どの区分が持ち主の Approve を待つかは、リポジトリの止め方（慎重型・自律型）で決まります。読めない PR は、いつも待ちます。

人の承認を待つ PR だけは、区分を決め直すサブエージェントが「解説」（絵・動かせる例・影響・問い 1 つ・戻し方）を、証拠とは別に PR に置きます（[approve.md](approve.md)。見本は [explainer-sample.md](explainer-sample.md)）。文を箱に入れただけでは、経緯を知らない人に分かりにくく、確かめた記録と混ぜると、どこを読めば決められるかが見えないためです。先に読むのは解説 1 つで、証拠は疑ったときに見ます。

危険度が高い Issue の実装で、選び間違えると直しが大きい判断に当たった回は、3 体に案を出させ、別の 1 体に選ばせて、記録を PR に残します（[decide.md](decide.md)）。自律型（`merge_mode` が `hotl`）のリファインメントでも、後から変えにくい決定に使い、記録は Issue に残します（[refine.md](refine.md)）。

人と進めるセッションが、作り始める前に人に聞いて認識をそろえる手順は [ask.md](ask.md) です（AI の回ではありません）。

実装や直しの途中で、答えで振る舞いが変わることに迷った回は、リポジトリの Merge Mode（`/claim` の答えの `merge_mode`）が慎重型なら Issue で人に聞き、自律型なら AI が決めて、PR に「だれが決めたか」を残します（[doubt.md](doubt.md)）。

人が Slack の DM から自分のセッションで相談するときの手順は [consult.md](consult.md) です（AI の回ではありません）。オーケストレーターが貼る文にそのまま入れるので、コードの囲み（` ``` `）を使いません。

見立て（危険度・手間・優先度）の基準は [assess.md](assess.md) です（仕事ではなく、`refine`・`implement` の回と、Issue が作られたときの自動のラベル付けが読みます）。

人に確かめることがあって `blocked` で終えるときは、確認事項のコメントを決まった形で書き、その番号を `/done` の任意の項目 `comment_id` で知らせます（[questions.md](questions.md)）。オーケストレーターは、その文を人の番の Slack の DM に出します。

## 整える仕事の流れ（Issue #50）

1. 人が Issue を作る。自動で拾うリポジトリ（`PLAN_AUTO_REFINE` か、段階が「広い」）では、書き込みの権限がある人の Issue は、これだけでよい。ほかのリポジトリと、外の人の Issue では、ラベル `next:refine` を付ける（後から付けてもよい）。
2. オーケストレーターは、その Issue を待ちの番にし、次の仕事を `refine` にする。枠は、実装と同じ人ごとの 3 つを分け合う（待ち始めた順に通す。[../routines.md](../design/routines.md)）。
3. 関門を通ると、オーケストレーターが Routine を起動する。`/claim` の答えの `job` は `refine`。
4. Routine は Issue の本文を整える（[refine.md](refine.md)）。回を取ると、オーケストレーターは `next:refine` を外す（`state:working` だけにする）。決められない点が残れば、質問をコメントして `blocked` で終える。オーケストレーターは人の番にし、`state:needs-answer` を写す。人が Issue にコメントで答えると（`state:needs-answer` を外してもよい）、整えの待ちに戻す（`next:refine` は付け直さない。台帳で、整えの回が整い終えていないと分かるため）。
5. 整え終えたら、AI の実装を勧めるときは `refined` で終える。オーケストレーターは `next:implement` を写し、待ちの番・次の仕事を `implement` にする（見立てが自動で進める上限より重ければ、人の番にする）。後は今までの流れ（関門 → 実装 → `pr-created`）。仕組みのファイルに触るときなどは、理由と次の手を Issue にコメントで書いてから `refined-interactive` で終える（コメントの雛形は [refine.md](refine.md)。書き忘れに備え、オーケストレーターが決まった文を 1 回書く）。オーケストレーターは `next:human` を写し、人の番にする（起動しない）。線の引き方は [refine.md](refine.md) の「実装の進め方を決める」。

回の番号・着手の合言葉・期限・古い回を受け流す決まりは、実装と同じに働きます。整えの期限は、実装と同じ値（着手まで 15 分・取った後は 20 分で、生存の知らせで延びる。#48）です。整えは実装より短く終わる見込みですが、値を分ける根拠がまだ無いので、同じにしています（測ってから変えます）。

### 途中で人がラベルを変えたとき

| 場面                                 | 整えの待ち                                                    | 整えの回が起動を待っている（まだ取られていない） | 整えの回を取った後                               |
| ------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------ |
| 着手の合図がそろった（整えを飛ばす） | 待ちのまま、次の仕事を `implement` に替える（並びの順は保つ） | その回をやめて、実装の待ちに戻す                 | 何もしない（整えを最後まで進め、終わり方に従う） |
| `next:refine` が外れた               | 人の番に戻す                                                  | 人の番に戻す                                     | 何もしない（同上）                               |
| 着手の合図が崩れた                   | 何もしない                                                    | 何もしない                                       | 何もしない                                       |

- やめた回の起動・`/claim`・`/done` は、回の番号が合わないので受け流します。
- 着手の合図は、`next:implement` があり、`next:human`・`state:needs-answer`・`state:needs-help` が無いことです（`src/flow/core/labels.ts` の `startSignal`）。人が合図を直にそろえた Issue（`next:refine` が無い）は、実装へ進みます。合図と `next:refine` が両方あれば、合図が勝ちます（実装へ進む）。
- 整えが `blocked` で止まった後（人の番）に、先へ進めるには、質問にコメントで答える（もう一度整える。`state:needs-answer` を外しても同じ）か、`state:needs-answer` を外して合図をそろえる（実装へ進む）。
- 整えの AI の番の間に、PR やレビューの出来事が来ても、番を動かしません（整えは PR を作らない）。
- オーケストレーターが写した `next:implement` の Webhook が戻ってきても、実装の待ち・実装の AI の番は動きません。
- 毎時の突き合わせは、Webhook を落としたときのために、`next:refine` を見ます。まだ着手していない人の番の Issue に `next:refine` があれば整えの待ちへ、整えの待ちで `next:refine` が無ければ人の番へ、合図がそろっていれば実装の待ちへ直します。オーケストレーターが写した `next:implement`・`next:refine` を GitHub にまだ書いていない間（影の間・キューの遅れ）は、無くても人の番に戻さず、記録（`ready-unwritten`・`refine-unwritten`）だけにします。

## 調べる仕事の流れ

1. 人が、知りたいことを書いた Issue に `next:research` を付ける。`type:spike` などの実装しない種類でもよい。並んだ `next:refine`・`next:implement` より先に始まり、始まると、どれも外れる。
2. Routine が調べ（[research.md](research.md)）、答えを Issue のコメントに書いて `researched` で終える。オーケストレーターは `next:human` を写し、次の進め方を 1 回コメントする。実装にも整えにも、自動では進まない。
3. もう一度調べさせるときは、`next:human` を残したまま `next:research` を付け直す。

段階が「広い」なら、信頼できる人の書いた Issue は、合図が無くても、リファインメントの回が「答えを出すだけ」と判断すれば調査に回る（[refine.md](refine.md) の「調査に回す」。1 つの Issue で 1 度だけ）。後は 2 と同じ。

## 直す仕事の流れ（Issue #51）

1. 実装の Routine が、ブランチを送って `/done` を `pr-created` で呼び、オーケストレーターが draft の PR を作る（PR を作る App の値が無いリポジトリでは、作り始める前に `blocked` で止まる。[implement.md](implement.md)）。オーケストレーターは外の番にする（PR を開いた出来事が先に届けば、それで。期限 4 時間。`OUTSIDE_DEADLINE_MS`。切れたらレビューを起こし直す `rereview`。Pullfrog の合否がもう通っていて CI だけを待っているときは、起こし直しても無駄なので起動せず、人の番にする）。
2. draft のまま、Pullfrog がレビューしてチェック `pullfrog-approval` を付け、CI のチェック `check` も流れる。
3. どちらかが失敗する（設定に無いチェックが落ちたときも。変更を求めるレビューが付いたときも。両方が通っていても、PR が土台と衝突したときも。Issue #237）と、オーケストレーターは AI の番にし、仕事を `fix` にして、回を 1 つ上げて Routine を起動する（関門は通さない。外の番も AI の番も同じ枠を使う）。
4. Routine（[fix.md](fix.md)）は、PR のブランチを取り、土台と衝突していれば土台を merge で取り込んで解き、指摘と落ちた検査を直して（draft のまま）ブランチに送り、指摘のスレッドに返事を書いて、`/done` を `fixed` で呼ぶ。オーケストレーターは外の番に戻す（期限 4 時間。直す前に通った commit は忘れる）。
5. 2〜4 をくり返す。直しが 3 回（`MAX_FIXES`。土台との衝突だけを理由にした直しは数えず、代わりに 1 時間に 1 回までにする）続いた後に、また失敗したら、オーケストレーターは人の番の前に見直し（`reassess`。[reassess.md](reassess.md)）を起動する。見直しの回は、直しを続ける（`fixed`）・PR を閉じて作り直す（`pr-created`。ブランチの末尾 `-r<n>`）・人に渡す（`blocked`）のどれかを決め、理由を Issue に残す。見直しは Issue ごとに 1 回（`MAX_REASSESS`。決めて終えた回だけを数える）で、続けても作り直しても、その後にまた上限で失敗したら、オーケストレーターは人の番にし、`state:needs-help` を写す。
6. PR の頭の commit で、`check`・`pr-title`・門のチェック（SonarQube Cloud・Socket・Codacy・CodeScene・Issue の結び `issue-link`・PR の大きさ `pr-size`。`src/flow/core/rules.ts` の `GATE_CHECKS`）と `pullfrog-approval` がどれも成功し、付いたほかのチェックと commit status も全部通ったら（`skipped`・`neutral` も通ったと読む。[director.md](../design/director.md) の「付いたチェックが全部通ったら Ready にする」）、オーケストレーターが PR を Ready for Review にする（Routine は起動しない）。GraphQL の `markPullRequestReadyForReview` を、GitHub への写しのキュー（github-sync）の受け手が呼ぶ。受け手は、呼ぶ前に PR を読み、まだ開いていて、頭がその commit で、draft のときだけ呼ぶ。影のときは呼ばない。オーケストレーターは外の番のまま、人の Approve を待つ（Approve 待ち。Issue #122。期限は持たず、`state:needs-help` にしない。Ready から 24 時間（`APPROVAL_REMIND_MS`）動かなければ、担当者に Slack の DM を 1 回送る。毎時のまとめにも「Approve を待っている PR」として出す。Approve 待ちは関門の枠を使わない）。
7. Mergify（`.mergify.yml`）は draft を入れない（`-draft`）。Ready になった PR を、Mergify が自分で列に入れ（`merge_protections_settings` の `auto_merge_conditions`。Issue #76）、`queue_rules` の条件（`check`・`pr-title`（PR の題の形）・門のチェック・`pullfrog-approval` の成功・変更を求めるレビューが 0。列の試しの PR でも確かめるマージの条件と規則の成功の条件には `pr-title`・`pullfrog-approval`・門のチェックを置かない。列の試しの PR では付かないことがある・流れるかを確かめていないため）が通ったら squash でマージする。`auto_merge_conditions` は `merge_protections` の規則が無いと効かないので、列に入れる PR に当たる規則を 1 つ置く（成功の条件は `check`）。チェックは付けた App まで縛る（`@github-actions/check`・`@github-actions/pr-title`・`@pullfrog/pullfrog-approval`）。列に入れるのは、このリポジトリのブランチから Routine のアカウントが出した PR で、ブランチの名前は問わない（人の名義の PR は、必須チェックで止める。番人のパス（`CODEOWNERS`）に当たるか、承認の要否のチェック `merge-approval` が成功でない PR は、持ち主の Approve を待つ。版の PR は外す。アカウントの設定を替えたら、`.mergify.yml` も合わせる。[../naming.md](../design/naming.md)）。Routine が bot 向けのコマンドで列に入れることはしない。マージされると、オーケストレーターは「終わり」にする。
8. Ready の後にチェックが失敗に変わったら、設定に無いチェックでも、直す仕事を起動する（draft には戻さない。マージの列に入っている間は、設定に無いチェックを読まない）。

決めたこと:

- 合否は `pullfrog-approval`（Pullfrog の App、slug `pullfrog` が付けたものだけ）で読む。名前と slug は `src/flow/core/rules.ts` にある。`pullfrog`（実行そのもののチェック）は合否には数えない（付いたほかのチェックと同じに数えるので、失敗すると直しの回になる）。`pullfrog-approval` が無く `pullfrog` だけが成功したときは、通ったとしない（外の番の期限で起こし直し、2 回で人の番）。
- 「指摘あり」は、`pullfrog-approval` の失敗（`failure`・`timed_out`）と、変更を求めるレビュー（`changes_requested`）の両方で受ける。指摘が無いときのレビューの種類（`APPROVED`・`COMMENTED`）は、どちらも番を動かさない。
- 直しの回数（台帳の `fixes`）は、関門を通って新しく着手するときに 0 に戻す。直した後に通っても戻さない（1 つの PR で 3 回まで。土台との衝突だけを理由にした直しは数えない）。
- 古い回の `fixed`（期限切れで出し直した後に届いた）は、回の番号が合わないので受け流す。
- 直しの AI の番の間に届いた、もう 1 つの失敗・PR の出来事は受け流す（その回の直しが読む・自分の `fixed` で外の番に戻す）。
- 直しの期限は、実装と同じ値（着手まで 15 分・取った後は 20 分で、生存の知らせで延びる。黙ったら出し直し、2 回で人の番）。
- 古い commit の結果は数えない。チェックの `head_sha` が、出来事の `pull_requests[].head.sha`（その時の PR の頭）と違えば、成功も失敗も番の出来事にしない。成功は、どの commit で通ったか（`head_sha`）が分からなければ数えない。オーケストレーターは、`check` と `pullfrog-approval` が通った commit を台帳（`ciSha`・`reviewSha`）に持ち、同じ commit になったときだけ Ready を頼む。

直しが止まった後（人の番。`blocked`・`failed`・上限・期限切れ）の続け方:

- オーケストレーターが期限切れで人の番にした（`state:needs-help` を写した）後に、PR の頭の commit で `check` と `pullfrog-approval` がどちらも通ったら、人がラベルを外さなくても、オーケストレーターが `state:needs-help` を外して（`state:working` に戻す）、PR を Ready にし、Approve 待ちに進める（Issue #122）。人が自分で付けた `state:needs-*`・人が AI に任せないと決めた後（`next:human` を付けた・`next:implement` を外した）・Routine が `blocked` で止めた人の番・直しの上限などの人の番は戻さない（台帳の `expiredHuman` で見分ける。この印を足す前から人の番にいる行は戻さない）。

- AI に直しを続けさせるときは、`state:needs-answer`・`state:needs-help` を外す（Issue #66）。オーケストレーターは、新しい PR を作らず、今ある PR の直し（`fix`）として起動する（`next:implement` が無い・`next:human` があるときは起動しない）。PR が閉じて人の番になったときだけ、実装（`implement`）からやり直す。
- 人が PR のブランチを直す。draft なら人が Ready にすると、Mergify が `check` と `pullfrog-approval` の成功でマージし、オーケストレーターは `merged` で終わりにする。

分かっていないこと: Pullfrog が止める指摘を出したときに、`pullfrog-approval` が `failure` になるか、レビューの種類が `CHANGES_REQUESTED` になるか（両方を受ける形にしてある）。通しの試しで確かめてから絞る。

## 古い回のセッションが降りる（Issue #65）

期限切れで出し直すと、前の回のセッションが動き続けることがあります（#61）。オーケストレーターは前の回の `/done` を 409 で断りますが、push と PR は止められません。そこで、セッションの中のフック（`.claude/hooks/owner-guard.mjs`。PreToolUse の Bash）が、外へ送るコマンドの前に本体の Worker の `POST /owner` に聞き、古い回なら、そのコマンドを断ります。

- 外へ送るコマンド: `git push`、PR を作る・変える `gh pr`（`create`・`edit`・`merge`・`ready`・`close`・`reopen`・`comment`・`review`）、書き込みの `gh api`（`-X` が `GET` 以外・`-X` 無しで `-f`/`-F`/`--input` がある・`graphql`）。ほかのコマンド（`ls`・`git status`・`gh pr view` など）は、本体の Worker に聞かずに通します。
- 断ると、道具の結果に「この回は古い（新しい回に進んだ）。何も送らずに終える。push・PR の作成と変更・/done をしない。」が返ります。
- 例外が 1 つあります。`/claim` の答えの `tools.review.mention` の文だけを、PR にコメントするコマンド（[implement.md](implement.md) の「レビューを頼む」の形そのまま）は、古い回でも通します。

断られたときの終わり方:

1. それ以上、何も送らない（push・PR の作成と変更・コメントをしない。言い換えたコマンドで回り込まない）。
2. `/done` も呼ばない。古い回の `/done` は、どのみち 409（`stale`）で受けられません。
3. 作業を短くまとめて、セッションを終える（今の回は、別のセッションが進めている）。

フックが聞く先は、`/tmp/claim.json` の `done_url` の隣の `/owner` です（回を取ったリポジトリの受け口）。使うのは、`done_url` が `$FACTORY_WORKER_URL` の直下か、その下の `/r/<owner>/<repo>/` のときだけで、ほかは `$FACTORY_WORKER_URL/owner` に聞きます（札と合言葉を、知らない送り先に送らない）。

フックが通すとき: 答えが `current`（今の回を取っている）・`unknown`（回を取ったことが無い）のとき、`FACTORY_WORKER_URL` が無い・`/tmp/claim.json` の回ごとの札も `FACTORY_CLAIM_KEY` も無いとき、本体の Worker に届かない・答えが遅い（2 秒）とき。自動で起動したものでないセッション（このリポジトリを開発するセッション）を止めないためです。

## 仕事を足すとき

1. `src/flow/core/types.ts` の `JOBS` に足す。
2. `src/flow/core/flow.json` の `jobs` に行を足し、その仕事が受ける終わり方の `ends[].jobs` に足す（新しい終わり方なら `DoneOutcome` と `ends` に足し、`migrations/` で `routine_dones` の CHECK を作り直す）。
3. このディレクトリに `<job>.md` を足し、`src/flow/guides.ts` に足す。指示文は貼り替えない。
