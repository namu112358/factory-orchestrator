/** 人の名義の PR の作り直しに関わる PR に、承認の要否のチェックが success を書かないこと（行を書く受け手はまだ無いので、行はオーケストレーターの口で書く） */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { runReconcile } from "../../src/reconcile/reconcile.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory } from "./support/factory.ts";
import { pullRepos } from "./support/inputs.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SOURCE = 900;
const PR = 901;
const LATER = 902;
const HEAD = "a1".repeat(20);
const OLD = "b2".repeat(20);
const LIGHT = "区分: 小さい — 文言だけ";
const RETRY_MS = 15 * 60_000;

type Check = { conclusion: string; output: { summary: string } };

/** 判定する PR（number）と、同じ頭の commit を持つほかの PR（sharing）を答え、書かれたチェックを貯める */
async function setUp() {
  const f = await Factory.create("live");
  f.extraVars = {
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    MERGE_MODE: "hotl",
  };
  const checks: Check[] = [];
  const github = { number: PR, body: LIGHT, sharing: [] as number[], onWrite: async () => {} };
  const pullOf = (number: number) => ({
    number,
    headRefOid: HEAD,
    headRefName: "someone/work",
    baseRefName: "main",
    body: github.body,
    userContentEdits: { totalCount: 0, nodes: [] },
  });
  const answer = () => {
    const nodes = [github.number, ...github.sharing].map(pullOf);
    const commit = { oid: HEAD, associatedPullRequests: { totalCount: nodes.length, nodes } };
    const pullRequest = {
      ...pullOf(github.number),
      state: "OPEN",
      isCrossRepository: false,
      closingIssuesReferences: { totalCount: 0, nodes: [] },
      commits: { nodes: [{ commit }] },
    };
    return { data: { repository: { pullRequest } } };
  };
  const rest = f.github.fetch;
  f.github.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === "/graphql") return Response.json(answer());
    if (pathname.includes("/compare/"))
      return Response.json({ merge_base_commit: { sha: OLD }, files: [] });
    if (pathname.endsWith("/pulls"))
      return Response.json([{ number: github.number, head: { sha: HEAD } }]);
    if (pathname.endsWith(`/commits/${HEAD}/check-runs`)) {
      const last = checks.slice(-1);
      const app = { id: 12_345 };
      return Response.json({
        check_runs: last.map((check) => ({ ...check, name: "merge-approval", app })),
      });
    }
    if (!pathname.endsWith("/check-runs")) return rest(request);
    const check = await request.json<Check & { name: string }>();
    if (check.name === "merge-approval") {
      checks.push(check);
      await github.onWrite();
    }
    return Response.json({}, { status: 201 });
  };
  return { f, github, conclusions: () => checks.map((c) => c.conclusion), checks };
}

/** 判定を起こす出来事。台帳が閉じた・開いたを覚えるように、時刻を進めて送る */
async function turn(f: Factory, action: string, { number = PR, state = "open" } = {}) {
  await f.advance(60_000);
  const { headRepo: repo, base } = pullRepos();
  await f.webhook({
    event: "pull_request",
    payload: {
      action,
      pull_request: {
        number,
        state,
        updated_at: new Date(f.now).toISOString(),
        head: { ref: "someone/work", sha: HEAD, repo },
        base,
      },
      sender: { login: "someone" },
    },
  });
  await f.pump();
}

/** 初めの行は、判定する PR と、ブランチだけが同じ */
const begin = (f: Factory, given: object = {}) =>
  runInDurableObject(f.stub, (d: Director) =>
    d.beginRemake({
      pr: SOURCE,
      branch: "someone/work",
      base: "main",
      sha: OLD,
      issues: [7],
      ...given,
    }),
  );
const finish = (f: Factory) =>
  runInDurableObject(f.stub, async (d: Director) => {
    await d.moveRemake(SOURCE, { stage: "copying", newPr: PR });
    await d.moveRemake(SOURCE, { stage: "made" });
  });
const rename = (f: Factory, from: string, to: string) =>
  runInDurableObject(f.stub, (_d: Director, { storage }) => {
    storage.sql.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
  });
const breakRows = (f: Factory) => rename(f, "remakes", "remakes_away");

describe("人の名義の PR の作り直しに関わる PR", () => {
  const elsewhere = { branch: "other" };

  it("元の PR・同じブランチ・同じ頭の commit・同じ頭の別の PR のどれに行があっても、軽い区分のまま待たせる", async () => {
    const cases: [object, number[]][] = [
      [{ ...elsewhere, pr: PR }, []],
      [{}, []],
      [{ ...elsewhere, sha: HEAD }, []],
      [elsewhere, [SOURCE]],
    ];
    for (const [row, sharing] of cases) {
      const { f, github, conclusions, checks } = await setUp();
      github.sharing = sharing;
      await begin(f, row);
      await turn(f, "opened");
      expect(conclusions(), JSON.stringify(row)).toEqual(["neutral"]);
      expect(checks[0]?.output.summary).toMatch(/#90\d の作り直し/u);
    }
  });

  it("関わらない行だけなら待たせない", async () => {
    const { f, conclusions } = await setUp();
    await begin(f, elsewhere);
    await turn(f, "opened");
    expect(conclusions()).toEqual(["success"]);
  });

  it("有効な方針の範囲内でも待たせる", async () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const judge = async (act: (f: Factory) => Promise<unknown>) => {
      const { f, github, conclusions } = await setUp();
      github.body = `区分: 守りを弱める — a\n方針: ${id} の範囲内 — a\n\nCloses #7`;
      await act(f);
      await turn(f, "opened");
      return conclusions();
    };
    await env.DB.prepare(
      `INSERT INTO policy_approvals (id, repository, issue, text, approved_by, approved_at, expires_at)
       VALUES (?, 'owner/repo', 7, 'a', 'dev-a', 0, ?)`,
    )
      .bind(id, Number.MAX_SAFE_INTEGER)
      .run();
    expect(await judge(() => Promise.resolve())).toEqual(["success"]);
    expect(await judge(begin)).toEqual(["neutral"]);
  });

  it("同じ commit に付いていた success を替え、毎時の判定し直しでも戻さない", async () => {
    const { f, conclusions } = await setUp();
    await turn(f, "opened", { number: SOURCE });
    await begin(f);
    await finish(f);
    await turn(f, "opened");
    await runReconcile(f.workerEnv(), f.github.fetch);
    await f.pump();
    expect(conclusions()).toEqual(["success", "neutral"]);
  });

  it("読んでから書くまでに行ができたら、書いた success を替える", async () => {
    const { f, github, conclusions } = await setUp();
    github.onWrite = async () => {
      await begin(f);
    };
    await turn(f, "opened");
    expect(conclusions()).toEqual(["success", "neutral"]);
  });

  it("新しい PR を閉じて開き直しても待たせ、閉じた後に同じブランチから作った別の PR は待たせない", async () => {
    const { f, github, conclusions } = await setUp();
    await begin(f);
    await finish(f);
    await turn(f, "opened");
    await turn(f, "closed", { state: "closed" });
    await turn(f, "reopened");
    expect(conclusions()).toEqual(["neutral", "neutral"]);

    await turn(f, "closed", { state: "closed" });
    Object.assign(github, { number: LATER, sharing: [PR] });
    await turn(f, "opened", { number: LATER });
    expect(conclusions().at(-1)).toBe("success");
  });
});

describe("作り直しの行か Merge Mode を読めないとき", () => {
  it("行を読めなければ待たせ、読めるようになったら受け直して通す", async () => {
    const { f, conclusions } = await setUp();
    await turn(f, "opened");
    await breakRows(f);
    await turn(f, "edited");
    expect(conclusions()).toEqual(["success", "neutral"]);
    await rename(f, "remakes_away", "remakes");
    await f.advance(RETRY_MS);
    await f.pump();
    expect(conclusions()).toEqual(["success", "neutral", "success"]);
  });

  it("Merge Mode を読めない間も、行があるか読めなければ前の success を残さず、行が無ければ何も書かない", async () => {
    const cases: [(f: Factory) => Promise<unknown>, string[]][] = [
      [begin, ["success", "neutral"]],
      [breakRows, ["success", "neutral"]],
      [() => Promise.resolve(), ["success"]],
    ];
    for (const [act, expected] of cases) {
      const { f, conclusions } = await setUp();
      await turn(f, "opened");
      f.extraVars = { ...f.extraVars, MERGE_MODE: "", unreadSettings: "malformed" };
      await act(f);
      await turn(f, "edited");
      expect(conclusions()).toEqual(expected);
    }
  });
});
