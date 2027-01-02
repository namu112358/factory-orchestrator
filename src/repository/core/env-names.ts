/**
 * Worker が読む秘密の値・変数の名前の表と、足りない名前の判定。新しいリポジトリへ配るときに、入れ忘れた秘密の値が分かるように
 * するための 1 か所の表。判定は `GET /state` の `missingEnv` に出る（名前だけ。値は出さない）。
 * バインディング（DB・DIRECTOR・Queue）は表に入れない。
 * `required` の秘密の値は、wrangler.jsonc の `secrets.required` と同じ（test/core/env-names.test.ts で縛る）。
 * どれか 1 組があれば足りる値（EITHER）は、表では optional にし、組がどれもそろわないときに足りないと数える。
 * `src/` の `env.<名前>` は、すべてこの表にある（同じテストで縛る）。
 */

import { byCodeUnit } from "../../flow/core/order.ts";
import type { EnvName } from "./env-name.ts";

export const ENV_NAMES: readonly EnvName[] = [
  // 必ず要る秘密の値（wrangler.jsonc の secrets.required）
  {
    name: "GITHUB_WEBHOOK_SECRET",
    kind: "secret",
    need: "required",
    use: "GitHub の Webhook の署名を確かめる",
  },
  { name: "SIGNAL_KEY", kind: "secret", need: "required", use: "POST /signal の鍵" },
  { name: "STATE_READ_KEY", kind: "secret", need: "required", use: "GET /state の読むだけの鍵" },
  {
    name: "ROUTINE_CLAIM_KEY",
    kind: "secret",
    need: "required",
    use: "POST /claim・POST /owner の鍵",
  },
  // GitHub に書く資格。下の GitHub App の 2 つとどちらか（EITHER）
  {
    name: "GITHUB_WRITE_TOKEN",
    kind: "secret",
    need: "optional",
    use: "GitHub にラベル・コメントを書くトークン（GitHub App で書けないときの倒し先）",
  },
  // 機能を使うときだけ要る秘密の値
  {
    name: "GITHUB_READ_TOKEN",
    kind: "secret",
    need: "optional",
    use: "オーケストレーターの見直し・毎時の突き合わせで GitHub を読むトークン",
  },
  // 2 つで 1 組。あれば個人のトークンより先に使う（非公開のリポジトリのチェックの結果は、App でしか読めない）
  {
    name: "GITHUB_APP_ID",
    kind: "var",
    need: "optional",
    use: "GitHub を読み書きする GitHub App の ID",
  },
  {
    name: "GITHUB_ACCOUNT",
    kind: "var",
    need: "optional",
    use: "対象の GitHub のアカウント（GITHUB_APP_ID を置かず、管理画面から作った App で動く Worker に置く）",
  },
  {
    name: "GITHUB_APP_PRIVATE_KEY",
    kind: "secret",
    need: "optional",
    use: "GitHub を読み書きする GitHub App の秘密鍵（PEM）",
  },
  {
    name: "GITHUB_PR_APP_ID",
    kind: "var",
    need: "optional",
    use: "AI の PR を作る GitHub App の ID",
  },
  {
    name: "GITHUB_PR_APP_PRIVATE_KEY",
    kind: "secret",
    need: "optional",
    use: "AI の PR を作る GitHub App の秘密鍵（PEM）",
  },
  { name: "OTLP_KEY", kind: "secret", need: "optional", use: "OpenTelemetry の受け口の鍵" },
  {
    name: "SESSION_PULL_KEY",
    kind: "secret",
    need: "optional",
    use: "POST /pull・POST /work の鍵（人と進めるセッションの PR を App が作る・作業の種類を受ける）",
  },
  // 5 つそろったときだけ Axiom へ流す（docs/runbooks/axiom.md）。秘密はトークンだけ
  { name: "AXIOM_DOMAIN", kind: "var", need: "optional", use: "Axiom の取り込み先のドメイン" },
  { name: "AXIOM_TOKEN", kind: "secret", need: "optional", use: "Axiom に書くトークン" },
  // 実行時カバレッジ（src/telemetry/coverage.ts。docs/runbooks/fallow.md）
  {
    name: "BEACON_API_KEY",
    kind: "secret",
    need: "optional",
    use: "Fallow Cloud に実行時カバレッジを送る鍵",
  },
  {
    name: "AXIOM_DATASET_LOGS",
    kind: "var",
    need: "optional",
    use: "Axiom のログのデータセット",
  },
  {
    name: "AXIOM_DATASET_TRACES",
    kind: "var",
    need: "optional",
    use: "Axiom のトレースのデータセット",
  },
  {
    name: "AXIOM_DATASET_METRICS",
    kind: "var",
    need: "optional",
    use: "Axiom のメトリクスのデータセット",
  },
  { name: "SLACK_BOT_TOKEN", kind: "secret", need: "optional", use: "人待ちの Slack の知らせ" },
  {
    name: "SLACK_SIGNING_SECRET",
    kind: "secret",
    need: "optional",
    use: "POST /slack の署名の秘密の値（無ければ全部断る）",
  },
  // ID は漏れてもなりすませないので変数
  {
    name: "SLACK_USERS",
    kind: "var",
    need: "optional",
    use: "Slack の知らせのログイン名 → 利用者の ID",
    hidden: true,
  },
  {
    name: "SLACK_DIGEST_CHANNEL",
    kind: "var",
    need: "optional",
    use: "Slack の毎時のまとめのチャンネル",
    hidden: true,
    perRepository: true,
  },
  // 既定の口は ROUTINE_FIRE_URL と 2 つで 1 組。無ければ、登録の無い人の Issue は起動しない（docs/design/routines.md）
  {
    name: "ROUTINE_FIRE_TOKEN",
    kind: "secret",
    need: "optional",
    use: "既定の口の Routine の起動のトークン",
  },
  {
    name: "ROUTINE_FIRE_PORTS_DEFAULT",
    kind: "secret",
    need: "optional",
    use: "既定の口の後ろに足す起動の口の並び",
  },
  {
    name: "ROUTINE_FIRE_PORTS_",
    kind: "secret",
    need: "optional",
    use: "人ごとの起動の口の並び（ROUTINE_FIRE_PORTS_<ログイン名>）",
    prefix: true,
  },
  {
    name: "FIRE_PORTS_PRIVATE_KEY",
    kind: "secret",
    need: "optional",
    use: "D1 に登録した起動の口を開ける秘密鍵（RSA の JWK）",
  },
  // 変数（wrangler.jsonc の vars。既定の値がある）
  {
    name: "DIRECTOR_MODE",
    kind: "var",
    need: "optional",
    use: "live・影（shadow）・止め札（paused）のどれか",
    perRepository: true,
  },
  {
    name: "ROUTINE_FIRE_URL",
    kind: "var",
    need: "optional",
    use: "既定の口の Routine の起動の URL",
    hidden: true,
  },
  { name: "ROUTINE_FIRE_BETA", kind: "var", need: "optional", use: "起動に付ける beta のヘッダ" },
  {
    name: "WORKER_PUBLIC_URL",
    kind: "var",
    need: "optional",
    use: "この Worker の URL",
    hidden: true,
  },
  {
    name: "GITHUB_REPOSITORY",
    kind: "var",
    need: "optional",
    use: "オーケストレーターが読むリポジトリ（owner/name）",
  },
  { name: "GITHUB_API_URL", kind: "var", need: "optional", use: "GitHub の API の URL" },
  { name: "GIT_SHA", kind: "var", need: "optional", use: "配った commit の SHA" },
  { name: "BUNDLED_PACKAGES", kind: "var", need: "optional", use: "束ねた npm パッケージ" },
  // Issue のラベル付け（src/dispatch/issue-label.ts）
  {
    name: "ISSUE_LABEL_WRITE",
    kind: "var",
    need: "optional",
    use: "Claude API が選んだ見立てのラベルを GitHub に付けるか（無ければ、選んだものを記録するだけ）",
    flag: true,
    perRepository: true,
  },
  {
    name: "ISSUE_LABEL_MODEL",
    kind: "var",
    need: "optional",
    use: "見立てのラベルを選ぶ Claude のモデル",
    perRepository: true,
  },
  // 名前の設定（src/repository/naming.ts。docs/design/naming.md）
  {
    name: "ISSUE_BRANCH",
    kind: "var",
    need: "optional",
    use: "Issue のブランチの形",
    perRepository: true,
  },
  {
    name: "ROUTINE_PR_AUTHOR",
    kind: "var",
    need: "optional",
    use: "PR を作るアカウント",
    perRepository: true,
  },
  { name: "BASE_BRANCH", kind: "var", need: "optional", use: "元のブランチ", perRepository: true },
  {
    name: "CI_CHECK_NAMES",
    kind: "var",
    need: "optional",
    use: "CI のチェックの名前",
    perRepository: true,
  },
  {
    name: "REVIEW_CHECK",
    kind: "var",
    need: "optional",
    use: "レビューの合否のチェック（<App の slug>/<チェックの名前>。none なら使わない）",
    perRepository: true,
  },
  {
    name: "REVIEW_MENTION",
    kind: "var",
    need: "optional",
    use: "AI のセッションが、PR のコメントで Pullfrog にレビューを頼むか（draft のレビューを切ったリポジトリ。REVIEW_CHECK が Pullfrog の合否のときだけ）",
    flag: true,
    perRepository: true,
  },
  {
    name: "MERGE_QUEUE_CHECK",
    kind: "var",
    need: "optional",
    use: "マージキューのチェックの名前（none なら使わない）",
    perRepository: true,
  },
  {
    name: "MERGE_QUEUE_FAILED_TITLES",
    kind: "var",
    need: "optional",
    use: "マージキューの失敗の題",
    perRepository: true,
  },
  // 起動の口・枠・起動の回数・休みの設定（src/dispatch/ports.ts。docs/design/routines.md）
  { name: "FIRE_PORTS_PER_OWNER", kind: "var", need: "optional", use: "人ごとの口の数" },
  {
    name: "FIRE_PORT_ORDER",
    kind: "var",
    need: "optional",
    use: "口の選び方",
    perRepository: true,
  },
  {
    name: "WIP_LIMIT_PER_OWNER",
    kind: "var",
    need: "optional",
    use: "人ごとの作業中の上限",
    perRepository: true,
  },
  {
    name: "WIP_LIMIT_REFINE_PRIORITY_PER_OWNER",
    kind: "var",
    need: "optional",
    use: "人ごとのリファインメントの上限（自動の範囲の外と、見立ての無いもの）",
    perRepository: true,
  },
  {
    name: "WIP_LIMIT_REFINE_SCOPE_PER_OWNER",
    kind: "var",
    need: "optional",
    use: "人ごとのリファインメントの上限（自動の範囲）",
    perRepository: true,
  },
  { name: "WIP_LIMIT_TOTAL", kind: "var", need: "optional", use: "全体の作業中の上限" },
  { name: "FIRE_LIMIT", kind: "var", need: "optional", use: "口ごとの起動の回数の上限" },
  { name: "FIRE_LIMIT_WINDOW_MINUTES", kind: "var", need: "optional", use: "起動の回数を数える幅" },
  {
    name: "FIRE_HOLD_REFINE_AT",
    kind: "var",
    need: "optional",
    use: "優先度の枠のリファインメントを待たせる残り",
  },
  {
    name: "FIRE_HOLD_IMPLEMENT_AT",
    kind: "var",
    need: "optional",
    use: "実装と、自動の範囲の枠のリファインメントを待たせる残り",
  },
  {
    name: "FIRE_LIMIT_PER_ACCOUNT",
    kind: "var",
    need: "optional",
    use: "アカウントごとの起動の回数の上限",
  },
  { name: "ACCOUNT_REST_MINUTES", kind: "var", need: "optional", use: "アカウントの休みの長さ" },
  // オーケストレーターの設定（docs/design/director.md）
  { name: "PLAN_COALESCE_MS", kind: "var", need: "optional", use: "合図をまとめる時間" },
  {
    name: "PLAN_READS_PER_HOUR",
    kind: "var",
    need: "optional",
    use: "1 時間の GitHub の読みの回数の上限（無ければ、GitHub の本物の残りだけで止める）",
  },
  {
    name: "MERGE_MODE",
    kind: "var",
    need: "optional",
    use: "人がレビューする対象（all/behavior/high-risk/irreversible。前の値の hitl/hotl も読む）",
    perRepository: true,
  },
  {
    name: "COSTS_CAPPED",
    kind: "var",
    need: "optional",
    use: "使っている支払い先のどれにも上限を付けてあり、MERGE_MODE が hotl のとき「費用が増える」PR を待たせないか",
    flag: true,
    perRepository: true,
  },
  { name: "LOCAL_CI_MODE", kind: "var", need: "optional", use: "off/observe", perRepository: true },
  {
    name: "HANDOVER_MODE",
    kind: "var",
    need: "optional",
    use: "有人セッションに実装させず、Routine に渡させるか（on/off。無ければ on）",
    perRepository: true,
  },
  {
    name: "SELF_REVIEW_LIMIT",
    kind: "var",
    need: "optional",
    use: "書いた本人の自己レビューを、何回たまるまでするか（無ければしない。380 まで）",
    perRepository: true,
  },
  {
    name: "PROTECTED_PATHS",
    kind: "var",
    need: "optional",
    use: "AI の回に変えさせないファイルとディレクトリ（カンマ区切り）",
    perRepository: true,
  },
  {
    name: "TRUNK_MERGE_PROTECTION",
    kind: "var",
    need: "optional",
    use: "Trunk を使うリポジトリで、.mergify.yml の決まりを判定してチェックを書くか",
    flag: true,
    perRepository: true,
  },
  {
    name: "TRUNK_AUTO_MERGE",
    kind: "var",
    need: "optional",
    use: "auto_merge_conditions に合う PR を、自分で Trunk の列に入れるか（TRUNK_MERGE_PROTECTION を true、MERGE_QUEUE_CHECK を none にしたときだけ）",
    flag: true,
    perRepository: true,
  },
  {
    name: "PLAN_AUTO_REFINE",
    kind: "var",
    need: "optional",
    use: "合図の無い Issue も、自動のリファインメントで拾うか",
    flag: true,
    perRepository: true,
  },
  {
    name: "PLAN_AUTO_PICK_PER_DAY",
    kind: "var",
    need: "optional",
    use: "自動のリファインメントで 1 日に拾う件数の上限（分割でできた子も数える。リポジトリごと）",
  },
  {
    name: "AUTO_START_PER_DAY",
    kind: "var",
    need: "optional",
    use: "1 日に自動で始める数の上限。MERGE_MODE が high-risk/irreversible で、1 以上の整数があれば、合図の無い Issue も拾い、自動の範囲の外の分割と実装（risk:severe・effort:high まで）も人に聞かない（台帳の行だけを読む）",
    perRepository: true,
  },
  {
    name: "REVIEW_THREAD_JUDGE",
    kind: "var",
    need: "optional",
    use: "レビューのスレッドを第三者役の AI に判定させ、結果を返信し、片付いたものを閉じるか（既定は切。影では記録だけ）",
    flag: true,
    perRepository: true,
  },
  {
    name: "PLAN_OVERLAP_GATE",
    kind: "var",
    need: "optional",
    use: "触るファイルが重なる仕事が動いている間、実装に着手しないか（既定は入）",
    flag: true,
    perRepository: true,
  },
  {
    name: "PLAN_CONFLICT_RECHECK_MS",
    kind: "var",
    need: "optional",
    use: "衝突の確かめ直しを待つ時間",
  },
  {
    name: "D1_WRITE_ROWS_PER_HOUR",
    kind: "var",
    need: "optional",
    use: "1 時間に D1 に書く行の上限",
  },
  // D1 の 1 日の書き込みの見積もり（src/d1/d1-usage.ts。docs/design/d1-writes.md）
  {
    name: "D1_DAILY_WRITE_LIMIT",
    kind: "var",
    need: "optional",
    use: "D1 の 1 日の書き込みの上限",
  },
  {
    name: "DIRECTOR_ROWS_READ_LIMIT",
    kind: "var",
    need: "optional",
    use: "オーケストレーターの 1 日の読みの行の上限",
  },
  {
    name: "DIRECTOR_ROWS_WRITTEN_LIMIT",
    kind: "var",
    need: "optional",
    use: "オーケストレーターの 1 日の書きの行の上限",
  },
  {
    name: "DIRECTOR_ROWS_ALERT_RATIO",
    kind: "var",
    need: "optional",
    use: "読み書きの行の知らせのしきい値",
  },
  { name: "DIRECTOR_OUTBOX_LIMIT", kind: "var", need: "optional", use: "溜め置きの行の上限" },
  {
    name: "DIRECTOR_THROTTLE_RATIO",
    kind: "var",
    need: "optional",
    use: "書く量を絞るしきい値",
  },
  {
    name: "INGEST_FORWARD_ALL_CHECKS",
    kind: "var",
    need: "optional",
    use: "見直しが読まないチェックもオーケストレーターへ渡すか",
    flag: true,
  },
];

export function envNameRow(name: string): EnvName | undefined {
  return ENV_NAMES.find((row) => (row.prefix ? name.startsWith(row.name) : row.name === name));
}

/** ログ・まとめに出す名前。前置きの規則の名前（人ごとのログイン名を含む）は、前置きだけにする */
export function displayEnvName(name: string): string {
  const row = envNameRow(name);
  return row?.prefix === true ? `${row.name}<…>` : name;
}

/** GitHub の環境のどちらに置くか。Variables の行は Secrets に置いても通す */
export function githubPlace(row: EnvName): "Secrets" | "Variables" {
  return row.kind === "secret" || row.hidden === true ? "Secrets" : "Variables";
}

export function isKnownEnvName(name: string): boolean {
  return envNameRow(name) !== undefined;
}

/**
 * どれか 1 組がそろえば足りる値。先頭が勧める組で、どの組もそろわないときに、その組の足りない名前を required に出す。
 * そろっていても書けるとは限らない（App に書き込みの権限が無ければ、動いてから作れずに落ちる。docs/runbooks/setup.md）
 */
const EITHER: readonly (readonly (readonly string[])[])[] = [
  // GitHub に書く資格（src/github/read-token.ts の writeToken）
  [
    ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"],
    ["GITHUB_WRITE_TOKEN"],
    // 管理画面から作った App（D1 の github_apps。src/dispatch/stored-app.ts）
    ["GITHUB_ACCOUNT", "FIRE_PORTS_PRIVATE_KEY"],
  ],
];

export const lackingEither = (present: ReadonlySet<string>): (readonly (readonly string[])[])[] =>
  EITHER.filter((sets) => !sets.some((set) => set.every((name) => present.has(name))));

export const FLAG_VALUES: ReadonlySet<string> = new Set(["true", "false"]);

type MissingEnv = { required: string[]; optional: string[] };

/** 空白だけの文字列は「無い」とみなす。値そのものは持たない */
export function presentEnvNames(env: Readonly<Record<string, unknown>>): Set<string> {
  const present = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string" && value.trim() !== "") present.add(name);
  }
  return present;
}

export function missingEnv(present: ReadonlySet<string>): MissingEnv {
  const missing = missingOf(ENV_NAMES, present);
  const either = new Set(
    lackingEither(present).flatMap((sets) => (sets[0] ?? []).filter((name) => !present.has(name))),
  );
  return {
    required: [...missing.required, ...either].sort(byCodeUnit),
    optional: missing.optional.filter((name) => !either.has(name)),
  };
}

export function missingOf(rows: readonly EnvName[], present: ReadonlySet<string>): MissingEnv {
  const required: string[] = [];
  const optional: string[] = [];
  for (const row of rows) {
    if (row.prefix || present.has(row.name)) continue;
    (row.need === "required" ? required : optional).push(row.name);
  }
  return { required: required.toSorted(byCodeUnit), optional: optional.toSorted(byCodeUnit) };
}
