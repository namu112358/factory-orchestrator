/**
 * AI の PR を、オーケストレーターの App が作る（`/claim` の pr_creator・`/done` の pull_request）。鍵と値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { prCreator } from "../../src/dispatch/core/open-pull.ts";
import { handleClaim, handleDone } from "../../src/dispatch/routine.ts";
import { handleSessionPull } from "../../src/dispatch/session-pull.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { GO, label, openPull, SHA } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const REPO = FAKE_REPOSITORY;
/** 「解説」を URL に入れた形 */
const EXPLAINER_PATH = "/artifacts/%E8%A7%A3%E8%AA%AC";

/** PR を作るトークンに求める範囲（1 つのリポジトリの、PR の書き込みと中身の読み取りだけ） */
const PR_TOKEN = {
  repositories: [REPO.split("/")[1]],
  permissions: { pull_requests: "write", contents: "read" },
};

type Fake = {
  asked: string[];
  /** POST /pulls に送られた本文 */
  sent: unknown[];
  /** access_tokens に送られた本文 */
  minted: unknown[];
  /** POST /issues/{n}/assignees に送られた PR の番号と本文 */
  assigned: { pr: number; body: unknown }[];
  /** PUT /pulls/{n}/artifacts/{name} に送られた先（符号化したまま）と本文 */
  placed: { path: string; body: unknown }[];
  fetcher: typeof fetch;
};

/** App のトークンを作る口（インストールを引く・トークンを作る）。ほかは null */
function tokenAnswer(path: string, body: unknown, minted: unknown[]): Response | null {
  if (path === `/repos/${REPO}/installation`) return Response.json({ id: 42 });
  if (path !== "/app/installations/42/access_tokens") return null;
  minted.push(body);
  const expires = new Date(Date.now() + 3_600_000).toISOString();
  return Response.json({ token: "pr-token", expires_at: expires }, { status: 201 });
}

/** 担当者を決めるための読み（GET /activity・GET /issues/{n}）。置いていなければ null */
const personAnswer = (
  path: string,
  { pushers, holders }: { pushers?: string[]; holders?: Record<number, string[]> },
): Response | null => {
  if (path === `/repos/${REPO}/activity` && pushers)
    return Response.json(pushers.map((login) => ({ activity_type: "push", actor: { login } })));
  const issue = new RegExp(`^/repos/${REPO}/issues/(\\d+)$`, "u").exec(path)?.[1];
  const logins = issue === undefined ? undefined : holders?.[Number(issue)];
  return logins ? Response.json({ assignees: logins.map((login) => ({ login })) }) : null;
};

/** Octokit は JWT でないトークンを token の形で送る（GitHub は Bearer と同じに受ける） */
const isPrToken = (init: RequestInit): boolean =>
  /^(?:bearer|token) pr-token$/iu.test(new Headers(init.headers).get("authorization") ?? "");

/**
 * 偽の GitHub。pulls: POST /pulls の status（201 なら number 77 の PR を作る）・refusal: 断るときの本文・open: 同じブランチの開いた PR の番号・
 * unreadable: 開いた PR の一覧を読めない（500）・
 * unassignable: 担当者に足せない（本物と同じに、201 で、足せない人を外した担当者を返す）・
 * artifact: PUT /pulls/{n}/artifacts/{name} の status（並べると 1 回ずつ使い、最後のものを続ける）・explainer: 解説だけの status・pushers: ブランチに push した人（新しい順。無ければ、読めない）・
 * holders: Issue の番号ごとの担当者・compare: GET /compare/main...{ブランチ} の答え
 */
function fakeGithub(
  opts: {
    pulls?: number;
    refusal?: unknown;
    open?: number[];
    unreadable?: boolean;
    unassignable?: boolean;
    artifact?: number | number[];
    explainer?: number;
    pushers?: string[];
    holders?: Record<number, string[]>;
    compare?: () => Response;
  } = {},
): Fake {
  const asked: string[] = [];
  const sent: unknown[] = [];
  const minted: unknown[] = [];
  const assigned: Fake["assigned"] = [];
  const placed: Fake["placed"] = [];
  /** POST /issues/{n}/assignees。ほかは null */
  const assignAnswer = (path: string, body: unknown): Response | null => {
    const assigning = new RegExp(`^/repos/${REPO}/issues/(\\d+)/assignees$`, "u").exec(path);
    if (!assigning) return null;
    assigned.push({ pr: Number(assigning[1]), body });
    const logins = opts.unassignable ? [] : (body as { assignees: string[] }).assignees;
    return Response.json({ assignees: logins.map((login) => ({ login })) }, { status: 201 });
  };
  /** PR に足す書き込み（担当者と、PUT /pulls/{n}/artifacts/{name}）。ほかは null */
  const addAnswer = (route: string, body: unknown): Response | null => {
    const [method = "", path = ""] = route.split(" ");
    if (method === "POST") return assignAnswer(path, body);
    if (method !== "PUT" || !path.includes("/artifacts/")) return null;
    placed.push({ path, body });
    if (path.endsWith(EXPLAINER_PATH) && opts.explainer !== undefined)
      return Response.json({}, { status: opts.explainer });
    const answers = [opts.artifact ?? 201].flat();
    return Response.json({}, { status: answers[placed.length - 1] ?? answers.at(-1) });
  };
  /** 向き先との差分（GET /compare）。ほかは null */
  const compareAnswer = (path: string): Response | null =>
    path.startsWith(`/repos/${REPO}/compare/main...`) ? (opts.compare?.() ?? null) : null;
  /** PR を作る前に呼ぶ口（トークンと、担当者を決めるための読みと、向き先との差分）。ほかは null */
  const readAnswer = (path: string, body: unknown): Response | null =>
    tokenAnswer(path, body, minted) ?? personAnswer(path, opts) ?? compareAnswer(path);
  /** 開いた PR の一覧（GET /pulls）と、PR を作る口（POST /pulls） */
  const pullsAnswer = (method: string, body: unknown, head: string | null): Response => {
    // 積む先のブランチに開いた PR は無い（あるときのスタックへのつなぎは stack-pull.test.ts）
    if (head?.endsWith(":someone/lower")) return Response.json([]);
    if (method === "GET" && opts.unreadable) return new Response("{}", { status: 500 });
    if (method === "GET") return Response.json((opts.open ?? []).map((number) => ({ number })));
    sent.push(body);
    const status = opts.pulls ?? 201;
    return Response.json(status === 201 ? { number: 77 } : (opts.refusal ?? {}), { status });
  };
  const answer = (url: URL, init: RequestInit = {}): Response => {
    const method = init.method ?? "GET";
    asked.push(`${method} ${url.pathname}${url.search}`);
    const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
    const ready = readAnswer(url.pathname, body);
    if (ready !== null) return ready;
    const authorized = isPrToken(init);
    const added = authorized ? addAnswer(`${method} ${url.pathname}`, body) : null;
    if (added !== null) return added;
    if (!authorized || url.pathname !== `/repos/${REPO}/pulls`)
      return new Response("{}", { status: 401 });
    return pullsAnswer(method, body, url.searchParams.get("head"));
  };
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(answer(new URL(String(input)), init))) as typeof fetch;
  return { asked, sent, minted, assigned, placed, fetcher };
}

async function appEnv(f: Factory): Promise<Env> {
  return {
    ...f.workerEnv(),
    GITHUB_PR_APP_ID: "12345",
    GITHUB_PR_APP_PRIVATE_KEY: await testAppPem(),
  } as Env;
}

/** 実装の回 1 を取って、合言葉を返す */
async function claimed(f: Factory, issue: number): Promise<string> {
  await label(f, issue, GO);
  await f.settle();
  const answer = await f.claim(issue, 1);
  expect(answer.claimed).toBe(true);
  await f.settle();
  return answer.token ?? "";
}

const pull = (issue: number, head = `claude/issue-${issue}-feature`) => ({
  head,
  title: "feat(director): 足す",
  body: `Closes #${issue}`,
});

function done(
  workerEnv: Env,
  fake: Fake,
  body: Record<string, unknown>,
  token: string,
): Promise<Response> {
  const request = new Request("https://worker.example/done", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return handleDone(request, workerEnv, {
    fetch: fake.fetcher,
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
  });
}

const peopleWrites = (issue: number) =>
  rows<{
    pr: number;
    kind: string;
    login: string | null;
    result: string;
    reason: string | null;
    http_status: number | null;
  }>(
    "SELECT pr, kind, login, result, reason, http_status FROM pull_people_writes WHERE issue = ? ORDER BY at, rowid",
    issue,
  );

const doneResults = (issue: number) =>
  rows<{ outcome: string; result: string }>(
    "SELECT outcome, result FROM routine_dones WHERE issue = ? ORDER BY received_at, rowid",
    issue,
  );

describe("/claim の pr_creator", () => {
  it("PR を作る App の値がそろっていれば app、無ければ routine", async () => {
    const f = await Factory.create("live");
    await label(f, 4701, GO);
    await label(f, 4702, GO);
    await f.settle();
    const ask = async (issue: number, workerEnv: Env) => {
      const request = new Request("https://worker.example/claim", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.ROUTINE_CLAIM_KEY}`,
        },
        body: JSON.stringify({ issue, run: 1 }),
      });
      return (await handleClaim(request, workerEnv)).json<{ pr_creator: string }>();
    };
    expect((await ask(4701, await appEnv(f))).pr_creator).toBe("app");
    expect((await ask(4702, f.workerEnv())).pr_creator).toBe("routine");
  });
});

describe("checkDone（終わりを受けられるかだけを答える）", () => {
  it("合言葉と回と終わり方を確かめるが、終わりも記録も書かない", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4720);
    const base = { issue: 4720, run: 1, token };
    const check = (input: Parameters<Director["checkDone"]>[0]) =>
      runInDurableObject(f.stub, (instance: Director) => instance.checkDone(input));
    expect(await check({ ...base, outcome: "pr-created" })).toEqual({
      ok: true,
      outcome: "pr-created",
      repeated: false,
      owner: "someone",
      job: "implement",
      assessed: false,
    });
    expect(await check({ ...base, outcome: "refined" })).toEqual({
      ok: false,
      reason: "mismatch",
      assessed: false,
    });
    expect(await check({ ...base, token: "wrong", outcome: "pr-created" })).toEqual({
      ok: false,
      reason: "unauthorized",
      assessed: false,
    });
    await f.settle();
    expect(await doneResults(4720)).toEqual([]);
    expect(await f.planOf(4720)).toMatchObject({ phase: "implementing", run: 1 });
  });
});

describe("heldByAi（AI がその Issue を進めているか）", () => {
  it("回が動いている間と PR を作り終えた後は進めている。知らない Issue と、人が引き取った後は進めていない", async () => {
    const f = await Factory.create("live");
    const held = () => runInDurableObject(f.stub, (d: Director) => d.heldByAi(4746));
    expect(await held()).toBe(false);
    const token = await claimed(f, 4746);
    expect(await held()).toBe(true);
    const made = { issue: 4746, run: 1, outcome: "pr-created" } as const;
    await f.stub.finish({ ...made, token });
    await f.settle();
    expect(await held()).toBe(true);
    await label(f, 4746, ["next:human"]);
    await f.settle();
    expect(await held()).toBe(false);
  });
});

describe("/done の pull_request", () => {
  it("合言葉と回を確かめてから、Pull requests の書き込みと Contents の読み取りだけのトークンで draft の PR を作り、終わりを受ける", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4711);
    const fake = fakeGithub();
    const body = { issue: 4711, run: 1, outcome: "pr-created", pull_request: pull(4711) };
    const response = await done(await appEnv(f), fake, body, token);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      done: true,
      issue: 4711,
      run: 1,
      outcome: "pr-created",
      pull_request: 77,
    });
    expect(fake.minted).toEqual([PR_TOKEN]);
    expect(fake.sent).toEqual([
      {
        title: "feat(director): 足す",
        head: "claude/issue-4711-feature",
        base: "main",
        body: "Closes #4711",
        draft: true,
      },
    ]);
    await f.settle();
    expect(await f.planOf(4711)).toMatchObject({ phase: "review-wait", turn: "outside" });
  });

  it("App を 1 つにまとめたとき（ID が読み書きの App と同じ）は、読み書きの App の秘密鍵で PR を作る", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4719);
    const fake = fakeGithub();
    const one = {
      ...f.workerEnv(),
      GITHUB_PR_APP_ID: "12345",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    } as Env;
    const body = { issue: 4719, run: 1, outcome: "pr-created", pull_request: pull(4719) };
    const response = await done(one, fake, body, token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ done: true, pull_request: 77 });
    expect(fake.minted).toEqual([PR_TOKEN]);
  });

  it("GITHUB_PR_APP_ID を置かなくても、読み書きの App があれば /claim は app と答え、/done がその App で PR を作る", async () => {
    const f = await Factory.create("live");
    const only = {
      ...f.workerEnv(),
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    } as Env;
    expect(prCreator(only)).toBe("app");
    const token = await claimed(f, 4720);
    const fake = fakeGithub();
    const body = { issue: 4720, run: 1, outcome: "pr-created", pull_request: pull(4720) };
    const response = await done(only, fake, body, token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ done: true, pull_request: 77 });
    expect(fake.sent).toMatchObject([{ draft: true }]);
  });

  it("同じブランチの PR がもう開いていれば（422。前の呼び出しで作った後に答えが届かなかった）、その PR を作ったものとする", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4712);
    const body = { issue: 4712, run: 1, outcome: "pr-created", pull_request: pull(4712) };
    const found = fakeGithub({ pulls: 422, open: [66] });
    const response = await done(await appEnv(f), found, body, token);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "pr-created", pull_request: 66 });
    expect(found.asked.slice(-2)).toEqual([
      `GET /repos/${REPO}/pulls?head=${REPO.split("/")[0]}%3Aclaude%2Fissue-4712-feature&base=main&state=open`,
      `POST /repos/${REPO}/issues/66/assignees`,
    ]);
    expect(found.assigned).toEqual([{ pr: 66, body: { assignees: ["someone"] } }]);
  });

  it("受けた後の呼び直しは PR を作らずに通す（その間に PR が閉じていても、duplicate と同じ 200）", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4716);
    const body = { issue: 4716, run: 1, outcome: "pr-created", pull_request: pull(4716) };
    expect((await done(await appEnv(f), fakeGithub(), body, token)).status).toBe(200);
    const closed = fakeGithub({ pulls: 422, open: [] });
    const again = await done(await appEnv(f), closed, body, token);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ done: true, issue: 4716, run: 1, outcome: "pr-created" });
    expect(closed.asked).toEqual([]);
    await f.settle();
    expect(await doneResults(4716)).toEqual([
      { outcome: "pr-created", result: "accepted" },
      { outcome: "pr-created", result: "duplicate" },
    ]);
  });

  it("合言葉が違う・ほかの Issue のブランチなら、GitHub を呼ばずに断る（終わりも受けない）", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4713);
    const fake = fakeGithub();
    const workerEnv = await appEnv(f);
    const wrong = await done(
      workerEnv,
      fake,
      { issue: 4713, run: 1, outcome: "pr-created", pull_request: pull(4713) },
      "wrong-token",
    );
    expect(wrong.status).toBe(401);
    const other = await done(
      workerEnv,
      fake,
      { issue: 4713, run: 1, outcome: "pr-created", pull_request: pull(4713, "claude/issue-4714") },
      token,
    );
    expect(other.status).toBe(400);
    expect(fake.asked).toEqual([]);
    await f.settle();
    expect(await f.planOf(4713)).toMatchObject({ phase: "implementing", run: 1 });
  });

  it("PR を作れなければ 502 で、終わりを受けない（Routine は呼び直すか failed で終える）", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4715);
    const workerEnv = await appEnv(f);
    const body = { issue: 4715, run: 1, outcome: "pr-created", pull_request: pull(4715) };
    const failed = await done(workerEnv, fakeGithub({ pulls: 500 }), body, token);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ reason: "pr-create-failed" });
    const none = await done(workerEnv, fakeGithub({ pulls: 422, open: [] }), body, token);
    expect(none.status, "422 なのに開いた PR が無い").toBe(502);
    const noApp = await done(f.workerEnv(), fakeGithub(), body, token);
    expect(noApp.status, "PR を作る App が置かれていない").toBe(502);
    await f.settle();
    expect(await doneResults(4715)).toEqual([]);

    const gaveUp = await done(
      workerEnv,
      fakeGithub(),
      { issue: 4715, run: 1, outcome: "failed" },
      token,
    );
    expect(gaveUp.status).toBe(200);
  });
});

describe("/done の pull_request と、AI の回に変えさせないファイル", () => {
  const comparing = (...files: { filename: string; previous_filename?: string }[]) =>
    fakeGithub({
      compare: () => Response.json({ merge_base_commit: { sha: "c3".repeat(20) }, files }),
    });
  const guardedEnv = async (f: Factory, paths = ".claude/,AGENTS.md") =>
    ({
      ...(await appEnv(f)),
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
      PROTECTED_PATHS: paths,
    }) as Env;
  const comparisons = (fake: Fake) => fake.asked.filter((asked) => asked.includes("/compare/"));

  it("変えていれば PR を作らずに 400 で断り、戻せば、同じ /done で作れる", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4731);
    const workerEnv = await guardedEnv(f);
    const body = { issue: 4731, run: 1, outcome: "pr-created", pull_request: pull(4731) };
    const changed = comparing(
      { filename: "src/a.ts" },
      { filename: ".claude/settings.json" },
      { filename: "docs/a.md", previous_filename: "AGENTS.md" },
    );
    const refused = await done(workerEnv, changed, body, token);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      reason: "protected-paths",
      files: [".claude/settings.json", "AGENTS.md"],
    });
    expect(comparisons(changed)).toHaveLength(1);
    expect(changed.sent).toEqual([]);
    await f.settle();
    expect(await doneResults(4731)).toEqual([]);
    expect(await f.planOf(4731)).toMatchObject({ phase: "implementing", run: 1 });

    const reverted = await done(workerEnv, comparing({ filename: "src/a.ts" }), body, token);
    expect(reverted.status).toBe(200);
    expect(await reverted.json()).toMatchObject({ done: true, pull_request: 77 });
  });

  it("前に受けた終わりの呼び直しでは、差分を読まずに通す", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4732);
    const workerEnv = await guardedEnv(f);
    const body = { issue: 4732, run: 1, outcome: "pr-created", pull_request: pull(4732) };
    expect((await done(workerEnv, comparing(), body, token)).status).toBe(200);
    const again = comparing({ filename: "AGENTS.md" });
    expect((await done(workerEnv, again, body, token)).status).toBe(200);
    expect(again.asked).toEqual([]);
  });

  it("設定が無ければ、差分を読まない", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4733);
    const fake = comparing({ filename: "AGENTS.md" });
    const body = { issue: 4733, run: 1, outcome: "pr-created", pull_request: pull(4733) };
    expect((await done(await guardedEnv(f, ""), fake, body, token)).status).toBe(200);
    expect(comparisons(fake)).toEqual([]);
  });

  it("台帳を読めない間は、Worker の値では断らない", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4739);
    const fake = comparing({ filename: "AGENTS.md" });
    const workerEnv = { ...(await guardedEnv(f)), unreadSettings: "unavailable" } as Env;
    const body = { issue: 4739, run: 1, outcome: "pr-created", pull_request: pull(4739) };
    expect((await done(workerEnv, fake, body, token)).status).toBe(200);
    expect(comparisons(fake)).toEqual([]);
  });

  it("差分を読めない・読み切れない・読めない項目があるだけなら、断らずに作る", async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }));
    const cases: [number, Fake, string?][] = [
      [4734, fakeGithub({ compare: () => new Response("{}", { status: 502 }) })],
      [4735, fakeGithub({ compare: () => Response.json({}) })],
      [4736, comparing(...many)],
      [4737, comparing({ filename: "src/a.ts" }), "AGENTS.md,*.yml"],
    ];
    for (const [issue, fake, paths] of cases) {
      const f = await Factory.create("live");
      const token = await claimed(f, issue);
      const body = { issue, run: 1, outcome: "pr-created", pull_request: pull(issue) };
      expect((await done(await guardedEnv(f, paths), fake, body, token)).status).toBe(200);
      expect(comparisons(fake)).toHaveLength(1);
      expect(fake.sent).toHaveLength(1);
    }
  });

  it("読み切れなくても、読めた範囲に当たりがあれば断る", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4738);
    const many = Array.from({ length: 299 }, (_, i) => ({ filename: `f${i}` }));
    const fake = comparing(...many, { filename: "AGENTS.md" });
    const body = { issue: 4738, run: 1, outcome: "pr-created", pull_request: pull(4738) };
    expect((await done(await guardedEnv(f), fake, body, token)).status).toBe(400);
  });
});

/** 非公開のリポジトリで、ブランチを読めないときの形 */
const REFUSAL = {
  message: "Validation Failed",
  errors: [{ resource: "PullRequest", field: "head", code: "invalid" }],
};

describe("GitHub が PR を断った理由", () => {
  const said = "GitHub の答え: Validation Failed / PullRequest head invalid";
  const none = `PR を作れません（HTTP 422。同じブランチの開いた PR もありません）。${said}`;

  /** 実装の回を取り、REFUSAL で断る GitHub に /done を送る口を返す */
  async function refusedDone(issue: number) {
    const f = await Factory.create("live");
    const token = await claimed(f, issue);
    const body = { issue, run: 1, outcome: "pr-created", pull_request: pull(issue) };
    return async (opts: Parameters<typeof fakeGithub>[0]) =>
      done(await appEnv(f), fakeGithub({ refusal: REFUSAL, ...opts }), body, token);
  }

  it("422 で、開いた PR も無ければ、GitHub の文をログと /done の答えに入れる（トークンは入れない）", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const send = await refusedDone(4717);
    const answer = await send({ pulls: 422, open: [] });
    expect(answer.status).toBe(502);
    const shown = await answer.json();
    expect(shown).toMatchObject({ reason: "pr-create-failed", detail: none });
    expect(log).toHaveBeenCalledWith("AI の PR を作れませんでした", { issue: 4717, reason: none });
    expect(JSON.stringify([shown, log.mock.calls])).not.toContain("pr-token");
  });

  it("422 のほかの断りと、開いた PR を読めないときも、GitHub の文を残す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const send = await refusedDone(4718);
    const detailOf = async (opts: Parameters<typeof send>[0]) =>
      (await (await send(opts)).json<{ detail: string }>()).detail;
    expect(await detailOf({ pulls: 403 })).toBe(`PR を作れません（HTTP 403）。${said}`);
    expect(await detailOf({ pulls: 422, unreadable: true })).toBe(
      `PR を作れません（HTTP 422。開いた PR を読めません（HTTP 500））。${said}`,
    );
  });
});

describe("/done で作った PR の担当者", () => {
  it("作った PR に、回の持ち主を担当者として足し、結果を残す", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4721);
    const fake = fakeGithub();
    const body = { issue: 4721, run: 1, outcome: "pr-created", pull_request: pull(4721) };
    expect((await done(await appEnv(f), fake, body, token)).status).toBe(200);
    expect(fake.assigned).toEqual([{ pr: 77, body: { assignees: ["someone"] } }]);
    expect(await peopleWrites(4721)).toEqual([
      {
        pr: 77,
        kind: "assignee",
        login: "someone",
        result: "written",
        reason: null,
        http_status: 201,
      },
    ]);
  });

  it("担当者に足せなかった（GitHub が黙って外した）ら gave-up を残すが、PR は作ったとして終わりを受ける", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4722);
    const fake = fakeGithub({ unassignable: true });
    const body = { issue: 4722, run: 1, outcome: "pr-created", pull_request: pull(4722) };
    const response = await done(await appEnv(f), fake, body, token);
    expect(await response.json()).toMatchObject({ done: true, pull_request: 77 });
    expect(await peopleWrites(4722)).toEqual([
      {
        pr: 77,
        kind: "assignee",
        login: "someone",
        result: "gave-up",
        reason: "not-assignable",
        http_status: 201,
      },
    ]);
  });

  it("影では PR を作るが、担当者は足さない", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4723);
    const fake = fakeGithub();
    const shadow = { ...(await appEnv(f)), DIRECTOR_MODE: "shadow" } as Env;
    const body = { issue: 4723, run: 1, outcome: "pr-created", pull_request: pull(4723) };
    expect((await done(shadow, fake, body, token)).status).toBe(200);
    expect(fake.sent).toHaveLength(1);
    expect(fake.assigned).toEqual([]);
    expect(await peopleWrites(4723)).toEqual([]);
  });
});

describe("/done の pull_request の evidence", () => {
  const evidence = "<!doctype html><p>前と後</p>";

  async function doneWith(issue: number, html: string, opts: Parameters<typeof fakeGithub>[0]) {
    const f = await Factory.create("live");
    const token = await claimed(f, issue);
    const fake = fakeGithub(opts);
    const body = {
      issue,
      run: 1,
      outcome: "pr-created",
      pull_request: { ...pull(issue), evidence: html },
    };
    const response = await done(await appEnv(f), fake, body, token);
    expect(response.status).toBe(200);
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "review-wait", turn: "outside" });
    return { fake, answer: await response.json() };
  }

  it("作った PR の Artifacts に置き、PR の本文には混ぜない", async () => {
    const { fake, answer } = await doneWith(4731, evidence, {});
    expect(answer).toMatchObject({ pull_request: 77, evidence: "placed" });
    expect(fake.placed).toEqual([
      {
        path: `/repos/${REPO}/pulls/77/artifacts/evidence`,
        body: { type: "embedded_html", body: evidence },
      },
    ]);
    expect(fake.sent).toEqual([expect.not.objectContaining({ evidence: expect.anything() })]);
  });

  it("もう開いていた PR にも置く（前の呼び出しで作った後に答えが届かなかった）", async () => {
    const { fake, answer } = await doneWith(4732, evidence, { pulls: 422, open: [66] });
    expect(answer).toMatchObject({ pull_request: 66, evidence: "placed" });
    expect(fake.placed).toHaveLength(1);
  });

  it("置けなくても、PR は作ったとして終わりを受け、failed と答える", async () => {
    const { answer } = await doneWith(4733, evidence, { artifact: 403 });
    expect(answer).toMatchObject({ done: true, pull_request: 77, evidence: "failed" });
  });

  it("GitHub が一時的に断ったら置き直す。続けば、PR は作ったとして failed と答える", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const once = await doneWith(4735, evidence, { artifact: [500, 201] });
    expect(once.answer).toMatchObject({ pull_request: 77, evidence: "placed" });
    expect(once.fake.placed).toHaveLength(2);
    const always = await doneWith(4736, evidence, { artifact: 500 });
    expect(always.answer).toMatchObject({ done: true, pull_request: 77, evidence: "failed" });
    expect(always.fake.placed).toHaveLength(3);
    expect(always.fake.sent).toHaveLength(1);
  });

  it("長すぎる証拠は、PR を作る前に断り、縮めて呼び直せる", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4734);
    const fake = fakeGithub();
    const workerEnv = await appEnv(f);
    const send = (html: string) =>
      done(
        workerEnv,
        fake,
        {
          issue: 4734,
          run: 1,
          outcome: "pr-created",
          pull_request: { ...pull(4734), evidence: html },
        },
        token,
      );
    const refused = await send("x".repeat(900_001));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ reason: "evidence-too-long" });
    expect(fake.asked).toEqual([]);
    const again = await send(evidence);
    expect(await again.json()).toMatchObject({ pull_request: 77, evidence: "placed" });
  });
});

describe("/done の pull_request の explainer", () => {
  const evidence = "<p>前と後</p>";
  const explainer = "<p>図解</p>";
  const bothPlaced = { evidence: "placed", explainer: "placed" };
  type Html = { evidence?: string; explainer?: string };

  async function doneWith(issue: number, html: Html, opts: Parameters<typeof fakeGithub>[0] = {}) {
    const f = await Factory.create("live");
    const token = await claimed(f, issue);
    const fake = fakeGithub(opts);
    const workerEnv = await appEnv(f);
    const send = async (given: Html) => {
      const body = {
        issue,
        run: 1,
        outcome: "pr-created",
        pull_request: { ...pull(issue), ...given },
      };
      const response = await done(workerEnv, fake, body, token);
      return { status: response.status, answer: await response.json<Record<string, unknown>>() };
    };
    return { fake, send, ...(await send(html)) };
  }

  const placedAt = (fake: Fake) =>
    fake.placed.map(({ path, body }) => [path.replace(/^.*\/pulls\/77/u, ""), body]);
  const html = (body: string) => ({ type: "embedded_html", body });

  it("渡した分だけを、解説の名前（URL では符号化する）と evidence の名前で置く", async () => {
    const both = await doneWith(4741, { evidence, explainer });
    expect(both.answer).toMatchObject({ pull_request: 77, ...bothPlaced });
    expect(placedAt(both.fake)).toEqual([
      ["/artifacts/evidence", html(evidence)],
      [EXPLAINER_PATH, html(explainer)],
    ]);
    expect(both.fake.sent).toEqual([expect.not.objectContaining({ explainer: expect.anything() })]);

    const only = await doneWith(4742, { explainer });
    expect(only.answer).toMatchObject({ pull_request: 77, explainer: "placed" });
    expect(only.answer).not.toHaveProperty("evidence");
    expect(placedAt(only.fake)).toEqual([[EXPLAINER_PATH, html(explainer)]]);

    const old = await doneWith(4743, { evidence });
    expect(old.answer).not.toHaveProperty("explainer");
    expect(placedAt(old.fake)).toEqual([["/artifacts/evidence", html(evidence)]]);

    const none = await doneWith(4744, {});
    expect(none.answer).toEqual({
      done: true,
      issue: 4744,
      run: 1,
      outcome: "pr-created",
      pull_request: 77,
    });
    expect(none.fake.placed).toEqual([]);
  });

  it("片方を置けなくても、もう片方は置き、どちらを置けなかったかを答える", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const noEvidence = await doneWith(
      4745,
      { evidence, explainer },
      { artifact: 403, explainer: 201 },
    );
    expect(noEvidence).toMatchObject({
      status: 200,
      answer: { done: true, evidence: "failed", explainer: "placed" },
    });
    const noExplainer = await doneWith(4746, { evidence, explainer }, { explainer: 403 });
    expect(noExplainer).toMatchObject({
      status: 200,
      answer: { done: true, evidence: "placed", explainer: "failed" },
    });
  });

  it("長すぎる解説は、PR を作る前に断り、縮めて呼び直せる", async () => {
    const { fake, send, ...refused } = await doneWith(4747, {
      evidence,
      explainer: "x".repeat(900_001),
    });
    expect(refused).toMatchObject({ status: 400, answer: { reason: "explainer-too-long" } });
    expect(fake.asked).toEqual([]);
    expect((await send({ evidence, explainer })).answer).toMatchObject(bothPlaced);
  });

  it("POST /pull では受けない（セッションが自分で置く）", async () => {
    const fake = fakeGithub();
    const answer = await ask(await sessionEnv(), fake, { ...input, explainer }, withKey);
    expect(answer.status).toBe(400);
    expect(fake.asked).toEqual([]);
  });
});

const PULL_KEY = "test-session-pull-key";
const input = { ...pull(1, "someone/feature"), session_id: "session-a" };
const sessionEnv = async (over: Record<string, string> = {}): Promise<Env> =>
  ({ ...(await appEnv(await Factory.create("live"))), SESSION_PULL_KEY: PULL_KEY, ...over }) as Env;
const ask = (workerEnv: Env, fake: Fake, body: unknown, headers: Record<string, string>) =>
  handleSessionPull(
    new Request("https://worker.example/pull", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    workerEnv,
    { fetch: fake.fetcher, now: () => Date.now() },
  );
/** 担当者を足せなかった答え */
const UNASSIGNED = { assignee: null, todo: expect.stringContaining("/issues/") as string };
const withKey = { "x-factory-pull-key": PULL_KEY };

describe("POST /pull（人と進めるセッションの PR）", () => {
  const linked = () =>
    rows<{ session_id: string; pr: number; title: string }>(
      "SELECT session_id, pr, title FROM session_pulls ORDER BY session_id",
    );

  it("App が draft の PR を作り、セッションを PR に結ぶ", async () => {
    const fake = fakeGithub();
    const answer = await ask(await sessionEnv(), fake, input, withKey);
    expect([answer.status, await answer.json()]).toEqual([
      200,
      { pull_request: 77, recorded: true, ...UNASSIGNED },
    ]);
    const { session_id: sessionId, ...given } = input;
    expect(fake.sent).toEqual([{ ...given, base: "main", draft: true }]);
    expect(await linked()).toEqual([{ session_id: sessionId, pr: 77, title: input.title }]);
  });

  it("担当者に、ブランチへ最後に push した人を足す。もう開いた PR を続けたときも足す", async () => {
    const workerEnv = await sessionEnv();
    for (const { open, pr } of [
      { open: [], pr: 77 },
      { open: [66], pr: 66 },
    ]) {
      const fake = fakeGithub({ open, pushers: ["mergify[bot]", "someone", "other"] });
      const answer = await ask(workerEnv, fake, input, withKey);
      expect(await answer.json()).toEqual({
        pull_request: pr,
        recorded: true,
        assignee: "someone",
      });
      expect(fake.asked).toContain(
        `GET /repos/${REPO}/activity?ref=refs%2Fheads%2Fsomeone%2Ffeature&per_page=30`,
      );
      expect(fake.assigned).toEqual([{ pr, body: { assignees: ["someone"] } }]);
    }
  });

  it("push した人が分からなければ、本文が閉じる Issue の担当者にする", async () => {
    const fake = fakeGithub({ pushers: ["mergify[bot]"], holders: { 1: [], 2: ["holder"] } });
    const body = { ...input, body: "Closes #1\nCloses #2" };
    const answer = await ask(await sessionEnv(), fake, body, withKey);
    expect(await answer.json()).toMatchObject({ pull_request: 77, assignee: "holder" });
    expect(fake.assigned).toEqual([{ pr: 77, body: { assignees: ["holder"] } }]);
  });

  it("担当者を決められない・足せないときは、PR を作り、足すコマンドを答える", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const workerEnv = await sessionEnv();
    const noToken = await sessionEnv({ GITHUB_READ_TOKEN: "" });
    const tries: [Env, Parameters<typeof fakeGithub>[0], number][] = [
      [workerEnv, {}, 0],
      [workerEnv, { pushers: [], holders: { 1: [] } }, 0],
      [noToken, { pushers: ["someone"] }, 0],
      [workerEnv, { pushers: ["someone"], unassignable: true }, 1],
    ];
    for (const [given, opts, assigning] of tries) {
      const fake = fakeGithub(opts);
      const answer = await (await ask(given, fake, input, withKey)).json<{ todo: string }>();
      expect(answer).toEqual({ pull_request: 77, recorded: true, ...UNASSIGNED });
      expect(answer.todo).toContain(`gh api -X POST repos/${REPO}/issues/77/assignees`);
      expect(fake.assigned).toHaveLength(assigning);
    }
  });

  it("ブランチの記録が返らなくても、待つのをやめて PR を作る", { timeout: 15_000 }, async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = fakeGithub();
    const hung = ((url: RequestInfo | URL, init?: RequestInit) =>
      String(url).includes("/activity")
        ? new Promise<Response>(() => undefined)
        : fake.fetcher(url, init)) as typeof fetch;
    const answer = await ask(await sessionEnv(), { ...fake, fetcher: hung }, input, withKey);
    expect(await answer.json()).toEqual({ pull_request: 77, recorded: true, ...UNASSIGNED });
    expect(fake.assigned).toEqual([]);
  });

  it("影では PR を作るが、push した人を調べず、担当者も足さない", async () => {
    const fake = fakeGithub({ pushers: ["someone"] });
    await ask(await sessionEnv({ DIRECTOR_MODE: "shadow" }), fake, input, withKey);
    expect(fake.sent).toHaveLength(1);
    expect(fake.asked.filter((a) => a.includes("/activity"))).toEqual([]);
    expect(fake.assigned).toEqual([]);
  });

  it("積む PR は、渡した base に向ける", async () => {
    const fake = fakeGithub();
    await ask(await sessionEnv(), fake, { ...input, base: "someone/lower" }, withKey);
    expect(fake.sent).toMatchObject([{ base: "someone/lower" }]);
  });

  it("もう開いた PR があれば、その番号を返し、続けたセッションも結ぶ（呼び直しても重ねない）", async () => {
    const workerEnv = await sessionEnv();
    await ask(workerEnv, fakeGithub(), input, withKey);
    // 向き先を渡さなければ、積んだ PR（向き先が既定のブランチでない）でも、2 つめを作らない
    const continued = { ...input, session_id: "session-b" };
    for (const body of [continued, { ...continued, base: "someone/lower" }]) {
      const fake = fakeGithub({ pulls: 422, open: [77] });
      const answer = await ask(workerEnv, fake, body, withKey);
      expect(await answer.json()).toEqual({ pull_request: 77, recorded: true, ...UNASSIGNED });
      expect(fake.sent).toHaveLength("base" in body ? 1 : 0);
    }
    expect((await linked()).map((r) => r.session_id)).toEqual(["session-a", "session-b"]);
  });

  it("鍵が無い・違う・Authorization だけ・Worker に鍵が無いなら、GitHub を呼ばずに断る", async () => {
    const fake = fakeGithub();
    const workerEnv = await sessionEnv();
    const tries: [Env, Record<string, string>][] = [
      [workerEnv, {}],
      [workerEnv, { "x-factory-pull-key": "wrong" }],
      [workerEnv, { authorization: `Bearer ${PULL_KEY}` }],
      [await sessionEnv({ SESSION_PULL_KEY: "" }), withKey],
    ];
    for (const [given, headers] of tries) {
      expect((await ask(given, fake, input, headers)).status).toBe(401);
    }
    expect(fake.asked).toEqual([]);
  });

  it("合わない形・止め札・App が無いときは、作らない", async () => {
    const fake = fakeGithub();
    const tries: [Env, unknown, number][] = [
      [await sessionEnv(), { ...input, session_id: "" }, 400],
      [await sessionEnv(), { ...input, evidence: "<p>前と後</p>" }, 400],
      [await sessionEnv(), null, 400],
      [await sessionEnv({ DIRECTOR_MODE: "paused" }), input, 503],
      [await sessionEnv({ GITHUB_PR_APP_ID: "", GITHUB_APP_ID: "" }), input, 503],
    ];
    for (const [given, body, status] of tries) {
      expect((await ask(given, fake, body, withKey)).status).toBe(status);
    }
    expect(fake.asked).toEqual([]);
  });

  it("開いた PR を読めなければ、2 つめを作るおそれがあるので、作らずに 502", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = fakeGithub({ unreadable: true });
    expect((await ask(await sessionEnv(), fake, input, withKey)).status).toBe(502);
    expect(fake.sent).toEqual([]);
  });

  it("結びを D1 に書けなくても、作った PR の番号を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const DB = {
      prepare: () => ({ bind: () => ({ run: () => Promise.reject(new Error("D1")) }) }),
    };
    const workerEnv = { ...(await sessionEnv()), DB } as unknown as Env;
    const answer = await ask(workerEnv, fakeGithub(), input, withKey);
    expect(await answer.json()).toEqual({ pull_request: 77, recorded: false, ...UNASSIGNED });
  });

  it("GitHub が作らなければ 502 で、結びも残さない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = fakeGithub({ pulls: 403, refusal: REFUSAL });
    const answer = await ask(await sessionEnv(), fake, input, withKey);
    expect(answer.status).toBe(502);
    expect(await answer.json()).toMatchObject({
      reason: "pr-create-failed",
      detail: expect.stringContaining("Validation Failed / PullRequest head invalid"),
    });
    expect(await linked()).toEqual([]);
  });
});

describe("POST /pull のレビューの頼み方", () => {
  it("REVIEW_MENTION を入れたリポジトリでは、レビューの頼み方も答える。担当者の todo があっても、どちらも欠けない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const workerEnv = await sessionEnv({ REVIEW_MENTION: "true" });
    const todoOf = async (given: Env, pushers: string[]) =>
      (await (await ask(given, fakeGithub({ pushers }), input, withKey)).json<{ todo?: string }>())
        .todo;
    const review = `gh api -X POST repos/${REPO}/issues/77/comments -f body="@pullfrog review"`;
    const assign = `gh api -X POST repos/${REPO}/issues/77/assignees`;
    const only = await todoOf(workerEnv, ["someone"]);
    expect(only).toContain(review);
    expect(only).not.toContain(assign);
    // もう開いていた PR にも同じ答えを返すので、頼み済みの commit と人の名義の PR を除く
    expect(only).toContain("bot の作った draft");
    expect(only).toContain("まだ頼んでいないときだけ");
    const both = (await todoOf(workerEnv, []))?.split("\n");
    expect(both).toEqual([expect.stringContaining(assign), expect.stringContaining(review)]);
    const other = await sessionEnv({ REVIEW_MENTION: "true", REVIEW_CHECK: "other-app/verdict" });
    expect(await todoOf(other, ["someone"])).toBeUndefined();
  });
});

describe("POST /pull の Issue のブランチ", () => {
  const on = async (f: Factory, head: string) => {
    const fake = fakeGithub();
    const workerEnv = { ...(await appEnv(f)), SESSION_PULL_KEY: PULL_KEY } as Env;
    const answer = await ask(workerEnv, fake, { ...input, head }, withKey);
    return { status: answer.status, body: await answer.json(), asked: fake.asked };
  };

  it("AI が手を付けていない Issue なら作る", async () => {
    const f = await Factory.create("live");
    expect(await on(f, "claude/issue-4741-x")).toMatchObject({ status: 200 });
  });

  it("AI の回が動いている間は、ブランチの書き方によらず断る。ほかの Issue は作る", async () => {
    const f = await Factory.create("live");
    await claimed(f, 4742);
    for (const prefix of ["", "heads/", "refs/heads/"]) {
      expect(await on(f, `${prefix}claude/issue-4742-x`)).toMatchObject({
        status: 409,
        body: { reason: "held-by-ai" },
        asked: [],
      });
    }
    expect(await on(f, "claude/issue-4743-x")).toMatchObject({ status: 200 });
  });

  it("AI が PR を作り終えた後も断り、人が引き取れば作る", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 4744);
    const made = { issue: 4744, run: 1, outcome: "pr-created", pull_request: pull(4744) };
    expect((await done(await appEnv(f), fakeGithub(), made, token)).status).toBe(200);
    await f.settle();
    expect(await on(f, "claude/issue-4744-x")).toMatchObject({ status: 409 });
    await label(f, 4744, ["next:human"]);
    await f.settle();
    expect(await on(f, "claude/issue-4744-x")).toMatchObject({ status: 200 });
  });

  it("オーケストレーターに聞けなければ、作らずに 502", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = fakeGithub();
    const DIRECTOR = {
      getByName: () => ({ heldByAi: () => Promise.reject(new Error("DO")) }),
    };
    const workerEnv = { ...(await sessionEnv()), DIRECTOR } as unknown as Env;
    const body = { ...input, head: "claude/issue-4747-x" };
    const answer = await ask(workerEnv, fake, body, withKey);
    expect([answer.status, await answer.json()]).toMatchObject([
      502,
      { reason: "director-unavailable" },
    ]);
    expect(fake.asked).toEqual([]);
  });

  it("人が作った後は、着手の合図が付いても AI は始めない", async () => {
    const f = await Factory.create("live");
    openPull(f, 4745, SHA(1));
    await label(f, 4745, GO);
    await f.settle();
    expect(await f.planOf(4745)).toMatchObject({ phase: "human-driven", run: null });
    expect(await on(f, "claude/issue-4745")).toMatchObject({ status: 200 });
  });
});
