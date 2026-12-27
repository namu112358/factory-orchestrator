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
/** 左上の切り替えから、もう 1 つの App でログインして足すアカウント */
export const DEMO_SECOND = "demo-second";

const DEMO_WORKER = "https://demo.example";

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
  JSON.stringify({
    app: true,
    app_missing: [],
    claim_key: true,
    otlp_key: true,
    port_key: true,
    url: DEMO_WORKER,
    limits: {},
  }),
  now,
];

const snapshotIssue = (issue: number, over: object) => ({
  issue,
  title: `見本の Issue ${issue}`,
  people: ["demo-user"],
  labels: ["next:implement", "priority:p2"],
  phase: "approve-wait",
  wait: null,
  since: AT,
  blockedBy: 0,
  overlapWith: [],
  linkedHold: null,
  autoSkip: null,
  retry: null,
  ...over,
});

const snapshot = (now: number): Row => [
  "INSERT INTO issue_snapshots (repository, snapshot, read_at) VALUES ('acme/app', ?, ?)",
  JSON.stringify({
    autoRefine: true,
    issues: [
      snapshotIssue(21, {}),
      snapshotIssue(22, { retry: { tries: 2, nextAt: AT + 60 * 60_000 } }),
      snapshotIssue(23, {
        phase: "human-wait",
        wait: "gate-missing",
        retry: { tries: 5, nextAt: AT + 8 * 60 * 60_000 },
      }),
      snapshotIssue(24, { phase: "implementing" }),
      snapshotIssue(25, { phase: "review-wait" }),
      snapshotIssue(26, { phase: "refining", labels: ["risk:minor", "effort:low"] }),
    ],
  }),
  now,
];

type Merged = { issue?: number; jobs?: readonly string[]; cost?: number };

/** マージした PR。jobs は、その PR に積んだ自動の回の仕事（書かなければ、人と進めた PR） */
const merged = (pr: number, at: number, { issue, jobs = [], cost }: Merged = {}): Row[] => [
  [
    `INSERT INTO pull_requests (repository, pr, issue, author, opened_at, merged_at)
     VALUES ('acme/app', ?, ?, 'demo-user', ?, ?)`,
    pr,
    issue ?? null,
    at - DAY,
    at,
  ],
  ...jobs.flatMap((job, i): Row[] => [
    [
      "INSERT INTO runs (repository, issue, run, job, claimed_at) VALUES ('acme/app', ?, ?, ?, ?)",
      issue ?? null,
      i + 1,
      job,
      at - DAY,
    ],
    [
      `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
       VALUES ('acme/app', ?, ?, ?, ?, ?, ?)`,
      pr,
      `demo-${i}`,
      i + 1,
      issue ?? null,
      i + 1,
      at - DAY,
    ],
  ]),
  ...(cost === undefined ? [] : spent(pr, cost, issue)),
];

/** 費用の記録。自動の回は回に、人と進めたセッションは作った PR に結ぶ */
const spent = (pr: number, cost: number, issue?: number): Row[] => [
  [
    `INSERT INTO otel_events (repository, id, name, at, session_id, cost_usd, input_tokens,
       output_tokens, cache_read_tokens, cache_creation_tokens, attributes, attribute_keys, resource,
       resource_keys, received_at)
     VALUES ('acme/app', ?1, 'claude_code.api_request', 1, ?1, ?2, ?3 * 20, ?3 * 30, ?3 * 4500,
       ?3 * 200, '{}', '[]', '{}', '[]', 1)`,
    `demo-${pr}`,
    cost,
    Math.round(cost * 300),
  ],
  issue === undefined
    ? [
        `INSERT INTO session_pulls (repository, session_id, pr, title, at)
         VALUES ('acme/app', ?, ?, '見本', 1)`,
        `demo-${pr}`,
        pr,
      ]
    : [
        "INSERT INTO sessions (repository, session_id, issue, run) VALUES ('acme/app', ?, ?, 1)",
        `demo-${pr}`,
        issue,
      ],
];

const outcome = (pr: number, kind: string, source: number, at: number): Row => [
  `INSERT INTO pull_outcomes (repository, pr, kind, source_kind, source, at, received_at)
   VALUES ('acme/app', ?, ?, 'pull', ?, ?, ?)`,
  pr,
  kind,
  source,
  at,
  at,
];

/** この 30 日だけを出す画面なので、時刻は今から数える */
const results = (now: number): Row[] => [
  ...merged(41, now - 20 * DAY, { issue: 31, jobs: ["implement"], cost: 2.41 }),
  ...merged(42, now - 18 * DAY, { issue: 32, jobs: ["implement", "fix"], cost: 5.3 }),
  outcome(42, "caused-fix", 44, now - 16 * DAY),
  ...merged(43, now - 17 * DAY, { cost: 11.8 }),
  outcome(43, "reverted", 45, now - 16 * DAY),
  ...merged(44, now - 3 * DAY, { cost: 4.05 }),
  ...merged(45, now - 2 * DAY),
];

const deployed = (at: number, version: string): Row => [
  "INSERT INTO deploys (worker, deployed_at, version, sha, guides) VALUES (?, ?, ?, ?, '1')",
  DEMO_WORKER,
  at,
  version,
  version.repeat(40),
];

/** ダッシュボードの PR。後の PR ほど、AI だけで作ったものが増え、突き返しが減る */
const fact = (n: number, now: number): Row[] => {
  const wobble = (n * 7) % 11;
  const at = now - (55 - n * 0.6) * DAY;
  const pr = 1000 + n;
  const alone = wobble < n / 12;
  const [review, sonar] = [wobble % 3 === 0 && n < 70 ? 1 : 0, wobble === 5 ? 1 : 0];
  return [
    [
      `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
         sonar_failed, returned) VALUES ('acme/website', ?, ?, ?, ?, ?, ?, ?)`,
      pr,
      at,
      !alone && n % 4 === 0 ? 1 : 0,
      at - (40 + wobble * 25) * 60_000,
      review,
      sonar,
      Math.max(review, sonar),
    ],
    [
      `INSERT INTO pull_requests (repository, pr, issue, author, opened_at, merged_at)
       VALUES ('acme/website', ?1, ?1, 'demo-user', ?2, ?2)`,
      pr,
      at,
    ],
    ...(alone
      ? ([
          [
            `INSERT INTO runs (repository, issue, run, job, claimed_at)
             VALUES ('acme/website', ?, 1, 'implement', ?)`,
            pr,
            at - (30 + wobble * 10) * 60_000,
          ],
          [
            `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
             VALUES ('acme/website', ?1, 'demo', 1, ?1, 1, ?2)`,
            pr,
            at,
          ],
        ] satisfies Row[])
      : []),
  ];
};

const dashboard = (now: number): Row[] => [
  deployed(now - 40 * DAY, "a"),
  deployed(now - 10 * DAY, "b"),
  deployed(now - 3 * DAY, "c"),
  deployed(now - 3 * DAY + 3_600_000, "d"),
  ...Array.from({ length: 91 }, (_, n) => fact(n, now)).flat(),
  ...[43, 44, 45].map((pr, i): Row => [
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
       sonar_failed, returned) VALUES ('acme/app', ?, ?, 0, ?, 0, 0, 0)`,
    pr,
    now - [17, 3, 2][i]! * DAY,
    now - [17, 3, 2][i]! * DAY - 3_600_000,
  ]),
];

/** 人と進めたセッション。works は伝えた作業（費用が null なら記録なし） */
const attended = (
  session: string,
  at: number,
  works: readonly (readonly [kind: string, title: string, cost: number | null])[],
): Row[] =>
  works.flatMap(([kind, title, cost], i): Row[] => [
    [
      `INSERT INTO session_works (repository, session_id, at, kind, title)
       VALUES ('acme/website', ?, ?, ?, ?)`,
      session,
      at + i * 3_600_000,
      kind,
      title,
    ],
    ...(cost === null ? [] : [request(session, at + i * 3_600_000, cost)]),
  ]);

const request = (session: string, at: number, cost: number): Row => [
  `INSERT INTO otel_events (repository, id, name, at, session_id, cost_usd, attributes,
     attribute_keys, resource, resource_keys, received_at)
   VALUES ('', ?, 'claude_code.api_request', ?, ?, ?, '{}', '[]', '{}', '[]', 1)`,
  `${session}-${at}`,
  at,
  session,
  cost,
];

const sessionWorks = (now: number): Row[] => [
  ...attended("demo-work-1", now - 6 * DAY, [
    ["survey", "支払いの画面が遅い原因を調べる", 3.18],
    ["fix", "支払いの画面で同じ問い合わせを 2 回しない", 5.42],
  ]),
  ...attended("demo-work-2", now - 4 * DAY, [
    ["design", "通知の設定の画面の案を比べる", 6.75],
    ["build", "通知の設定を画面から変えられるようにする", 14.9],
  ]),
  ...attended("demo-work-3", now - 3 * DAY, [["talk", "次に進める作業の順番を決める", 1.12]]),
  ...attended("demo-work-4", now - 5 * DAY, [["build", "検索の結果を絞り込めるようにする", null]]),
  ...attended("demo-work-5", now - 2 * DAY, [["survey", "ログインの記録の残し方を調べる", 2.36]]),
  request("demo-work-6", now - 1 * DAY, 2.07),
  [
    `INSERT INTO session_pulls (repository, session_id, pr, title, at)
     VALUES ('acme/website', 'demo-work-6', 1091, 'docs: 引っ越しの手順を直す', ?)`,
    now - DAY,
  ],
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
  [
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'shadow', '{}', ?)",
    `${DEMO_SECOND}/shop`,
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
  snapshot(now),
  ...results(now),
  ...dashboard(now),
  ...sessionWorks(now),
  [
    `INSERT INTO github_events (delivery_id, event, action, issue, label, sender, received_at, repository)
     VALUES ('demo-label', 'issues', 'labeled', 21, 'risk:low', 'pullfrog[bot]', ?, 'acme/app')`,
    AT,
  ],
  labelRun(12, "written", "risk:low,effort:s"),
  labelRun(13, "recorded", "risk:high,effort:l"),
];

const GITHUB_API = "https://api.github.com";

const installation = (id: number, login: string) => ({
  installations: [{ id, suspended_at: null, account: { login, type: "Organization" } }],
});

/**
 * Worker の fetch の相手。GitHub の Web だけは見本のサーバーの下に置くので、送り元の違う道で引く。
 * `sent` は、要求の中身と認可のヘッダ。どちらの App でログインしたかは、もう 1 つの App の名前があるかで分ける
 */
export function demoOutside(accessKey: object): (url: URL, sent?: string) => Response {
  const answers: Readonly<Record<string, unknown>> = {
    [`${DEMO_TEAM}/cdn-cgi/access/certs`]: { keys: [{ ...accessKey, kid: "demo" }] },
    [`${DEMO_GITHUB}/login/oauth/access_token`]: { access_token: "demo" },
    [`${GITHUB_API}/user`]: { login: "demo-user" },
    [`${GITHUB_API}/user/installations`]: installation(1, "acme"),
    [`${GITHUB_API}/user/installations/2/repositories`]: {
      repositories: [{ full_name: `${DEMO_SECOND}/shop` }],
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
  const second: typeof answers = {
    [`${DEMO_GITHUB}/login/oauth/access_token`]: { access_token: DEMO_SECOND },
    [`${GITHUB_API}/user/installations`]: installation(2, DEMO_SECOND),
  };
  return (url, sent = "") => {
    const place = url.pathname.startsWith(DEMO_GITHUB) ? "" : url.origin;
    const path = `${place}${url.pathname}`;
    const answer = (sent.includes(DEMO_SECOND) ? second[path] : undefined) ?? answers[path];
    if (answer !== undefined) return Response.json(answer);
    console.error(`見本の管理画面は、外へつなぎません: ${url.origin}${url.pathname}`);
    return Response.json({ error: "見本では使えません" }, { status: 502 });
  };
}
