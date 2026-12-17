/**
 * Worker が読む秘密の値・変数の名前の表と、足りない名前の判定（Issue #323）。
 * 新しいリポジトリへ配るときに、入れ忘れた秘密の値が分かるようにするための 1 か所の表。
 * 判定は `GET /state` の `missingEnv` に出る（名前だけ。値は出さない。src/state.ts）。
 * 秘密の値だけの判定（missingSecrets）は、配りのワークフローの関門に使う（Issue #350。scripts/check-worker-secrets.ts）。
 * バインディング（DB・DIRECTOR・Queue）は表に入れない。
 * `required` の秘密の値は、wrangler.jsonc の `secrets.required` と同じ（test/core/env-names.test.ts で縛る）。
 * `src/` の `env.<名前>` は、すべてこの表にある（同じテストで縛る）。
 */

/** 種類: 秘密の値（`wrangler secret put`）か、変数（wrangler.jsonc の vars・`--var`・ダッシュボード） */
export type EnvKind = "secret" | "var";

/** 要るかどうか: 必ず要る／機能を使うときだけ要る・既定の値がある */
export type EnvNeed = "required" | "optional";

export type EnvName = {
  /** 名前。`prefix` が true なら前置き（この前置きで始まる名前の規則） */
  name: string;
  kind: EnvKind;
  need: EnvNeed;
  /** 用途（短い日本語） */
  use: string;
  /** 前置きの規則の行（人ごとに名前が変わるもの）。足りないかの判定には使わない */
  prefix?: true;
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
    name: "ROUTINE_FIRE_TOKEN",
    kind: "secret",
    need: "required",
    use: "既定の口の Routine の起動のトークン",
  },
  {
    name: "ROUTINE_CLAIM_KEY",
    kind: "secret",
    need: "required",
    use: "POST /claim・POST /owner の鍵",
  },
  {
    name: "GITHUB_WRITE_TOKEN",
    kind: "secret",
    need: "required",
    use: "GitHub にラベル・コメントを書くトークン",
  },
  // 機能を使うときだけ要る秘密の値
  {
    name: "GITHUB_READ_TOKEN",
    kind: "secret",
    need: "optional",
    use: "指揮の見直し・毎時の突き合わせで GitHub を読むトークン",
  },
  { name: "OTLP_KEY", kind: "secret", need: "optional", use: "OpenTelemetry の受け口の鍵" },
  // Axiom へ流す設定（5 つそろったときだけ流す。Issue #320。docs/axiom.md）
  { name: "AXIOM_DOMAIN", kind: "secret", need: "optional", use: "Axiom の取り込み先のドメイン" },
  { name: "AXIOM_TOKEN", kind: "secret", need: "optional", use: "Axiom に書くトークン" },
  {
    name: "AXIOM_DATASET_LOGS",
    kind: "secret",
    need: "optional",
    use: "Axiom のログのデータセット",
  },
  {
    name: "AXIOM_DATASET_TRACES",
    kind: "secret",
    need: "optional",
    use: "Axiom のトレースのデータセット",
  },
  {
    name: "AXIOM_DATASET_METRICS",
    kind: "secret",
    need: "optional",
    use: "Axiom のメトリクスのデータセット",
  },
  { name: "SLACK_BOT_TOKEN", kind: "secret", need: "optional", use: "人待ちの Slack の知らせ" },
  {
    name: "SLACK_USERS",
    kind: "secret",
    need: "optional",
    use: "Slack の知らせのログイン名 → 利用者の ID",
  },
  {
    name: "SLACK_DIGEST_CHANNEL",
    kind: "secret",
    need: "optional",
    use: "Slack の毎時のまとめのチャンネル",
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
  // 変数（wrangler.jsonc の vars。既定の値がある）
  { name: "DIRECTOR_MODE", kind: "var", need: "optional", use: "live か影（shadow）か" },
  {
    name: "ROUTINE_FIRE_URL",
    kind: "var",
    need: "optional",
    use: "既定の口の Routine の起動の URL",
  },
  { name: "ROUTINE_FIRE_BETA", kind: "var", need: "optional", use: "起動に付ける beta のヘッダ" },
  { name: "WORKER_PUBLIC_URL", kind: "var", need: "optional", use: "この Worker の URL" },
  {
    name: "GITHUB_REPOSITORY",
    kind: "var",
    need: "optional",
    use: "指揮が読むリポジトリ（owner/name）",
  },
  { name: "GITHUB_API_URL", kind: "var", need: "optional", use: "GitHub の API の URL" },
  { name: "GIT_SHA", kind: "var", need: "optional", use: "配った commit の短い SHA" },
  // 名前の設定（src/naming.ts。docs/naming.md）
  { name: "ISSUE_BRANCH", kind: "var", need: "optional", use: "Issue のブランチの形" },
  { name: "ROUTINE_PR_AUTHOR", kind: "var", need: "optional", use: "PR を作るアカウント" },
  { name: "BASE_BRANCH", kind: "var", need: "optional", use: "元のブランチ" },
  { name: "CI_CHECK_NAMES", kind: "var", need: "optional", use: "CI のチェックの名前" },
  { name: "MERGE_QUEUE_CHECK", kind: "var", need: "optional", use: "マージキューのチェックの名前" },
  {
    name: "MERGE_QUEUE_FAILED_TITLES",
    kind: "var",
    need: "optional",
    use: "マージキューの失敗の題",
  },
  // 起動の口・枠・起動の回数・休みの設定（src/ports.ts。docs/routines.md）
  { name: "FIRE_PORTS_PER_OWNER", kind: "var", need: "optional", use: "人ごとの口の数" },
  { name: "FIRE_PORT_ORDER", kind: "var", need: "optional", use: "口の選び方" },
  { name: "WIP_LIMIT_PER_OWNER", kind: "var", need: "optional", use: "人ごとの作業中の上限" },
  {
    name: "WIP_LIMIT_REFINE_PER_OWNER",
    kind: "var",
    need: "optional",
    use: "人ごとのリファインメントの上限",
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
    use: "リファインメントを待たせる残り",
  },
  { name: "FIRE_HOLD_IMPLEMENT_AT", kind: "var", need: "optional", use: "実装を待たせる残り" },
  {
    name: "FIRE_LIMIT_PER_ACCOUNT",
    kind: "var",
    need: "optional",
    use: "アカウントごとの起動の回数の上限",
  },
  { name: "ACCOUNT_REST_MINUTES", kind: "var", need: "optional", use: "アカウントの休みの長さ" },
  // 指揮の設定（docs/director.md）
  { name: "PLAN_COALESCE_MS", kind: "var", need: "optional", use: "合図をまとめる時間" },
  {
    name: "PLAN_READS_PER_HOUR",
    kind: "var",
    need: "optional",
    use: "1 時間の GitHub の読みの上限",
  },
  { name: "PLAN_WRITE_STATUS", kind: "var", need: "optional", use: "Issue のステータスを書くか" },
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
  // D1 の 1 日の書き込みの見積もり（src/d1-usage.ts。docs/d1-writes.md）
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
    use: "指揮の 1 日の読みの行の上限",
  },
  {
    name: "DIRECTOR_ROWS_WRITTEN_LIMIT",
    kind: "var",
    need: "optional",
    use: "指揮の 1 日の書きの行の上限",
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
];

/** 名前が表にあるか（前置きの行に合う名前も、表にあるとみなす） */
export function isKnownEnvName(name: string): boolean {
  return ENV_NAMES.some((row) => (row.prefix ? name.startsWith(row.name) : row.name === name));
}

export type MissingEnv = { required: string[]; optional: string[] };

/**
 * 環境から、値の入っている名前の集合を作る。値が文字列で、空白を除いて空でない名前だけを入れる
 * （空の文字列は「無い」とみなす。バインディングなど文字列でない値も入れない）。値そのものは持たない
 */
export function presentEnvNames(env: Readonly<Record<string, unknown>>): Set<string> {
  const present = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string" && value.trim() !== "") present.add(name);
  }
  return present;
}

/**
 * 足りない名前を返す。present: 値の入っている名前の集合（presentEnvNames で作る）。
 * 前置きの行は判定に使わない。どちらも名前の順
 */
export function missingEnv(present: ReadonlySet<string>): MissingEnv {
  return missingOf(ENV_NAMES, present);
}

/**
 * 足りない秘密の値を返す（配りのワークフローの関門。Issue #350）。present: Worker にある秘密の値の名前
 * （secretNamesOfList で作る）。表の秘密の値（`kind: "secret"`）だけを見る。変数は判定しない
 * （`wrangler secret list` に出ないため。wrangler.jsonc の vars は配りの設定のファイルを作る道具が確かめる）。
 * 前置きの行は使わない。どちらも名前の順
 */
export function missingSecrets(present: ReadonlySet<string>): MissingEnv {
  return missingOf(
    ENV_NAMES.filter((row) => row.kind === "secret"),
    present,
  );
}

function missingOf(rows: readonly EnvName[], present: ReadonlySet<string>): MissingEnv {
  const required: string[] = [];
  const optional: string[] = [];
  for (const row of rows) {
    if (row.prefix || present.has(row.name)) continue;
    (row.need === "required" ? required : optional).push(row.name);
  }
  return { required: required.sort(), optional: optional.sort() };
}

/**
 * `wrangler secret list --format json` の答え（`[{ "name": "…", "type": "secret_text" }, …]`）から、
 * 秘密の値の名前の集合を作る（Issue #350）。答えに値は入っていない。名前のほかの項目は読まない。
 * 答えの前に JSON でない行（警告など）があれば、`[` で始まる最初の行から読む。
 * 形が違う（配列でない・名前の無い要素がある）なら null（読めない）
 */
export function secretNamesOfList(text: string): Set<string> | null {
  const parsed = parseJsonArray(text);
  if (parsed === null) return null;
  const names = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) return null;
    const name: unknown = (item as { name?: unknown }).name;
    if (typeof name !== "string" || name.trim() === "") return null;
    names.add(name);
  }
  return names;
}

function parseJsonArray(text: string): unknown[] | null {
  const tryParse = (s: string): unknown[] | null => {
    try {
      const v: unknown = JSON.parse(s);
      return Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  };
  const whole = tryParse(text);
  if (whole !== null) return whole;
  const start = text.search(/^\[/m);
  return start > 0 ? tryParse(text.slice(start)) : null;
}
