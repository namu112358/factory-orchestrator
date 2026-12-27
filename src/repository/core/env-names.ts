/**
 * Worker が読む秘密の値・変数の名前の表と、足りない名前の判定。新しいリポジトリへ配るときに、入れ忘れた秘密の値が分かるように
 * するための 1 か所の表。判定は `GET /state` の `missingEnv` に出る（名前だけ。値は出さない）。
 * バインディング（DB・DIRECTOR・Queue）は表に入れない。
 * `required` の秘密の値は、wrangler.jsonc の `secrets.required` と同じ（test/core/env-names.test.ts で縛る）。
 * どれか 1 組があれば足りる値（EITHER）は、表では optional にし、組がどれもそろわないときに足りないと数える。
 * `src/` の `env.<名前>` は、すべてこの表にある（同じテストで縛る）。
 */

import { byCodeUnit } from "../../flow/core/order.ts";

/** 値は Worker ごとの GitHub の環境に置く（secret は `WORKER_SECRET_<名前>`、var は `WORKER_VAR_<名前>`。docs/runbooks/deploy.md） */
type EnvKind = "secret" | "var";

/** optional は、機能を使うときだけ要るか、既定の値がある */
type EnvNeed = "required" | "optional";

export type EnvName = {
  /** `prefix` が true なら、この前置きで始まる名前の規則 */
  name: string;
  kind: EnvKind;
  need: EnvNeed;
  /** 短い日本語 */
  use: string;
  /** 前置きの規則の行（人ごとに名前が変わるもの）。足りないかの判定には使わない */
  prefix?: true;
  /** 入・切の値。`true`・`false` だけを受ける（ほかの値を黙って切にしないよう、配りの段で止める） */
  flag?: true;
  /**
   * 公開のログに出さない変数（ID・URL の入るもの）。GitHub の Variables の値は step の頭のログに出て伏せられないので、
   * `WORKER_VAR_<名前>` のまま Secrets に置かせる。Cloudflare では平文の変数のまま
   */
  hidden?: true;
  /**
   * リポジトリごとに変えられる設定。印の無い行は Worker で 1 つ。値は D1 の台帳に置く（core/registry.ts）ので、
   * 秘密の値には付けない
   */
  perRepository?: true;
};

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
  {
    name: "ISSUE_LABEL_DAILY_LIMIT",
    kind: "var",
    need: "optional",
    use: "見立てのラベルのために Claude API を呼ぶ、24 時間の回数の上限（0 なら呼ばない）",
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
  { name: "FIRE_PORT_ORDER", kind: "var", need: "optional", use: "口の選び方" },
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
  {
    name: "FIRE_LIMIT_WINDOW_MINUTES",
    kind: "var",
    need: "optional",
    use: "起動の回数を数える幅",
  },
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
    use: "1 時間の GitHub の読みの上限",
  },
  { name: "MERGE_MODE", kind: "var", need: "optional", use: "hitl か hotl", perRepository: true },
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
    use: "自動のリファインメントで 1 日に拾う件数の上限（リポジトリごとに数える）",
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

const lackingEither = (present: ReadonlySet<string>): (readonly (readonly string[])[])[] =>
  EITHER.filter((sets) => !sets.some((set) => set.every((name) => present.has(name))));

export const FLAG_VALUES: ReadonlySet<string> = new Set(["true", "false"]);

export type MissingEnv = { required: string[]; optional: string[] };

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

function missingOf(rows: readonly EnvName[], present: ReadonlySet<string>): MissingEnv {
  const required: string[] = [];
  const optional: string[] = [];
  for (const row of rows) {
    if (row.prefix || present.has(row.name)) continue;
    (row.need === "required" ? required : optional).push(row.name);
  }
  return { required: required.toSorted(byCodeUnit), optional: optional.toSorted(byCodeUnit) };
}

/** Cloudflare の Worker の設定の答え（`result.bindings`）から、名前と種類だけを写したもの */
export type WorkerBinding = { name: string; type: string };

/** GitHub の環境から配る名前（値は持たない） */
export type ProvidedNames = { vars: readonly string[]; secrets: readonly string[] };

export type PlacementCheck = {
  /** 表にある変数で、Cloudflare にだけあるもの。配ると消えるので、配る前に止める */
  cloudflareOnlyVars: string[];
  /** 表にある秘密の値で、Cloudflare にだけあるもの。配りでは消えないので止めない */
  cloudflareOnlySecrets: string[];
  /** 表に無い名前で Cloudflare にあるもの（もう読まない）。変数は配ると消え、秘密の値は残る */
  unknownVars: string[];
  unknownSecrets: string[];
  /** 必ず要る秘密の値で、GitHub にも Cloudflare にも無いもの */
  missingRequired: string[];
  /** どの組もそろわない EITHER。1 つが「組 か 組」の文（組の中は・でつなぐ） */
  missingEither: string[];
  /**
   * GitHub から変数として配る名前で、Cloudflare に秘密の値として残っているもの。配りは秘密の値を残すので、
   * 同じ名前の変数を送ると Cloudflare に断られる。配る前に止める（Cloudflare の秘密の値を消してから配る）
   */
  secretsBlockingVars: string[];
};

/** 変数は wrangler.jsonc の vars が `plain_text`・`json` になる。ほかの種類（D1・キューなど）は見ない */
const VAR_BINDINGS: ReadonlySet<string> = new Set(["plain_text", "json"]);
const SECRET_BINDINGS: ReadonlySet<string> = new Set(["secret_text"]);

function bindingKind(type: string): "var" | "secret" | null {
  if (VAR_BINDINGS.has(type)) return "var";
  return SECRET_BINDINGS.has(type) ? "secret" : null;
}

/** 配る名前と重なるものを拾うので、GitHub から配る名前を除く前の、全部の秘密の値を渡す */
const secretsBlocking = (cloudflareSecrets: readonly string[], vars: readonly string[]): string[] =>
  cloudflareSecrets.filter((name) => vars.includes(name));

function splitNotProvided(cloudflare: readonly WorkerBinding[], given: ReadonlySet<string>) {
  const rest = cloudflare.filter(({ name }) => !given.has(name));
  const namesOf = (kind: "var" | "secret", known: boolean): string[] =>
    rest
      .filter(({ name, type }) => bindingKind(type) === kind && isKnownEnvName(name) === known)
      .map(({ name }) => name);
  return {
    cloudflareOnlyVars: namesOf("var", true),
    cloudflareOnlySecrets: namesOf("secret", true),
    unknownVars: namesOf("var", false),
    unknownSecrets: namesOf("secret", false),
  };
}

/** Worker の今の名前と、GitHub の環境から配る名前を突き合わせる */
export function checkPlacement(
  cloudflare: readonly WorkerBinding[],
  provided: ProvidedNames,
): PlacementCheck {
  const cloudflareSecrets = cloudflare
    .filter(({ type }) => bindingKind(type) === "secret")
    .map(({ name }) => name);
  const secrets = new Set([...provided.secrets, ...cloudflareSecrets]);
  const out: PlacementCheck = {
    ...splitNotProvided(cloudflare, new Set([...provided.vars, ...provided.secrets])),
    missingRequired: missingOf(
      ENV_NAMES.filter((row) => row.kind === "secret" && row.need === "required"),
      secrets,
    ).required,
    // Cloudflare にだけある変数は配ると消えるので、数えない
    missingEither: lackingEither(new Set([...provided.vars, ...secrets])).map((sets) =>
      sets.map((set) => set.join("・")).join(" か "),
    ),
    secretsBlockingVars: secretsBlocking(cloudflareSecrets, provided.vars),
  };
  for (const list of Object.values(out)) list.sort(byCodeUnit);
  return out;
}

/**
 * Cloudflare の Worker の設定の答えを、名前と種類だけの配列に読む（値は捨てる）。
 * Worker がまだ無い（初めての配り）ときは、ワークフローが `[]` を渡す。形が違えば null
 */
export function bindingsOf(value: unknown): WorkerBinding[] | null {
  if (!Array.isArray(value)) return null;
  const out: WorkerBinding[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const { name, type } = item as { name?: unknown; type?: unknown };
    if (typeof name !== "string" || typeof type !== "string" || name.trim() === "") return null;
    out.push({ name, type });
  }
  return out;
}
