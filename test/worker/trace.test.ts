/**
 * 管理画面の「PR のトレース」の API（src/console/trace-api.ts）。リポジトリとログイン名はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import {
  call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const TRACE = "/api/accounts/acme/trace";
const HIDDEN = "Acme/Second";
const MINUTE = 60_000;
const PR = 7;
const OPENED = NOW - 60 * MINUTE;
/** 記録の綴りは、台帳の行（REPOSITORY）とも、記録どうしでも違う */
const UPPER = REPOSITORY.toUpperCase();
const LOWER = REPOSITORY.toLowerCase();

const clean = () =>
  env.DB.batch([
    ...[
      "pr_revisions",
      "local_checks",
      "local_findings",
      "github_events",
      "pull_facts",
      "session_pulls",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(HIDDEN),
  ]);

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await clean();
});

const pull = (mergedAt: number | null, repository = UPPER) =>
  env.DB.prepare(
    "INSERT INTO pull_requests (repository, pr, opened_at, merged_at, closed_at) VALUES (?1, ?2, ?3, ?4, ?4)",
  ).bind(repository, PR, OPENED, mergedAt);

const push = (sha: string, at: number, pr = PR, repository = LOWER) =>
  env.DB.prepare(
    "INSERT INTO pr_revisions (repository, pr, sha, seq, first_seen_at) VALUES (?, ?, ?, 1, ?)",
  ).bind(repository, pr, sha, at);

type Check = { id: number; sha: string; conclusion: string; at: number };
const check = ({ id, sha, conclusion, at }: Check, pr = PR, repository = LOWER) =>
  env.DB.prepare(
    `INSERT INTO check_results (repository, id, pr, sha, name, conclusion, started_at, completed_at)
     VALUES (?, ?, ?, ?, 'check', ?, ?, ?)`,
  ).bind(repository, id, pr, sha, conclusion, at, at + MINUTE);

const localCheck = (verdict: "stop" | "pass", at: number) =>
  env.DB.prepare(
    `INSERT INTO local_checks (repository, pr, clone, name, verdict, head, duration_ms, at, received_at)
     VALUES (?, ?, 'clone-1', 'lint', ?, 'aaa', 5000, ?, ?)`,
  ).bind(UPPER, PR, verdict, at, NOW);

const label = (action: string, at: number, { pr = PR, name = "queued", repository = LOWER } = {}) =>
  env.DB.prepare(
    `INSERT INTO github_events (delivery_id, event, action, pr, label, received_at, repository)
     VALUES (?, 'pull_request', ?, ?, ?, ?, ?)`,
  ).bind(crypto.randomUUID(), action, pr, name, at, repository);

type Span = {
  id: string;
  parent_id: string | null;
  kind: string;
  name: string;
  start: number;
  end: number | null;
  result: string | null;
};
type Body = {
  repository: string;
  pr: number;
  title: string | null;
  cost_usd: number | null;
  spans: Span[];
};

const ask = async (code: string, query: Record<string, string>) =>
  call([TRACE, new URLSearchParams(query).toString()].join("?"), await signIn(code));
const read = async () => {
  const response = await ask("code-a", { repository: "acme/APP", pr: String(PR) });
  expect(response.status).toBe(200);
  return (await response.json()) as Body;
};

it("費用の記録が無い PR でも、push とチェックを返し、費用は 0 でなく null にする", async () => {
  await env.DB.batch([
    pull(null),
    push("aaa", OPENED),
    check({ id: 101, sha: "aaa", conclusion: "success", at: OPENED + MINUTE }),
  ]);
  expect(await read()).toEqual({
    repository: REPOSITORY,
    pr: PR,
    title: null,
    cost_usd: null,
    dropped_spans: 0,
    spans: [
      {
        id: "push:aaa",
        parent_id: null,
        kind: "push",
        name: "aaa",
        start: OPENED,
        end: OPENED,
        result: null,
      },
      {
        id: "check:101",
        parent_id: "push:aaa",
        kind: "check",
        name: "check",
        start: OPENED + MINUTE,
        end: OPENED + 2 * MINUTE,
        result: "success",
      },
    ],
  });
});

const factTitle = (title: string | null) =>
  env.DB.prepare(
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, review_failed, sonar_failed, returned, title)
     VALUES (?, ?, ?, 0, 0, 0, 0, ?)`,
  ).bind(UPPER, PR, NOW, title);

const created = (title: string, at: number, session = "session-1", pr = PR) =>
  env.DB.prepare(
    "INSERT INTO session_pulls (repository, session_id, pr, title, at) VALUES (?, ?, ?, ?, ?)",
  ).bind(LOWER, session, pr, title, at);

it("題は、マージした PR の記録を先に、無ければ作ったときの新しい題を返す", async () => {
  await env.DB.batch([
    pull(null),
    created("前の題", OPENED),
    created("作った題", OPENED + MINUTE, "session-2"),
    created("ほかの PR の題", OPENED + 2 * MINUTE, "session-3", PR + 1),
  ]);
  expect((await read()).title).toBe("作った題");
  await factTitle(null).run();
  expect((await read()).title).toBe("作った題");
  await env.DB.prepare("UPDATE pull_facts SET title = 'マージした題'").run();
  expect((await read()).title).toBe("マージした題");
});

it("手元の検査の突き返しと、チェックの失敗を、結果で見分け、検査の出力は返さない", async () => {
  await env.DB.batch([
    pull(null),
    localCheck("stop", OPENED + MINUTE),
    env.DB.prepare(
      `INSERT INTO local_findings (repository, pr, clone, kind, name, verdict, head, output, at, received_at)
       VALUES (?, ?, 'clone-1', 'check', 'lint', 'stop', 'aaa', 'secret-output', ?, ?)`,
    ).bind(UPPER, PR, OPENED + MINUTE, NOW),
    localCheck("pass", OPENED + 2 * MINUTE),
    push("aaa", OPENED + 3 * MINUTE),
    check({ id: 101, sha: "aaa", conclusion: "failure", at: OPENED + 4 * MINUTE }),
  ]);
  const body = await read();
  expect(body.spans.map(({ kind, result }) => [kind, result])).toEqual([
    ["local_check", "rejected"],
    ["local_check", "success"],
    ["push", null],
    ["check", "failure"],
  ]);
  expect(body.spans[0]).toMatchObject({ start: OPENED + MINUTE - 5000, end: OPENED + MINUTE });
  expect(JSON.stringify(body)).not.toContain("secret-output");
});

it("マージの列は、外れた回と、マージまでいた回を返す", async () => {
  const merged = OPENED + 9 * MINUTE;
  await env.DB.batch([
    pull(merged),
    label("labeled", OPENED + MINUTE),
    label("unlabeled", OPENED + 2 * MINUTE),
    label("labeled", OPENED + 5 * MINUTE, { repository: UPPER }),
    // Mergify は、マージした後にラベルを外す
    label("unlabeled", merged + 3000),
    label("labeled", OPENED + 6 * MINUTE, { name: "next:human" }),
  ]);
  const { spans } = await read();
  expect(spans.map(({ kind, start, end, result }) => [kind, start, end, result])).toEqual([
    ["queue", OPENED + MINUTE, OPENED + 2 * MINUTE, null],
    ["queue", OPENED + 5 * MINUTE, merged, "success"],
  ]);
});

it("ほかの PR と、ほかのリポジトリの同じ番号の PR の記録は返さない", async () => {
  const other = "other/tool";
  await env.DB.batch([
    pull(null),
    push("mine", OPENED),
    push("another", OPENED, PR + 1),
    push("theirs", OPENED, PR, other),
    check({ id: 101, sha: "another", conclusion: "success", at: OPENED }, PR + 1),
    check({ id: 102, sha: "theirs", conclusion: "success", at: OPENED }, PR, other),
    label("labeled", OPENED + 1, { pr: PR + 1 }),
    label("labeled", OPENED + 1, { repository: other }),
  ]);
  expect((await read()).spans.map((span) => span.id)).toEqual(["push:mine"]);
});

it("記録の無い PR は 404 にし、スパンが無いだけの PR と分ける", async () => {
  expect((await ask("code-a", { repository: REPOSITORY, pr: String(PR) })).status).toBe(404);
  await pull(null).run();
  expect((await read()).spans).toEqual([]);
});

it("GitHub で見られないリポジトリは、台帳に無いリポジトリと同じ答えにする", async () => {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
    ).bind(HIDDEN),
    pull(null, HIDDEN),
  ]);
  expect((await ask("code-a", { repository: HIDDEN, pr: String(PR) })).status).toBe(200);
  const answers = await Promise.all(
    [HIDDEN, "Acme/missing"].map(async (repository) => {
      const response = await ask("code-external", { repository, pr: String(PR) });
      return [response.status, await response.text()];
    }),
  );
  expect(answers[0]).toEqual(answers[1]);
  expect(answers[0]?.[0]).toBe(400);
});

it("番号でない PR・名指しの無い要求・書き込みは断る", async () => {
  for (const pr of ["", "0", "7.0", "x"]) {
    expect((await ask("code-a", { repository: REPOSITORY, pr })).status, pr).toBe(400);
  }
  expect((await ask("code-a", { repository: REPOSITORY })).status).toBe(400);
  expect((await ask("code-a", { pr: String(PR) })).status).toBe(400);
  const who = await signIn("code-a");
  expect((await call(TRACE, { ...who, method: "PUT", body: {} })).status).toBe(405);
});
