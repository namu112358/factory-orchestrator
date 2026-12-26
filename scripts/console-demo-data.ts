/**
 * 見本の管理画面（scripts/console-demo.ts）に入れるデータと、Worker が外へ聞く相手（GitHub・Access・Claude API）の代わり。
 * 値はすべて作り物。知らない相手への要求は断るので、見本から外へは何も出ない
 */
const DAY = 24 * 60 * 60 * 1000;
/** 変更の前と後の画面を見比べたときに、時刻の違いが混ざらないように固定する */
const AT = Date.UTC(2026, 11, 1, 1, 0);

export const DEMO_TEAM = "https://demo.cloudflareaccess.com";
/** Worker は `<ここ>/login/oauth/…` を GitHub として使う。人のブラウザは、見本のサーバーがそのまま送り返す */
export const DEMO_GITHUB = "/demo-github";
const REPOSITORIES = ["acme/app", "acme/website", "acme/legacy"];

export type Row = readonly [sql: string, ...values: (string | number | null)[]];

const port = (repository: string, kind: string, tail: string, keyId: string): Row => [
  `INSERT INTO fire_ports (account, login, repository, kind, slot, label, key_id, wrapped_key, iv,
     ciphertext, token_tail, updated_at, updated_by)
   VALUES ('acme', 'demo-user', ?, ?, 0, 'work', ?, 'demo', 'demo', 'demo', ?, ?, 'demo-user')`,
  repository,
  kind,
  keyId,
  tail,
  AT,
];

const labelRun = (issue: number, result: string, labels: string): Row => [
  `INSERT INTO issue_label_runs (repository, issue, result, labels, added, model, calls, input_tokens,
     output_tokens, updated_at)
   VALUES ('acme/app', ?, ?, ?, ?, 'demo-model', 1, 1200, 80, ?)`,
  issue,
  result,
  labels,
  result === "written" ? labels : "",
  AT + issue * 60_000,
];

const modeChange = (from: string, to: string, day: number): Row => [
  `INSERT INTO repository_mode_changes (repository, from_mode, to_mode, changed_by, changed_at)
   VALUES ('acme/app', ?, ?, 'demo-user', ?)`,
  from,
  to,
  AT + day * DAY,
];

const pull = (repository: string, pr: number): Row => [
  "INSERT INTO pull_requests (repository, pr, author, opened_at) VALUES (?, ?, 'demo-user', ?)",
  repository,
  pr,
  AT,
];

const CHECKS = [
  ["check", "github-actions"],
  ["pr-title", "github-actions"],
  ["Mergify Merge Queue", "mergify"],
  ["pullfrog-approval", "pullfrog"],
] as const;

/** 頭から count 件のチェックだけが届いた PR */
const checked = (repository: string, pr: number, count: number): Row[] => [
  pull(repository, pr),
  ...CHECKS.slice(0, count).map(([name, app], i): Row => [
    `INSERT INTO check_results (repository, pr, sha, name, app_slug, conclusion, completed_at)
     VALUES (?, ?, 'demo', ?, ?, 'success', ?)`,
    repository,
    pr,
    name,
    app,
    AT + i * 60_000,
  ]),
];

/** 本体の Worker が毎時置く様子。古いと気がかりが増えるので、置いた時刻だけは今にする */
const facts = (now: number): Row => [
  "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
  JSON.stringify({ app: true, app_missing: [], claim_key: true, otlp_key: true, port_key: true }),
  now,
];

export const demoRows = (key: { keyId: string; publicJwk: string }, now: number): Row[] => [
  ...REPOSITORIES.map((repository, i): Row => [
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, ?, ?)",
    repository,
    ["live", "shadow", "paused"][i] ?? "shadow",
    i === 0 ? '{"ISSUE_LABEL_WRITE":"false"}' : "{}",
    AT,
  ]),
  [
    "INSERT INTO fire_port_keys (account, key_id, public_jwk, updated_at) VALUES ('acme', ?, ?, ?)",
    key.keyId,
    key.publicJwk,
    AT,
  ],
  facts(now),
  port("acme/app", "refine", "AB12", key.keyId),
  port("acme/app", "implement", "CD34", key.keyId),
  ...checked("acme/app", 30, 4),
  // 合否のチェックだけが届かない（レビューは届く）
  ...checked("acme/website", 8, 3),
  [
    `INSERT INTO reviews (repository, pr, reviewer, reviewer_kind, state, submitted_at)
     VALUES ('acme/website', 8, 'pullfrog[bot]', 'pullfrog', 'commented', ?)`,
    AT,
  ],
  modeChange("shadow", "live", 0),
  modeChange("live", "paused", 1),
  modeChange("paused", "live", 2),
  labelRun(12, "written", "risk:low,effort:s"),
  labelRun(13, "recorded", "risk:high,effort:l"),
];

const GITHUB_API = "https://api.github.com";

/** Worker の fetch の相手。GitHub の Web だけは見本のサーバーの下に置くので、送り元の違う道で引く */
export function demoOutside(accessKey: object): (url: URL) => Response {
  const answers: Readonly<Record<string, unknown>> = {
    [`${DEMO_TEAM}/cdn-cgi/access/certs`]: { keys: [{ ...accessKey, kid: "demo" }] },
    [`${DEMO_GITHUB}/login/oauth/access_token`]: { access_token: "demo" },
    [`${GITHUB_API}/user`]: { login: "demo-user" },
    [`${GITHUB_API}/user/installations`]: {
      installations: [
        { id: 1, suspended_at: null, account: { login: "acme", type: "Organization" } },
      ],
    },
    [`${GITHUB_API}/user/installations/1/repositories`]: {
      repositories: REPOSITORIES.map((name) => ({ full_name: name })),
    },
    "https://api.anthropic.com/v1/models": {
      data: [],
      has_more: false,
      first_id: null,
      last_id: null,
    },
  };
  return (url) => {
    const place = url.pathname.startsWith(DEMO_GITHUB) ? "" : url.origin;
    const answer = answers[`${place}${url.pathname}`];
    if (answer !== undefined) return Response.json(answer);
    console.error(`見本の管理画面は、外へつなぎません: ${url.origin}${url.pathname}`);
    return Response.json({ error: "見本では使えません" }, { status: 502 });
  };
}
