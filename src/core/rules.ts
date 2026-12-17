import { LABELS } from "./labels.ts";
import type { StatusLabel } from "./types.ts";

const MINUTE_MS = 60_000;

/** 関門を通ってから、Routine が回を取るまでの期限 */
export const START_DEADLINE_MS = 15 * MINUTE_MS;

/**
 * AI の番の期限（回を取った後）。知らせ（生存）が届くたびに、届いた時刻からこの長さに延ばす。
 * 20 分にした根拠（#48）: 本物の otel_events で、同じセッションの道具の結果と API の呼び出しの間隔は、
 * 中央値約 2 秒・99% 点約 42 秒・作業中の最大約 135 秒だった。前景の道具 1 回の長さの上限（Bash の 10 分）に、
 * 生存の間引き（1 分に 1 回）と OTLP の送りの遅れを足しても収まる長さにした（docs/results/cloudflare-factory-poc.md）
 */
export const AI_DEADLINE_MS = 20 * MINUTE_MS;

const HOUR_MS = 60 * MINUTE_MS;

/**
 * 外の番（PR のレビュー・CI を待つ）の期限。切れるとレビューの起こし直し（rereview）を起動し、MAX_EXPIRED 回続いたら人の番にする。
 * 4 時間にした根拠（Issue #120 の B2・#122）: 本番の開発の流れ（Issue 16 本・PR 16 本）を流し直した実測で、PR で何も起きない
 * いちばん長い間は中央値 160 分・最大 764 分、最初のレビューまでは中央値 5 分・最大 182 分だった。前の 30 分では、ふつうに
 * 待っている PR を起こし直し、2 回（1 時間）で人の番にしていた。4 時間なら、最初のレビューの最大（約 3 時間）を 1 回で待て、
 * 2 回（8 時間）は、何も起きない間の中央値（160 分）の 3 倍になる。最大（約 13 時間）の PR は、2 回めで人の番になりうるが、
 * 頭の commit でチェックが両方通れば、係が人待ちを解いて Approve 待ちに進める（core/plan.ts）
 */
export const OUTSIDE_DEADLINE_MS = 4 * HOUR_MS;

/**
 * Approve 待ち（PR の頭の commit で CI と Pullfrog の合否が通り、Ready にした後）が、動かないまま担当者に DM を 1 回送るまでの長さ
 * （Issue #122）。Approve 待ちは期限で人の番にしない（Ready から Approve まで、本番の実測で中央値 53 分・最大 696 分。前の
 * マージ待ちの期限 60 分では、ほぼすべての PR が人の番になっていた）。人が忘れていないかを、Approve 待ちに入るごとに 1 回だけ知らせる
 */
export const APPROVAL_REMIND_MS = 24 * HOUR_MS;

/**
 * 理由のある人待ちが続いたとき、持ち主に Slack の DM をもう一度だけ送るまでの長さ（Issue #197）。暦の 24 時間（土日も数える）。
 * 人待ちに入るごとに 1 回だけ。その後は毎時のまとめだけ
 */
export const HUMAN_REMIND_MS = 24 * HOUR_MS;

/** 1 つの PR で起動する直し（fix）の回数の上限。これだけ直しても、また失敗したら人の番にして needs:help を写す */
export const MAX_FIXES = 3;

/**
 * 人ごとの作業中（AI の番と、Approve 待ちでない外の番）の Issue の数の上限の既定（Issue #125）。Approve 待ち（外の番で passed。
 * Issue #122）は数えない。Approve 待ちから直しに戻ると、関門を通らずに枠を使うので、一時的に上限を超えることがある。
 * 環境変数 WIP_LIMIT_PER_OWNER で替えられ、全体の上限 WIP_LIMIT_TOTAL も置ける（core/ports.ts。docs/routines.md）
 */
export const WIP_LIMIT = 3;

/** この回数だけ期限切れが続いたら、人の番にする（着手しない期限切れ・着手した後に黙った期限切れを、それぞれ数える） */
export const MAX_EXPIRED = 2;

/**
 * 指揮が付ける・外すことのある、状態と番を表すラベルの組（Issue #66）。今の決め方（plan）での使われ方:
 * status:in-progress と needs:* は、係が番として持つ（label-of.ts の OWN_LABELS。付ける 1 つのほかを外す）。
 * status:ready は、整えの回が終わったときに 1 度だけ付け、Issue が閉じたとき・係の PR がマージされて Issue が開いたままの
 * ときに外す（Issue #155・#310・#353）。refine は、整えの回を取ったとき・Issue が閉じたときに外す（付け直さない）。
 * implement:auto・implement:interactive は含まない（WRITTEN_LABELS で足す）。写しの受け手が受けてよいラベルの検査に使う。
 */
export const STATUS_LABELS: readonly StatusLabel[] = [
  LABELS.ready,
  LABELS.inProgress,
  LABELS.answer,
  LABELS.help,
  LABELS.refine,
];

/** 指揮が書くラベルのすべて（番のラベルの組と implement:*）。送り手が指揮のこれらの出来事は、番の出来事にしない */
export const WRITTEN_LABELS: readonly StatusLabel[] = [
  ...STATUS_LABELS,
  LABELS.auto,
  LABELS.interactive,
];

/**
 * 起動を待つ長さの上限。起動の上限（429）や 5xx で /fire を遅らせている回は、着手の期限で出し直さずに待つが、
 * 最初に起動を試みてからこの長さを過ぎたら、起動をあきらめて人の番にする（needs:help を写す）
 */
export const MAX_FIRE_WAIT_MS = 60 * MINUTE_MS;

/**
 * 人が付けるラベル。これが付いた Issue は、指揮が「整える仕事（refine）」から進める（Issue を開いたときに付いていても、後から付けても）。
 * 外すと、まだ整えに着手していなければ人の番に戻す。整えの回を取ったら、指揮が外す（番のラベルの写しで）。
 */
export const REFINE_LABEL = LABELS.refine;

/**
 * CI のチェックの名前の既定（.github/workflows/ci.yml のジョブ）。これらが失敗したときだけ、外の番から AI の番に戻す。
 * 環境変数 CI_CHECK_NAMES で替えられる（core/naming.ts。docs/naming.md）
 */
export const CI_CHECK_NAMES: readonly string[] = ["check"];

/**
 * Pullfrog の合否のチェックの名前と、それを付ける GitHub App の slug。この名前のチェックでも、この App が付けたものでなければ数えない。
 * 成功 → 通った（CI の check も同じ commit で通ったら、PR を Ready にしてマージ待ち）、失敗 → 指摘あり（直す）。同じ App の実行そのもののチェック（`pullfrog`）は数えない。
 * `.mergify.yml` の条件のチェックの名前も、これに合わせる（test/core/fix.test.ts が確かめる）
 */
export const PULLFROG_CHECK_NAME = "pullfrog-approval";
export const PULLFROG_APP_SLUG = "pullfrog";

/**
 * 係の Routine が PR を作る GitHub のアカウントの login（今は持ち主のアカウント。本番では bot にする）。
 * `.mergify.yml` の `author=` を、これに合わせる（test/core/harden.test.ts が確かめる）。Mergify の設定は変数を読めないので、両方に書く。
 * これは既定で、環境変数 ROUTINE_PR_AUTHOR で替えられる（core/naming.ts。docs/naming.md）
 */
export const ROUTINE_PR_AUTHOR = "namu112358";

/**
 * マージの列のチェックの名前（Mergify が PR の頭の commit に付ける。Issue #270）と、「列のテストで落ちて外れた」と読む題
 * （チェックの `output.title` の頭）。どちらも既定で、環境変数 MERGE_QUEUE_CHECK・MERGE_QUEUE_FAILED_TITLES で替えられる
 * （core/naming.ts。docs/naming.md）。待っているだけ（「Waiting for queue conditions to match」）・人が外した
 * （「Dequeued — pull request dequeued」）・条件が外れた（「Dequeued — queue conditions no longer match」）は、落ちたと読まない
 */
export const MERGE_QUEUE_CHECK = "Mergify Merge Queue";
export const MERGE_QUEUE_FAILED_TITLES: readonly string[] = ["Dequeued — checks failed"];

/** Pullfrog のレビューの書き手の login。この書き手の「変更を求める」レビューは、書き込みの権限の有無にかかわらず数える */
export const PULLFROG_REVIEWER = "pullfrog[bot]";

/**
 * 「変更を求める」レビューを数える書き手の、リポジトリとの関わり（レビューの author_association）。
 * 書き込みの権限のある人だけ（ほかの人のレビューで、直す仕事を起動しない）
 */
export const REVIEW_WRITERS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/**
 * author_association が REVIEW_WRITERS でない書き手について、GitHub に聞いた権限（collaborators/{username}/permission の
 * role_name。無ければ permission）のうち、書き込みの権限として数えるもの（Issue #118）。
 * 組織のリポジトリでは、籍を非公開にした内の人の author_association が CONTRIBUTOR・NONE で届くことがあるため
 */
export const WRITE_ROLES: readonly string[] = ["admin", "maintain", "write"];

/** GitHub に聞いた書き手の権限を、指揮が覚えておく間（ミリ秒。この間は同じ人について聞き直さない。Issue #118） */
export const PERMISSION_CACHE_MS = 60 * 60 * 1000;
