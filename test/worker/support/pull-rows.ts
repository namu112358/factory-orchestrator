/** マージした PR の問い合わせのテストが、D1 に入れる行 */
import { env } from "cloudflare:workers";

import { FAKE_REPOSITORY as REPO } from "./fake-github.ts";

export const spent = (id: string, cost: number | null, tokens: number | null = 10) =>
  env.DB.prepare(
    `INSERT INTO otel_events (repository, id, name, at, session_id, cost_usd, input_tokens,
       cache_read_tokens, attributes, attribute_keys, resource, resource_keys, received_at)
     VALUES (?, ?, 'claude_code.api_request', 1, ?, ?, ?, ? * 9, '{}', '[]', '{}', '[]', 1)`,
  ).bind(REPO, `e-${id}`, id, cost, tokens, tokens);

export const merged = (pr: number, issue: number | null, at: number, headRef = "x") =>
  env.DB.prepare(
    "INSERT INTO pull_requests (repository, pr, issue, merged_at, head_ref) VALUES (?, ?, ?, ?, ?)",
  ).bind(REPO, pr, issue, at, headRef);
export const outcome = (pr: number, kind: string, source: number, at: number) =>
  env.DB.prepare(
    `INSERT INTO pull_outcomes (repository, pr, kind, source_kind, source, at, received_at)
     VALUES (?, ?, ?, 'pull', ?, ?, ?)`,
  ).bind(REPO, pr, kind, source, at, at);
export const revision = (pr: number, issue: number, seq: number, run: number | null) =>
  env.DB.prepare(
    `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
  ).bind(REPO, pr, `s${seq}`, seq, issue, run);
export const run = (issue: number, n: number, job: string, claimedAt: number | null = 1) =>
  env.DB.prepare(
    "INSERT INTO runs (repository, issue, run, job, claimed_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(REPO, issue, n, job, claimedAt);
export const labels = (id: string, issue: number, risk: string, at: number) => [
  env.DB.prepare(
    "INSERT INTO github_events (delivery_id, event, received_at, repository) VALUES (?, 'issues', ?, ?)",
  ).bind(id, at, REPO),
  env.DB.prepare(
    `INSERT INTO tasks (delivery_id, issue, risk, difficulty, received_at, repository)
     VALUES (?, ?, ?, 'effort:low', ?, ?)`,
  ).bind(id, issue, risk, at, REPO),
];
