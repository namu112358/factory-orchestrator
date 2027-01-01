/**
 * 見本の管理画面（scripts/console-demo.ts）に入れるデータと、Worker が外へ聞く相手（GitHub・Access・Claude API）の代わり。
 * 値はすべて作り物。知らない相手への要求は断るので、見本から外へは何も出ない
 */
import { reviewedPull } from "./console-demo-trace.ts";

const DAY = 24 * 60 * 60 * 1000;
/** 変更の前と後の画面を見比べたときに、時刻の違いが混ざらないように固定する */
const AT = Date.UTC(2026, 11, 1, 1, 0);

/** 本体の Worker の代わり。過去の Issue での試しと休みの再開を、作り物の結果で終える */
export const DEMO_WORKER = "https://worker.demo.example";
export const DEMO_TEAM = "https://demo.cloudflareaccess.com";
/** Worker は `<ここ>/login/oauth/…` を GitHub として使う。人のブラウザは、見本のサーバーがそのまま送り返す */
export const DEMO_GITHUB = "/demo-github";
const REPOSITORIES = ["acme/app", "acme/website", "acme/legacy"];
/** App は入っているのに、台帳に無いもの */
const UNREGISTERED = "acme/new-app";
/** 左上の切り替えから、もう 1 つの App でログインして足すアカウント */
export const DEMO_SECOND = "demo-second";

export type Row = readonly [sql: string, ...values: (string | number | null)[]];

type Person = readonly [login: string, label: string, slot?: number];

const port = (keyId: string, kind: string, tail: string, [login, label, slot]: Person): Row => [
  `INSERT INTO fire_ports (account, login, repository, kind, slot, label, key_id, wrapped_key, iv,
     ciphertext, token_tail, updated_at, updated_by)
   VALUES ('acme', ?1, 'acme/app', ?2, ?7, ?3, ?4, 'demo', 'demo', 'demo', ?5, ?6, ?1)`,
  login,
  kind,
  label,
  keyId,
  tail,
  AT,
  slot ?? 0,
];

/** 2 人めは、登録ごとに Claude のアカウントが違う。長いメールアドレスは、狭い画面で折り返す */
const ports = (keyId: string): Row[] => [
  port(keyId, "refine", "AB12", ["demo-user", "work"]),
  port(keyId, "implement", "CD34", ["demo-user", "work"]),
  port(keyId, "refine", "JK90", ["demo-partner", "spare"]),
  port(keyId, "implement", "LM12", [
    "demo-partner",
    "demo-partner.with-a-very-long-address@accounts.example.com",
  ]),
  port(keyId, "implement", "NP34", ["demo-partner", "spare", 1]),
  port(keyId, "", "ST78", ["demo-partner", "backup"]),
];

/** 起動したのに、仕事を取りに来なかった口。30 日より前の起動は画面に出ないので、時刻は今から数える */
const unclaimedFire = (now: number): Row => [
  `INSERT INTO routine_fire_attempts (repository, id, issue, run, job, result, http_status,
     called_at, port)
   VALUES ('acme/app', 'demo-unclaimed', 24, 1, 'implement', 'fired', 200, ?,
     'login:demo-user/implement')`,
  now - 60 * 60_000,
];

const askRoutine = (keyId: string): Row => [
  `INSERT INTO ask_routines (account, key_id, wrapped_key, iv, ciphertext, token_tail, updated_at,
     updated_by) VALUES ('acme', ?, 'demo', 'demo', 'demo', 'QR56', ?, 'demo-user')`,
  keyId,
  AT,
];

const answeredAsk: Row = [
  `INSERT INTO routine_asks (id, repository, kind, subject, state, token_hash, fired_at, expires_at,
     http_status, context)
   VALUES ('demo-ask', 'acme/app', 'pull-risk', '7@demo', 'answered', 'demo', ?1, ?1, 200, '{}')`,
  AT + 60_000,
];

/** 仕事は取れたが、Routine に貼った指示文が古い口 */
const outdatedFire = (now: number): Row[] => [
  [
    `INSERT INTO routine_fire_attempts (repository, id, issue, run, job, result, http_status,
       called_at, port)
     VALUES ('acme/app', 'demo-outdated', 25, 1, 'refine', 'fired', 200, ?,
       'login:demo-partner/refine')`,
    now - 2 * 60 * 60_000,
  ],
  [
    `INSERT INTO routine_claims (repository, id, issue, run, job, claimed, received_at)
     VALUES ('acme/app', 'demo-outdated', 25, 1, 'refine', 1, ?)`,
    now - 2 * 60 * 60_000 + 30_000,
  ],
];

const fires = (now: number): Row[] => [unclaimedFire(now), ...outdatedFire(now)];

const routineLabelRun = (issue: number, result: string, labels: string): Row => [
  `INSERT INTO issue_label_runs (repository, issue, result, labels, source, updated_at)
   VALUES ('acme/app', ?, ?, ?, ?, ?)`,
  issue,
  result,
  labels,
  labels === "" ? null : "routine",
  AT + issue * 60_000,
];

const ROUTINE_LABEL_RUNS = [
  routineLabelRun(14, "recorded", "risk:minor,effort:low,priority:p2"),
  routineLabelRun(15, "waiting", ""),
  routineLabelRun(16, "no-key", ""),
];

const labelRun = (issue: number, result: string, labels: string): Row => [
  `INSERT INTO issue_label_runs (repository, issue, result, labels, added, source, model, key_tail, calls,
     input_tokens, output_tokens, updated_at)
   VALUES ('acme/app', ?, ?, ?, ?, 'claude', 'demo-model', 'GH78', 1, 1200, 80, ?)`,
  issue,
  result,
  labels,
  result === "written" ? labels : "",
  AT + issue * 60_000,
];

const opinion = (issue: number, result: string, seen: [string, string, string]): Row => [
  `INSERT INTO label_reviews (repository, issue, run, result, refined, opinion, adopted, model, calls,
     updated_at)
   VALUES ('acme/app', ?, 1, ?, ?, ?, ?, 'demo-model', 1, ?)`,
  issue,
  result,
  ...seen,
  AT + issue * 60_000,
];

const claudeKey = (keyId: string, rank: number, tail: string, failed: boolean): Row => [
  `INSERT INTO claude_keys (account, rank, key_id, wrapped_key, iv, ciphertext, key_tail, updated_at,
     updated_by, used_at, failure, failed_status, failed_at, rest_until)
   VALUES ('acme', ?, ?, 'demo', 'demo', 'demo', ?, ?, 'demo-user', ?, ?, ?, ?, ?)`,
  rank,
  keyId,
  tail,
  AT,
  failed ? AT : AT + DAY,
  ...(failed ? ["billing", 402, AT + DAY, AT + DAY + 60 * 60_000] : [null, null, null, null]),
];

const judges = (keyId: string): Row[] => [
  claudeKey(keyId, 0, "EF56", true),
  claudeKey(keyId, 1, "GH78", false),
  askRoutine(keyId),
  answeredAsk,
];

const instructions = (text: string, day: number): Row => [
  `INSERT INTO label_instructions (repository, instructions, changed_by, changed_at)
   VALUES ('acme/app', ?, 'demo-user', ?)`,
  text,
  AT + day * DAY,
];

const modeChange = (from: string, to: string, day: number): Row => [
  `INSERT INTO repository_mode_changes (repository, from_mode, to_mode, changed_by, changed_at)
   VALUES ('acme/app', ?, ?, 'demo-user', ?)`,
  from,
  to,
  AT + day * DAY,
];

const mergeModes: Row[] = [
  [
    `INSERT INTO merge_mode_changes (repository, from_mode, to_mode, changed_by, changed_at)
     VALUES ('acme/app', NULL, 'hotl', 'demo-user', ?)`,
    AT,
  ],
];

const trunkFeatures: Row = [
  `INSERT INTO trunk_feature_changes (repository, feature, from_on, to_on, changed_by, changed_at)
   VALUES ('acme/website', 'auto-merge', NULL, 1, 'demo-user', ?)`,
  AT,
];

/** acme/website は Trunk を使う（Trunk は PR に列のチェックを付けないので、列のチェックは無しにする） */
const SETTINGS = [
  '{"ISSUE_LABEL_WRITE":"false","MERGE_MODE":"hotl"}',
  '{"MERGE_QUEUE_CHECK":"none","TRUNK_MERGE_PROTECTION":"true","TRUNK_AUTO_MERGE":"true"}',
];

const pull = (repository: string, pr: number): Row => [
  `INSERT INTO pull_requests (repository, pr, issue, author, opened_at)
   VALUES (?1, ?2, iif(?2 = 30, 21, NULL), 'demo-user', ?3)`,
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
    `INSERT INTO check_results (repository, pr, sha, name, app_slug, conclusion, started_at, completed_at)
     VALUES (?, ?, 'demo', ?, ?, 'success', ?, ?)`,
    repository,
    pr,
    name,
    app,
    AT,
    AT + (i + 1) * 60_000,
  ]),
];

/** 本体の Worker が毎時置く様子。古いと気がかりが増えるので、置いた時刻だけは今にする */
const facts = (now: number): Row => [
  "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
  JSON.stringify({
    app: true,
    app_slug: "factory-acme",
    app_missing: [],
    claim_key: true,
    otlp_key: true,
    slack_env: true,
    axiom_env: false,
    slack_users: { octocat: "U0OCTOCAT" },
    port_key: true,
    url: DEMO_WORKER,
    limits: {},
    fire_port_order: "first",
  }),
  now,
];

type DemoPull = {
  pr: number;
  hoursAgo: number;
  byPerson?: boolean;
  unattended?: boolean;
  title?: string;
};

const activityPull = (
  now: number,
  { pr, hoursAgo, byPerson, unattended, title }: DemoPull,
): Row[] => {
  const mergedAt = now - hoursAgo * 60 * 60_000;
  const firedAt = mergedAt - 2 * 60 * 60_000;
  return [
    [
      `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
         sonar_failed, returned, title) VALUES ('acme/app', ?, ?, ?, ?, 0, 0, 0, ?)`,
      pr,
      mergedAt,
      byPerson === true ? 1 : 0,
      firedAt,
      title ?? null,
    ],
    [
      `INSERT INTO runs (repository, issue, run, job, requested_at, fired_at, claimed_at, ended_at,
         end_kind, outcome) VALUES ('acme/app', ?, 1, ?, ?, ?, ?, ?, 'done', ?)`,
      pr,
      unattended === true ? "implement" : "fix",
      firedAt - 60_000,
      firedAt,
      firedAt + 60_000,
      firedAt + 60 * 60_000,
      unattended === true ? "pr-created" : "fixed",
    ],
    [
      `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
       VALUES ('acme/app', ?1, 'demo', 1, ?1, 1, ?2)`,
      pr,
      firedAt + 60 * 60_000,
    ],
  ];
};

/** 自動化の成績。どの長さの期間でも、今と前の両方に記録が入るようにする */
const activity = (now: number): Row[] =>
  [
    { pr: 101, hoursAgo: 1, unattended: true, title: "feat: 見本の機能を足す" },
    {
      pr: 102,
      hoursAgo: 3,
      byPerson: true,
      title:
        "fix: 狭い画面で折り返すほど長い題の、見本の不具合を直す（空白の無い長い名前 demo-very-long-identifier-without-spaces も入る）",
    },
    { pr: 103, hoursAgo: 8, unattended: true },
    { pr: 104, hoursAgo: 15, unattended: true },
    { pr: 105, hoursAgo: 30 },
    { pr: 106, hoursAgo: 40, unattended: true, byPerson: true },
    { pr: 107, hoursAgo: 90, unattended: true },
    { pr: 108, hoursAgo: 130, unattended: true },
    { pr: 109, hoursAgo: 200, byPerson: true },
    { pr: 110, hoursAgo: 280, unattended: true },
  ].flatMap((made) => activityPull(now, made));

/** 「動きの記録」の、マージに結ばれない起動。題は、下の控え（snapshot）にある Issue の分だけ出る */
const demoRun = (issue: number, job: string, firedAt: number, end: string | null): Row => [
  `INSERT INTO runs (repository, issue, run, job, requested_at, fired_at, claimed_at, ended_at,
     end_kind) VALUES ('acme/app', ?1, 1, ?2, ?3, ?3, ?3, iif(?4 IS NULL, NULL, ?3 + 1800000), ?4)`,
  issue,
  job,
  firedAt,
  end,
];

/** 承認を待つ方針の案。「人の番」の Issue に 1 つ */
const policyProposal: Row = [
  `INSERT INTO policy_proposals (repository, comment_id, issue, text, author, updated_at)
   VALUES ('acme/app', 1, 23, ?, 'demo-partner', ?)`,
  "### 変えてよいこと\n\nリポジトリの管理者が、通知の宛先と、ラベル付けの指示を変えられるようにする。\n\n" +
    "### 含まないこと\n\n払うお金の上限と、ほかの人の起動用 API\n\n" +
    "### 戻し方\n\nこの方針で入った PR を戻す。変えた設定は、前の値に手で戻す。",
  AT,
];

/** 承認した方針。Issue へのコメントは、まだ書けていない */
const policyApproval = (now: number): Row[] => [
  [
    `INSERT INTO policy_proposals (repository, comment_id, issue, text, author, updated_at)
     VALUES ('acme/app', 3, 25, ?, 'demo-partner', ?)`,
    "### 変えてよいこと\n\n画面の文言\n\n### 含まないこと\n\n権限\n\n### 戻し方\n\nPR を戻す",
    AT,
  ],
  [
    `INSERT INTO policy_approvals (id, repository, issue, text, approved_by, approved_at, expires_at)
     SELECT 'demo-approval', repository, issue, text, 'demo-user', ?, ?
     FROM policy_proposals WHERE issue = 25`,
    now - DAY,
    now + 29 * DAY,
  ],
];

const splitWork = (name: string) => ({
  goal: `${name}ようにする。`,
  tasks: [`${name}所を作る`],
  acceptance: [`${name}（テスト）`],
});

/** 認めるのを待つ分割の案。「人の番」の Issue に 1 つ */
const splitProposal: Row = [
  `INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at)
   VALUES ('acme/app', 28, 'dec0de000028', 1, ?, 4, ?)`,
  JSON.stringify({
    children: [
      {
        key: "api",
        title: "feat: 通知の宛先を返す API を足す",
        ...splitWork("通知の宛先を読める"),
        risk: "risk:moderate",
        effort: "effort:low",
      },
      {
        key: "screen",
        title: "feat: 通知の宛先を選ぶ画面を足す",
        ...splitWork("通知の宛先を画面で選べる"),
        after: ["api"],
        risk: "risk:moderate",
        effort: "effort:medium",
      },
    ],
    rest: splitWork("古い宛先の設定を使わない"),
    covers: [
      { criterion: "通知の宛先を画面で選べる", by: ["api", "screen"] },
      { criterion: "古い設定が残らない", by: ["rest"] },
    ],
  }),
  AT,
];

const records = (now: number): Row[] => [
  ...fires(now),
  ...activity(now),
  ...reviewedPull(AT),
  policyProposal,
  splitProposal,
  ...policyApproval(now),
  demoRun(24, "implement", now - 20 * 60_000, null),
  demoRun(26, "refine", now - 50 * 60_000, null),
  demoRun(23, "fix", now - 5 * 60 * 60_000, "expired"),
  demoRun(22, "implement", now - 7 * 60 * 60_000, "superseded"),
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

/** 着手の待ちの、種類ごとの見本 */
const WAITING: readonly (readonly [issue: number, over: object])[] = [
  [31, { blockedBy: 2 }],
  [32, { blockedBy: 1 }],
  [33, { overlapWith: [21, 24] }],
  [34, { linkedHold: 30 }],
  [35, { phase: "refine-wait", labels: ["next:refine"], people: ["demo-partner"] }],
];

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
      snapshotIssue(28, { phase: "human-wait", wait: "answer", labels: ["state:needs-answer"] }),
      snapshotIssue(27, { phase: "implementing", people: ["demo-partner"] }),
      ...WAITING.map(([issue, over]) => snapshotIssue(issue, { phase: "implement-wait", ...over })),
    ],
    stoppedUntil: now + 25 * 60_000,
    accountRests: [
      { owner: "demo-user", account: "work", until: now + 40 * 60_000 },
      // ほかの人の休みは、画面に出ない
      { owner: "demo-partner", account: "spare", until: now + 50 * 60_000 },
    ],
  }),
  now,
];

export const demoRows = (key: { keyId: string; publicJwk: string }, now: number): Row[] => [
  ...REPOSITORIES.map((repository, i): Row => [
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, ?, ?)",
    repository,
    ["live", "shadow", "paused"][i] ?? "shadow",
    SETTINGS[i] ?? "{}",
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
  ...ports(key.keyId),
  ...records(now),
  ...checked("acme/app", 30, 4),
  // 合否のチェックだけが届かない（レビューは届く）
  ...checked("acme/website", 8, 3),
  [
    `INSERT INTO reviews (repository, pr, reviewer, reviewer_kind, state, submitted_at)
     VALUES ('acme/website', 8, 'pullfrog[bot]', 'pullfrog', 'commented', ?)`,
    AT,
  ],
  ...mergeModes,
  trunkFeatures,
  modeChange("shadow", "live", 0),
  modeChange("live", "paused", 1),
  modeChange("paused", "live", 2),
  snapshot(now),
  [
    `INSERT INTO github_events (delivery_id, event, action, issue, label, sender, received_at, repository)
     VALUES ('demo-label', 'issues', 'labeled', 21, 'risk:low', 'pullfrog[bot]', ?, 'acme/app')`,
    AT,
  ],
  instructions("決済に触る Issue は、手間を 1 つ重くする。", 0),
  instructions(
    "決済に触る Issue は、文書だけの変更でも risk:severe にする。\n問い合わせから作った Issue は priority:p1 にする。",
    1,
  ),
  ...judges(key.keyId),
  labelRun(12, "written", "risk:low,effort:s"),
  labelRun(13, "recorded", "risk:high,effort:l"),
  ...ROUTINE_LABEL_RUNS,
  opinion(12, "raised", [
    "risk:minor,effort:low,priority:p2",
    "risk:severe,effort:low,priority:p1",
    "risk:severe,effort:low,priority:p2",
  ]),
  opinion(13, "no-key", [
    "risk:moderate,effort:medium,priority:p2",
    "",
    "risk:moderate,effort:medium,priority:p2",
  ]),
];

const trialAnswer = (issue: number, current: string, ...chosen: (string | null)[]) => ({
  issue,
  title: `見本の Issue ${issue}`,
  current,
  chosen,
});

/** 休みの再開。頼みの相手の休みを、試している姿にする */
const demoResume = (now: number): Row[] => [
  [
    `UPDATE issue_snapshots SET snapshot =
       json_set(snapshot, '$.accountRests[0].until', ?) WHERE repository = 'acme/app'
       AND EXISTS (SELECT 1 FROM account_resumes WHERE result = 'queued')`,
    now,
  ],
  ["UPDATE account_resumes SET result = 'resumed' WHERE result = 'queued'"],
];

const demoTrial = (): Row => [
  "UPDATE label_trials SET result = 'done', answers = ? WHERE result = 'queued'",
  JSON.stringify([
    trialAnswer(
      21,
      "risk:moderate,effort:medium,priority:p2",
      "risk:severe,effort:medium,priority:p2",
      "risk:severe,effort:medium,priority:p2",
    ),
    trialAnswer(
      20,
      "risk:minor,effort:low,priority:p3",
      "risk:minor,effort:low,priority:p3",
      "risk:minor,effort:medium,priority:p3",
    ),
    trialAnswer(18, "risk:minor,effort:low,priority:p2", "risk:minor,effort:low,priority:p2", null),
  ]),
];

/** 本体の Worker に頼んだものの、作り物の結果 */
export const demoAnswers = (now: number): Row[] => [
  demoTrial(),
  ["UPDATE split_approvals SET result = 'requested' WHERE result = 'queued'"],
  ...demoResume(now),
  ["UPDATE policy_approvals SET comment_id = 2 WHERE comment_id IS NULL"],
  [
    `UPDATE connection_tests
     SET result = iif(service = 'slack', 'sent', '{"logs":200,"traces":200,"metrics":200}')
     WHERE result = 'queued'`,
  ],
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
      repositories: [...REPOSITORIES, UNREGISTERED].map((name) => ({ full_name: name })),
    },
    "https://slack.com/api/auth.test": { ok: true, team: "Demo", user: "factory-acme" },
    ...Object.fromEntries(
      ["logs", "traces", "metrics"].map((kind) => [
        `https://us-east-1.aws.edge.axiom.co/v1/${kind}`,
        {},
      ]),
    ),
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
