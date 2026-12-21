import { LABELS } from "./labels.ts";
import type { StatusLabel } from "./types.ts";

const MINUTE_MS = 60_000;

/** 関門を通ってから、Routine が回を取るまでの期限 */
export const START_DEADLINE_MS = 15 * MINUTE_MS;

/**
 * AI の番の期限（回を取った後）。知らせ（生存）が届くたびに、届いた時刻からこの長さに延ばす。
 * 20 分にした根拠: 本物の otel_events で、同じセッションの道具の結果と API の呼び出しの間隔は、
 * 中央値約 2 秒・99% 点約 42 秒・作業中の最大約 135 秒だった。前景の道具 1 回の長さの上限（Bash の 10 分）に、
 * 生存の間引き（1 分に 1 回）と OTLP の送りの遅れを足しても収まる長さにした（docs/results/cloudflare-factory-poc.md）
 */
export const AI_DEADLINE_MS = 20 * MINUTE_MS;

/**
 * PR を開いた実装の回が /done を送るまで、PR をその回に任せる長さ。起点は、その PR を係が初めて見た時刻で、push や生存の
 * 知らせでは延ばさない（任せている間は、衝突など回に届かない事実を読んでも動かない）。5 分にした根拠: 本物の記録で、PR が
 * 開いてから /done が届くまでは 85 件で最長 10.8 秒だった。その約 30 倍
 */
export const HANDOVER_GRACE_MS = 5 * MINUTE_MS;

const HOUR_MS = 60 * MINUTE_MS;

/**
 * 外の番（PR のレビュー・CI を待つ）の期限。MAX_EXPIRED 回続けて切れたら人の番にする。
 * 4 時間にした根拠: 本番の開発の流れ（Issue 16 本・PR 16 本）を流し直した実測で、PR で何も起きないいちばん長い間は
 * 中央値 160 分・最大 764 分、最初のレビューまでは中央値 5 分・最大 182 分だった。30 分では、ふつうに待っている PR を
 * 起こし直してしまう。4 時間なら、最初のレビューの最大（約 3 時間）を 1 回で待て、2 回（8 時間）は、何も起きない間の
 * 中央値（160 分）の 3 倍になる。最大（約 13 時間）の PR は、2 回めで人の番になりうるが、
 * 頭の commit でチェックが両方通れば、係が人待ちを解いて Approve 待ちに進める（core/plan.ts）
 */
export const OUTSIDE_DEADLINE_MS = 4 * HOUR_MS;

/**
 * Approve 待ちは期限で人の番にしない（Ready から Approve まで、本番の実測で中央値 53 分・最大 696 分。60 分の期限では、
 * ほぼすべての PR が人の番になった）。代わりに、人が忘れていないかを、Approve 待ちに入るごとに 1 回だけ DM で知らせる
 */
export const APPROVAL_REMIND_MS = 24 * HOUR_MS;

/**
 * 理由のある人待ちが続いたとき、持ち主に Slack の DM をもう一度だけ送るまでの長さ。暦の 24 時間（土日も数える）。
 * 人待ちに入るごとに 1 回だけ。その後は毎時のまとめだけ
 */
export const HUMAN_REMIND_MS = 24 * HOUR_MS;

/** 1 つの PR で起動する直しの回数の上限。これだけ直しても、また失敗したら人の番にする */
export const MAX_FIXES = 3;

/**
 * 人ごとの作業中の Issue の数の上限の既定（WIP_LIMIT_PER_OWNER。core/ports.ts）。Approve 待ちは数えない。
 * Approve 待ちから直しに戻ると、関門を通らずに枠を使うので、一時的に上限を超えることがある
 */
export const WIP_LIMIT = 3;

/** この回数だけ期限切れが続いたら人の番にする（着手しない期限切れ・着手した後に黙った期限切れを、それぞれ数える） */
export const MAX_EXPIRED = 2;

/**
 * 同じ仕事の回がこの回数だけ続けて blocked で終えたら、答え待ちでなく助けの人待ち（answer-loop）にする（答えても同じ所で
 * 止まり続けるのは、問いと答えのやり取りでは片付かない）
 */
export const MAX_BLOCKED = 3;

/**
 * 指揮が付ける・外すことのある、状態と番を表すラベル。写しの受け手が受けてよいラベルの検査に使う。
 * next:implement・next:human は含まない（WRITTEN_LABELS で足す）。
 */
export const STATUS_LABELS: readonly StatusLabel[] = [
  LABELS.working,
  LABELS.answer,
  LABELS.help,
  LABELS.refine,
];

/** 送り手が指揮のこれらのラベルの出来事は、番の出来事にしない */
export const WRITTEN_LABELS: readonly StatusLabel[] = [
  ...STATUS_LABELS,
  LABELS.implement,
  LABELS.human,
];

/**
 * 起動を待つ長さの上限。起動の上限（429）や 5xx で /fire を遅らせている回は、着手の期限で出し直さずに待つが、
 * 最初に起動を試みてからこの長さを過ぎたら、起動をあきらめて人の番にする（state:needs-help を写す）
 */
export const MAX_FIRE_WAIT_MS = 60 * MINUTE_MS;

/**
 * .github/workflows/pr-title.yml のジョブ（PR の題の形）。Trunk の列の試しの PR では流さない（skipped）ので、
 * main の必須チェック（.github/rulesets/main-checks.json）にだけ置き、列の試しで待つチェック（.trunk/trunk.yaml）には置かない
 */
export const TITLE_CHECK_NAME = "pr-title";

/**
 * .github/workflows/ci.yml・pr-title.yml のジョブ。これらが失敗したときだけ、外の番から AI の番に戻す。
 * 環境変数で替えられる（core/naming.ts）
 */
export const CI_CHECK_NAMES: readonly string[] = ["check", TITLE_CHECK_NAME];

/**
 * この名前のチェックでも、この App が付けたものでなければ数えない。同じ App の実行そのもののチェック（`pullfrog`）は数えない。
 * main の必須チェックの名前と App も、これに合わせる（test/core/merge-queue.test.ts が確かめる）。Pullfrog は列の試しの PR を
 * 見ないことがあるので、列の試しで待つチェックには置かない（PR #622）
 */
export const PULLFROG_CHECK_NAME = "pullfrog-approval";
export const PULLFROG_APP_SLUG = "pullfrog";

/**
 * CI のほかに、成功を求める App のチェック（main の必須チェック .github/rulesets/main-checks.json にもある）。付けた App まで縛り、
 * 失敗したら CI と同じく AI の番に戻す。列の試しの PR で流れるかを確かめていないので、列の試しで待つチェックには置かない
 * （test/core/merge-queue.test.ts が確かめる）。Socket の Project Report は知らせだけなので数えない。CodeQL は GitHub の code scanning の
 * 既定の設定（ワークフローを置かない）で、合否のチェックは github-advanced-security の App が付ける（解析の Analyze の実行は数えない）。
 * 版の PR（release-please）は GITHUB_TOKEN で作るので Actions が動かず、CI・SonarQube Cloud・CodeQL が付かない。版の PR は持ち主が
 * Trunk の `/trunk merge --direct` で出し、列で CI を通してから、必須チェックを迂回してマージする（docs/runbooks/deploy.md）。
 * Aikido は PR の検査の App（aikido-pr-checks）が付け、設定は Aikido の画面にしか無い。その「Disable checks on draft Pull Requests」を
 * 入れると draft では skipped になり、まだと読むので、係は Routine の draft の PR を Ready にできない（切っておく）
 */
export const GATE_CHECKS: readonly { name: string; appSlug: string }[] = [
  { name: "SonarCloud Code Analysis", appSlug: "sonarqubecloud" },
  { name: "Socket Security: Pull Request Alerts", appSlug: "socket-security" },
  { name: "CodeQL", appSlug: "github-advanced-security" },
  { name: "Aikido Security: check code", appSlug: "aikido-pr-checks" },
];

/**
 * 係の PR の作者。指揮が PR を作る GitHub App（`GITHUB_PR_APP_ID`）の bot。環境変数で替えられる既定（core/naming.ts）。
 * Ready になったら Trunk の列に出すのは、この作者の PR と持ち主の PR だけ（.github/workflows/merge-queue.yml）。
 * ワークフローの条件は Worker の変数を読めないので、両方に書く（test/core/merge-queue.test.ts・naming.test.ts が確かめる）。
 */
export const ROUTINE_PR_AUTHOR = "factory-coding-agent-pr[bot]";

/**
 * マージの列のチェックの名前（Mergify が PR の頭の commit に付ける）と、「列のテストで落ちて外れた」と読む題
 * （チェックの `output.title` の頭）。どちらも環境変数で替えられる既定（core/naming.ts）。待っているだけ
 * （「Waiting for queue conditions to match」）・人が外した（「Dequeued — pull request dequeued」）・
 * 条件が外れた（「Dequeued — queue conditions no longer match」）は、落ちたと読まない
 */
export const MERGE_QUEUE_CHECK = "Mergify Merge Queue";
export const MERGE_QUEUE_FAILED_TITLES: readonly string[] = ["Dequeued — checks failed"];

/**
 * 列から外れたと読む題のうち、落ちた題（MERGE_QUEUE_FAILED_TITLES）のほかのもの。本物で、列の試しの CI が Mergify の時間切れに
 * 掛かると、この題で外れ、頭の commit が合格のまま止まった（PR #464）。人が外した・条件が外れたは入れない（人の意図・直しの流れ）
 */
export const MERGE_QUEUE_LEFT_TITLES: readonly string[] = ["Dequeued — checks timeout"];

/**
 * 係が土台の取り込み（update-branch）を頼んでから、頭の commit が替わるのを待つ長さ。GitHub の取り込みは数秒で済むので、
 * 過ぎても替わらなければ、取り込めなかったとして人待ちにする
 */
export const REQUEUE_HOLD_MS = 10 * MINUTE_MS;

/** この書き手の「変更を求める」レビューは、書き込みの権限の有無にかかわらず数える */
export const PULLFROG_REVIEWER = "pullfrog[bot]";

/**
 * 「変更を求める」レビューを数える書き手の、リポジトリとの関わり（レビューの author_association）。
 * 書き込みの権限のある人だけ（ほかの人のレビューで、直す仕事を起動しない）
 */
export const REVIEW_WRITERS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/**
 * author_association が REVIEW_WRITERS でない書き手について、GitHub に聞いた権限（collaborators/{username}/permission の
 * role_name。無ければ permission）のうち、書き込みの権限として数えるもの。
 * 組織のリポジトリでは、籍を非公開にした内の人の author_association が CONTRIBUTOR・NONE で届くことがあるため
 */
export const WRITE_ROLES: readonly string[] = ["admin", "maintain", "write"];

/** GitHub に聞いた書き手の権限を、指揮が覚えておく間（この間は同じ人について聞き直さない） */
export const PERMISSION_CACHE_MS = 60 * 60 * 1000;
