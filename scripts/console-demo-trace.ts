/**
 * 見本の管理画面（scripts/console-demo.ts）の「PR のトレース」に入れる、作り物の PR
 */
import type { Row } from "./console-demo-data.ts";

const MINUTE = 60_000;

/** 分は、PR を開いた時刻から数える。agent の無いものは、本体の分 */
type DemoEvent = {
  name: string;
  span: [number, number];
  agent?: string;
  tool?: string;
  usd?: number;
};

const traceEvent = (
  opened: number,
  { name, span: [from, to], agent, tool, usd }: DemoEvent,
  i: number,
): Row => [
  `INSERT INTO otel_events (id, name, at, session_id, duration_ms, tool_name, success, model, cost_usd,
     attributes, attribute_keys, resource, resource_keys, received_at)
   VALUES ('demo-trace-' || ?, 'claude_code.' || ?, ?, 'demo-session', ?, ?, 1, ?, ?, ?, ?, '{}', '[]', ?)`,
  i,
  name,
  opened + to * MINUTE,
  (to - from) * MINUTE,
  tool ?? null,
  usd === undefined ? null : "demo-model",
  usd ?? null,
  JSON.stringify({ agent_id: agent }),
  agent === undefined ? "[]" : '["agent_id"]',
  opened,
];

const localCheck = (opened: number, name: string, verdict: string, minute: number): Row => [
  `INSERT INTO local_checks (repository, pr, clone, name, verdict, head, duration_ms, at, received_at)
   VALUES ('acme/app', 30, 'demo', ?, ?, 'demo', 40000, ?, ?)`,
  name,
  verdict,
  opened + minute * MINUTE,
  opened,
];

/** 合否は、フックがサブエージェントの終わりの少し後に書く */
const localReview = (opened: number, verdict: string, minute: number): Row => [
  `INSERT INTO local_findings (repository, pr, clone, kind, name, verdict, head, output, at, received_at)
   VALUES ('acme/app', 30, 'demo', 'review', 'prereview', ?, 'demo', '見本の指摘', ?, ?)`,
  verdict,
  opened + minute * MINUTE + 1000,
  opened,
];

const TRACED: readonly DemoEvent[] = [
  { name: "api_request", span: [-40, -36], usd: 0.8 },
  { name: "tool_result", span: [-36, -30], tool: "Edit" },
  { name: "api_request", span: [-28, -25], usd: 0.5, agent: "review-1" },
  { name: "subagent_completed", span: [-29, -24], agent: "review-1" },
  { name: "api_request", span: [-23, -20], usd: 0.4 },
  { name: "tool_result", span: [-20, -18], tool: "Edit" },
  { name: "api_request", span: [-15, -13], usd: 0.3, agent: "review-2" },
  { name: "subagent_completed", span: [-16, -12], agent: "review-2" },
  { name: "tool_result", span: [-10, -8], tool: "Bash", agent: "verify" },
  { name: "api_request", span: [-8, -6], usd: 0.2, agent: "verify" },
  { name: "subagent_completed", span: [-11, -5], agent: "verify" },
];

/** レビュー役に差し戻され、直してから合格した PR。時刻は、checked() が置くチェックの前に収める */
export const reviewedPull = (opened: number): Row[] => [
  [
    `INSERT INTO session_pulls (repository, session_id, pr, title, at)
     VALUES ('acme/app', 'demo-session', 30, '見本の PR', ?)`,
    opened,
  ],
  [
    `INSERT INTO pr_revisions (repository, pr, sha, seq, first_seen_at)
     VALUES ('acme/app', 30, 'demo', 1, ?)`,
    opened,
  ],
  ...TRACED.map((event, i) => traceEvent(opened, event, i)),
  localReview(opened, "stop", -24),
  localReview(opened, "pass", -12),
  localCheck(opened, "lint", "stop", -3),
  localCheck(opened, "lint", "pass", -1),
];
