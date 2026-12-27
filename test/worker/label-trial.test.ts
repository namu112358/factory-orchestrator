/**
 * 過去の Issue での試し。管理画面の API（src/console/label-trial-api.ts）から、本体の Worker の受け口（src/dispatch/label-trial.ts）まで通す。
 * GitHub と Claude API は偽物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handleConsole } from "../../src/console/worker.ts";
import { handleLabelTrial } from "../../src/dispatch/label-trial.ts";
import {
  accessToken,
  cleanConsole,
  consoleEnv,
  HOST,
  NOW,
  prepareConsole,
  REPOSITORY,
  screen,
  seed,
  signIn,
  team,
} from "./support/console.ts";
import { newKey, storeClaudeKeys } from "./support/stored-port.ts";

const LIGHT = { risk: "risk:minor", effort: "effort:low", priority: "priority:p2" };
const HEAVY = { risk: "risk:severe", effort: "effort:low", priority: "priority:p2" };
const list = (labels: Record<string, string>) => Object.values(labels).join(",");
const SONNET = "claude-sonnet-5-6";
const OPUS = "claude-opus-5-6";

type Asked = { model: string; system: string; messages: { content: string }[] };

const issue = (number: number, labels: string[], over = {}) => ({
  number,
  title: `題 ${number}`,
  body: "本文-SECRET-MARK",
  state: "closed",
  labels: labels.map((name) => ({ name })),
  ...over,
});
const LABELED = ["bug", ...Object.values(LIGHT)];
let issues: unknown[] = [];
let asked: Asked[] = [];
let written: string[] = [];
let workerCalls: { url: string; body: string }[] = [];
let mode = "live";
let privateJwk = "";

async function outside(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (request.method !== "GET" && !request.url.startsWith("https://api.anthropic.com/"))
    written.push(request.url);
  if (!request.url.startsWith("https://api.anthropic.com/")) return Response.json(issues);
  const body = await request.json<Asked>();
  asked.push(body);
  if (body.messages[0]?.content.includes("題 9")) return Response.json({}, { status: 500 });
  return Response.json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: body.model,
    content: [{ type: "text", text: JSON.stringify(body.model === OPUS ? HEAVY : LIGHT) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

const workerEnv = () =>
  ({
    ...env,
    GITHUB_REPOSITORY: REPOSITORY,
    FIRE_PORTS_PRIVATE_KEY: privateJwk,
    DIRECTOR_MODE: mode,
    GITHUB_READ_TOKEN: "test-read-token",
    GITHUB_WRITE_TOKEN: "test-write-token",
  }) as unknown as Env;

const knock = (id: unknown, now = NOW) =>
  handleLabelTrial(
    new Request("https://worker.example/trial", { method: "POST", body: JSON.stringify({ id }) }),
    workerEnv(),
    { fetch: outside, now: () => now },
  );

async function worker(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const body = await request.text();
  workerCalls.push({ url: request.url, body });
  return knock((JSON.parse(body) as { id: string }).id);
}

async function attempt(code: string, body: object, fetcher: typeof fetch = worker) {
  const who = await signIn(code);
  const headers = {
    "cf-access-jwt-assertion": who.token ?? (await accessToken(team)),
    cookie: who.cookie,
    "x-factory-console": "1",
  };
  const request = new Request(`${HOST}/api/accounts/acme/trials`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      repository: "acme/app",
      instructions: "決済は重く",
      models: [SONNET],
      ...body,
    }),
  });
  const response = await handleConsole(request, consoleEnv(), {
    fetch: fetcher,
    now: () => NOW,
    screen,
  });
  return { status: response.status, body: await response.json<Record<string, any>>() };
}

const rows = async () =>
  (await env.DB.prepare("SELECT * FROM label_trials ORDER BY created_at").all()).results;

beforeAll(prepareConsole);
beforeEach(async () => {
  await seed();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO worker_status (account, facts, checked_at)
     VALUES ('acme', '{"url":"https://worker.example"}', ?)`,
  )
    .bind(NOW)
    .run();
  const key = await newKey();
  ({ privateJwk } = key);
  await storeClaudeKeys(key.publicJwk, "acme", "sk-ant-test-not-a-real-key-QX77");
  issues = [issue(7, LABELED)];
  asked = [];
  written = [];
  workerCalls = [];
  mode = "live";
});
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanConsole();
  for (const table of ["label_trials", "claude_keys", "worker_status", "label_instructions"])
    await env.DB.exec(`DELETE FROM ${table}`);
});

describe("過去の Issue で試す", () => {
  it("書いた指示とモデルで、ラベルのそろった Issue だけを見立て、並べて返す。保存も GitHub への書き込みもしない", async () => {
    issues = [
      issue(12, ["risk:minor"]),
      issue(11, LABELED, { pull_request: {} }),
      issue(9, LABELED),
      issue(7, LABELED, { state: "open" }),
    ];
    const { status, body } = await attempt("code-admin", { models: [SONNET, OPUS] });
    expect(status).toBe(200);
    expect(body).toEqual({
      models: [SONNET, OPUS],
      answers: [
        { issue: 9, title: "題 9", current: list(LIGHT), chosen: [null, null] },
        { issue: 7, title: "題 7", current: list(LIGHT), chosen: [list(LIGHT), list(HEAVY)] },
      ],
    });
    expect(asked).toHaveLength(4);
    expect(asked[0]?.system).toContain("決済は重く");
    expect(
      asked.map(({ messages }) => messages[0]?.content).join(""),
      "今のラベルは渡さない",
    ).not.toContain("risk:minor");
    expect(written).toEqual([]);
    expect(await env.DB.prepare("SELECT * FROM label_instructions").first()).toBeNull();
    expect(JSON.stringify(await rows())).not.toContain("SECRET-MARK");
    expect(workerCalls).toHaveLength(1);
    expect(workerCalls[0]?.url).toBe(`https://worker.example/r/${REPOSITORY}/trial`);
    expect(workerCalls[0]?.body, "試す中身は送らない").not.toContain("決済");
  });

  it("新しいほうから 5 件まで", async () => {
    issues = [20, 19, 18, 17, 16, 15].map((n) => issue(n, LABELED));
    const { body } = await attempt("code-admin", {});
    expect(body["answers"].map((a: { issue: number }) => a.issue)).toEqual([20, 19, 18, 17, 16]);
  });

  it.each([
    ["止めている", () => (mode = "paused"), /止めている/u],
    ["キーが無い", () => (privateJwk = ""), /キーがありません/u],
    ["そろった Issue が無い", () => (issues = []), /そろった Issue/u],
  ])("%sなら、Claude API を呼ばず、理由を返す", async (_, given, reason) => {
    given();
    const { status, body } = await attempt("code-admin", {});
    expect(status).toBe(502);
    expect(body["error"]).toMatch(reason);
    expect(asked).toEqual([]);
  });

  it("本体の Worker に届かなければ、やり直すように返す", async () => {
    const down = () => Promise.reject(new Error("届かない"));
    expect(await attempt("code-admin", {}, down)).toMatchObject({ status: 502 });
  });

  it("管理しない人・見ていないリポジトリ・選べないモデル・重なったモデルは断り、知らせない", async () => {
    expect((await attempt("code-a", {})).status).toBe(403);
    expect((await attempt("code-admin", { repository: "acme/unknown" })).status).toBe(400);
    expect((await attempt("code-admin", { models: ["claude-haiku-4-5"] })).status).toBe(400);
    expect((await attempt("code-admin", { models: [SONNET, SONNET] })).status).toBe(400);
    expect((await attempt("code-admin", { models: [] })).status).toBe(400);
    expect(workerCalls).toEqual([]);
  });

  it("リポジトリごとに 24 時間で 20 回まで", async () => {
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20)
       INSERT INTO label_trials (id, repository, instructions, models, result, created_by, created_at)
       SELECT 'old-' || i, 'acme/app', '', 'm', 'done', 'boss', ? FROM n`,
    )
      .bind(NOW - 1000)
      .run();
    expect((await attempt("code-admin", {})).status).toBe(429);
    await env.DB.prepare("UPDATE label_trials SET created_at = ?")
      .bind(NOW - 86_400_000)
      .run();
    expect((await attempt("code-admin", {})).status).toBe(200);
    expect(await rows(), "上限を数え終えた頼みは消す").toHaveLength(1);
  });
});

describe("POST /trial", () => {
  const id = "7b0f1f0a-6c1d-4a53-9d0a-0a4b5c6d7e8f";
  const place = (repository = "acme/app") =>
    env.DB.prepare(
      `INSERT INTO label_trials (id, repository, instructions, models, result, created_by, created_at)
       VALUES (?, ?, '', ?, 'queued', 'boss', ?)`,
    )
      .bind(id, repository, SONNET, NOW)
      .run();

  it("置いた頼みを 1 度だけ受け、答えに結果を入れない", async () => {
    await place();
    const first = await knock(id);
    expect([first.status, await first.json()]).toEqual([200, { finished: true }]);
    expect((await knock(id)).status).toBe(404);
    expect(asked).toHaveLength(1);
  });

  it("知らない ID・形の違う ID・ほかのリポジトリの頼み・1 分を過ぎた頼みは受けない", async () => {
    expect((await knock(id)).status).toBe(404);
    expect((await knock("x")).status).toBe(400);
    await place("acme/other");
    expect((await knock(id)).status).toBe(404);
    await env.DB.exec("UPDATE label_trials SET repository = 'acme/app'");
    expect((await knock(id, NOW + 60_000)).status).toBe(404);
    expect(asked).toEqual([]);
  });
});
