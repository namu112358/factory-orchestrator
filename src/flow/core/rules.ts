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
 * PR を開いた実装の回が /done を送るまで、PR をその回に任せる長さ。起点は、その PR を初めて見た時刻で、push や生存の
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
 * 頭の commit でチェックが両方通れば、オーケストレーターが人待ちを解いて Approve 待ちに進める（core/plan.ts）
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

/**
 * 1 つの PR で起動する直しの回数の上限。これだけ直しても、また失敗したら人の番にする。土台との衝突だけを理由に頼んだ直しは
 * 数えない（土台が進むと起きるもので、PR の中身が直らないことを表さないため）
 */
export const MAX_FIXES = 3;

/** 土台との衝突だけを理由にした直しを、1 つの PR で続けて頼むときに空ける長さ。前の衝突の直しを頼んだ時刻から数える */
export const CONFLICT_FIX_GAP_MS = HOUR_MS;

/**
 * 直しが MAX_FIXES に達した後に挟む見直し（仕事 reassess）の、Issue ごとの回数の上限。数えるのは、決めて終えた回（続けて直した
 * fixed・作り直した pr-created）だけ。上限の後は人の番（fix-limit）。続けると決めても直しの回数は数え直さないので、続けた後に
 * また落ちたら人の番になる（何度でも見直して続ける、とならないよう、慎重な側にした）
 */
export const MAX_REASSESS = 1;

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
 * オーケストレーターが付ける・外すことのある、状態と番を表すラベル。写しの受け手が受けてよいラベルの検査に使う。
 * next:implement・next:human は含まない（WRITTEN_LABELS で足す）。
 */
export const STATUS_LABELS: readonly StatusLabel[] = [
  LABELS.working,
  LABELS.answer,
  LABELS.help,
  LABELS.refine,
];

/** 送り手がオーケストレーターのこれらのラベルの出来事は、番の出来事にしない */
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
 * .github/workflows/pr-title.yml のジョブ（PR の題の形）。Mergify の列の試しの PR では流さない（skipped）ので、
 * `.mergify.yml` では元の PR で確かめる列に入れる条件にだけ置き、列の試しの PR でも確かめるマージの条件と規則の成功の条件には置かない
 */
export const TITLE_CHECK_NAME = "pr-title";

/**
 * .github/workflows/ci.yml・pr-title.yml のジョブ。これらが失敗したときだけ、外の番から AI の番に戻す。
 * 環境変数で替えられる（core/naming.ts）
 */
export const CI_CHECK_NAMES: readonly string[] = ["check", TITLE_CHECK_NAME];

/**
 * オーケストレーターの App が書く、承認の要否のチェック（src/dispatch/approval-check.ts）。success でなければ、`.mergify.yml` が
 * 持ち主の Approve を待つ。失敗ではなく承認の待ちなので、AI に直させるチェック（CI_CHECK_NAMES）には入れない
 */
export const APPROVAL_CHECK_NAME = "merge-approval";

/** オーケストレーターの App が書く、人の Approve のほかに付いたチェックが全部通ったかのチェック（src/dispatch/checks-passed.ts） */
export const CHECKS_PASSED_NAME = "checks-passed";

/**
 * この名前のチェックでも、この App が付けたものでなければ数えない。同じ App の実行そのもののチェック（`pullfrog`）は、合否には数えない。
 * `.mergify.yml` の条件のチェックの名前も、これに合わせる（test/core/fix.test.ts が確かめる）。Pullfrog は列の試しの PR を
 * 見ないことがあるので、`.mergify.yml` では元の PR で確かめる列に入れる条件にだけ置く（PR #622）。
 * リポジトリごとの設定 REVIEW_CHECK で替えられる既定（repository/core/naming.ts）
 */
export const PULLFROG_CHECK_NAME = "pullfrog-approval";
export const PULLFROG_APP_SLUG = "pullfrog";

export const SONAR_CHECK = { name: "SonarCloud Code Analysis", appSlug: "sonarqubecloud" } as const;

/**
 * CI のほかに、成功を求める門のチェック（App のチェックと、Issue の結びと、PR の大きさ。`.mergify.yml` の main の必須チェックの規則と同じもの）。付けた App まで縛り、
 * 失敗したら CI と同じく AI の番に戻す。列の試しの PR で流れるかを確かめていないので、列の試しでも確かめる条件には置かない
 * （test/core/fix.test.ts が確かめる）。Socket の Project Report は知らせだけなので数えない。CodeQL（code scanning の既定の設定）は
 * 求めない。PR を開いた最初の push で走らないことがあり、チェックが付かないまま、次の push までマージが止まった（PR #851・#871・#877）。
 * `release` は版の PR（release-please）にも求めるか。版の PR では CI を流さない（ci.yml）ので、CI から解析を送る SonarQube Cloud は付かない。
 * Aikido（PR の検査の App。aikido-pr-checks）も求めない。Aikido の側でスキャンが始まらず、チェックが付かないままマージが止まった
 * （PR #895）。設定は Aikido の画面にしか無く、ここからは直せない
 * `issue-link`（PR が Issue に結ばれているか。.github/workflows/issue-link.yml）と `pr-size`（400 行を超えた PR に、分けられない根拠が
 * あるか。.github/workflows/pr-size.yml）は CI と同じ App が付けるが、CI_CHECK_NAMES でなくここに置く。
 * 入れていないリポジトリで、付かないチェックを待たせないため（ここのものは、付いたことのあるリポジトリでだけ欠けを数える）
 * Codacy は、指摘があると failure でなく action_required で終わる。コードを直せば通るので、`failsWith` で失敗と読む（ほかのチェックの
 * action_required は、人の承認待ち）。CodeScene の名前の `(main)` は CodeScene の側が付ける（ほかの名前で付くリポジトリでは数えない）
 */
export const GATE_CHECKS: readonly {
  name: string;
  appSlug: string;
  release: boolean;
  failsWith?: string;
}[] = [
  { ...SONAR_CHECK, release: false },
  { name: "Socket Security: Pull Request Alerts", appSlug: "socket-security", release: true },
  {
    name: "Codacy Static Code Analysis",
    appSlug: "codacy-production",
    release: false,
    failsWith: "action_required",
  },
  {
    name: "CodeScene Code Health Review (main)",
    appSlug: "codescene-access",
    release: false,
  },
  { name: "issue-link", appSlug: "github-actions", release: false },
  { name: "pr-size", appSlug: "github-actions", release: false },
];

/**
 * PR の危なさを Claude に判定させるジョブ（GitHub Actions）。危ないという判定でも成功で終わり、失敗は、判定できなかったことを表す。
 * 続けて落ちたら知らせる（src/reconcile/judge-watch.ts）
 */
export const JUDGE_CHECK_NAMES: readonly string[] = ["risk-classify"];

/**
 * PR の題と本文だけを直せば通るチェック。直しても commit が替わらないので（`pr-size` は、分けて直せば替わる）、ほかの失敗と見分ける（director/core/reassess.ts の fixNext）
 */
export const BODY_CHECKS: readonly string[] = [TITLE_CHECK_NAME, "issue-link", "pr-size"];

/**
 * AI が作った PR の作者。オーケストレーターが PR を作る GitHub App の bot。環境変数で替えられる既定（core/naming.ts）。
 * Mergify が列に入れるのは、この作者の PR と版の PR だけ（人の名義の PR は、必須チェックで止める）。
 * `.mergify.yml` の `author=` を、これに合わせる（test/core/harden.test.ts が確かめる）。Mergify の設定は変数を読めないので、両方に書く。
 */
export const ROUTINE_PR_AUTHOR = "n-factory-orchestrator[bot]";

/**
 * オーケストレーターが土台の取り込み（update-branch）を頼んでから、頭の commit が替わるのを待つ長さ。GitHub の取り込みは数秒で済むので、
 * 過ぎても替わらなければ、取り込めなかったとして人待ちにする
 */
export const REQUEUE_HOLD_MS = 10 * MINUTE_MS;

/**
 * AI が作った PR の CI とレビューが通ってから、門のチェック（GATE_CHECKS）のどれかが付かないまま、この長さが過ぎたら、オーケストレーターが頭の
 * commit を替えて、チェックを始めさせ直す。App のチェックは CI と同じ頃に付くので、過ぎても付かなければ、解析が始まっていないと読む
 * （CodeQL の既定の設定で、PR を開いた push で解析が始まらなかった。Issue #878）。頭が替わるまで、App は解析し直さない
 */
export const GATE_MISSING_MS = 15 * MINUTE_MS;

/** 動かし直しても門のチェックが付かないときの、次の動かし直しまでの間隔（GATE_MISSING_MS から倍に延ばす）の上限 */
export const GATE_RETRY_MAX_MS = 24 * 60 * MINUTE_MS;

/** この回数だけ動かし直しても門のチェックが付かなければ、次の動かし直しと一緒に、人にも 1 回知らせる */
export const GATE_RETRY_TELL = 3;

/**
 * 門のチェック（GATE_CHECKS）を、そのリポジトリの PR に最後に付いてからこの長さの間だけ、付くはずのものと数える。GATE_CHECKS は
 * 全リポジトリ共通なので、入れていない App のチェックを欠けたと読まないため。App を外したリポジトリは、過ぎれば数えなくなる
 */
export const GATE_KNOWN_MS = 7 * 24 * 60 * MINUTE_MS;

/** Pullfrog のレビューの本文から指摘の件数を数えるときの書き手（github/core/pulls.ts） */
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

/** GitHub に聞いた書き手の権限を、オーケストレーターが覚えておく間（この間は同じ人について聞き直さない） */
export const PERMISSION_CACHE_MS = 60 * 60 * 1000;
