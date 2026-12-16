import { LABELS, OLD_LABELS } from "./labels.ts";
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

/** 外の番（PR のレビュー・CI を待つ）の期限 */
export const OUTSIDE_DEADLINE_MS = 30 * MINUTE_MS;

/**
 * 前の決まり（#51 より前）の直し待ち（人の番で期限のある行）が、直されないまま needs:help を写すまでの長さ。
 * 今の決まりは直し待ちを作らない（指摘は AI の番の直し fix にする）。前から台帳にある行のためだけに残す
 */
export const FIX_DEADLINE_MS = 30 * MINUTE_MS;

/**
 * Pullfrog の合否が通った後、Mergify のマージを待つ期限。切れたら人の番にして needs:help を写す
 * （通った後に起こし直しても無駄なので、外の番の期限 OUTSIDE_DEADLINE_MS の出し直しはしない）。
 * Mergify は待ち行列で CI を流し直すことがあるので、外の番の期限より長くする
 */
export const MERGE_DEADLINE_MS = 60 * MINUTE_MS;

/** 1 つの PR で起動する直し（fix）の回数の上限。これだけ直しても、また失敗したら人の番にして needs:help を写す */
export const MAX_FIXES = 3;

/**
 * 人ごとの作業中（AI の番）の Issue の数の上限の既定（Issue #125。外の番・人の番は数えない）。
 * 環境変数 WIP_LIMIT_PER_OWNER で替えられ、全体の上限 WIP_LIMIT_TOTAL も置ける（core/ports.ts。docs/routines.md）
 */
export const WIP_LIMIT = 3;

/** この回数だけ期限切れが続いたら、人の番にする（着手しない期限切れ・着手した後に黙った期限切れを、それぞれ数える） */
export const MAX_EXPIRED = 2;

/**
 * 指揮が写す「今の番を表すラベル」の組（Issue #66）。写すときは、付ける 1 つのほかを、すべて外す（旧ラベルも外す）。
 * 写しは「この Issue の番のラベルはこれ 1 つ」という形なので、新しい写しだけを書けば足り、古い写しは捨ててよい。
 * refine も含む（整えの回を取ったら外す。人の番から整えの待ちに戻すときだけ、指揮が付け直す）。
 * implement:auto・implement:interactive は含まない（人も付ける。指揮は整え終えたときに付けるだけで、外さない）。
 */
export const STATUS_LABELS: readonly StatusLabel[] = [
  LABELS.ready,
  LABELS.inProgress,
  LABELS.answer,
  LABELS.help,
  LABELS.refine,
  ...(Object.keys(OLD_LABELS) as StatusLabel[]),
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
 * 旧ラベル refine:auto も同じに読む（core/labels.ts）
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
