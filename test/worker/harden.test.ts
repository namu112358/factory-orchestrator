/**
 * 試しの前の手当てを、受け口からオーケストレーター・キュー・受け手まで、端から端まで流す。オーケストレーターは今の姿を読んで決める（plan）ので、
 * 偽の GitHub の今の姿を変えてから、Webhook（見直しの合図）を届ける。
 * B: fork の PR・外の人のレビュー・古い commit へのレビューで、直しを起動しない。
 * D: GitHub への書き込みの結果が D1（github_writes）と `GET /state` に残り、Ready をあきらめたら人待ちになる。
 * H: マージせずに閉じた PR・取り消したチェックで、人待ちになる（閉じた PR にレビューの起こし直しを起動しない）。
 * 外は偽の /fire と偽の GitHub だけ（test/worker/support/factory.ts）。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  OUTSIDE_DEADLINE_MS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  PULLFROG_REVIEWER,
} from "../../src/flow/core/rules.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { fromFork, MIN, pullRepos, pullRequest } from "./support/inputs.ts";
import {
  checks,
  fires,
  GO,
  implemented,
  label,
  poke,
  PR,
  pullOf,
  SHA,
} from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = SHA(1);
const SHA2 = SHA(2);
const FORK_SHA = "f".repeat(40);
const iso = (t: number) => new Date(t).toISOString();

/** 見直しの合図だけ（今の姿は偽の GitHub に置く） */
const checkRun = (
  issue: number,
  name: string,
  conclusion: string,
  at: number,
  o: { slug?: string; sha?: string; fork?: boolean; pr?: number } = {},
) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      name,
      conclusion,
      status: "completed",
      head_sha: o.sha ?? SHA1,
      completed_at: iso(at),
      app: { slug: o.slug ?? "github-actions" },
      pull_requests: [
        {
          number: o.pr ?? PR(issue),
          head: { ref: `claude/issue-${issue}`, sha: o.sha ?? SHA1, repo: { id: o.fork ? 2 : 1 } },
          base: { ref: "main", repo: { id: 1 } },
        },
      ],
    },
    sender: { login: "ci-bot" },
  },
});

/**
 * 偽の GitHub のレビュー（オーケストレーターが読む今の姿）に足し、同じレビューの Webhook を返す。commit はレビューの対象、head はその時の
 * PR の頭
 */
const changesRequested = (
  f: Factory,
  issue: number,
  at: number,
  o: {
    association?: string;
    login?: string;
    commit?: string;
    head?: string;
    fork?: boolean;
    pr?: number;
  } = {},
) => {
  const { headRepo, base } = pullRepos(o.fork);
  const pr = o.pr ?? PR(issue);
  const login = o.login ?? "maintainer";
  const association = o.association ?? "OWNER";
  const commit = o.commit ?? SHA1;
  f.github.reviews.set(pr, [
    ...(f.github.reviews.get(pr) ?? []),
    {
      state: "CHANGES_REQUESTED",
      submitted_at: iso(at),
      commit_id: commit,
      author_association: association,
      user: { login },
    },
  ]);
  return {
    event: "pull_request_review",
    payload: {
      action: "submitted",
      review: {
        state: "changes_requested",
        submitted_at: iso(at),
        commit_id: commit,
        author_association: association,
        user: { login },
      },
      pull_request: {
        number: pr,
        head: { ref: `claude/issue-${issue}`, sha: o.head ?? SHA1, repo: headRepo },
        base,
      },
      sender: { login },
    },
  };
};

function openForkPull(f: Factory, issue: number, pr: number): void {
  f.github.pulls.push({
    number: pr,
    ref: `claude/issue-${issue}`,
    sha: FORK_SHA,
    state: "open",
    draft: false,
    mergedAt: null,
    fork: true,
  });
}

/** 合図から実装の回 1 を取り、draft の PR を作ってレビュー待ちにする（ラベルの写しも書き終える） */
const opened = (f: Factory, issue: number) => implemented(f, issue, SHA1);

/** 合図から実装の回 1 を起動し、取る。取った後の見直し（state:working の写し）を、キューに積むところまで流す */
async function claimed(f: Factory, issue: number): Promise<string> {
  await label(f, issue, GO);
  await f.settle();
  const claim = await f.claim(issue, 1);
  expect(claim).toMatchObject({ claimed: true });
  await f.advance(PLAN_COALESCE_MS);
  expect(f.syncQueue.length, "state:working の写し").toBeGreaterThan(0);
  return claim.token as string;
}

type WriteRow = {
  issue: number;
  kind: string;
  seq: number | null;
  pr: number | null;
  sha: string | null;
  result: string;
  http_status: number | null;
  graphql_error_type: string | null;
  graphql_error_message: string | null;
  attempts: number;
};
const writesOf = (issue: number) =>
  rows<WriteRow>("SELECT * FROM github_writes WHERE issue = ? ORDER BY at, rowid", issue);

async function stateView(f: Factory, issue: number) {
  const response = await handleState(
    new Request("https://worker.example/state", {
      headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
    }),
    f.workerEnv(),
  );
  const body = await response.json<{ plan: Record<string, unknown>[] }>();
  return body.plan.find((s) => s.issue === issue);
}

function ciOnly(f: Factory, sha: string, conclusion: string): void {
  f.github.checks.set(sha, [{ name: "check", status: "completed", conclusion }]);
}

describe("B. 他人が番を動かせない", () => {
  it("fork から出た同じ名前のブランチの PR を開いても、実装の回に任せたまま（レビュー待ちにならない）", async () => {
    const f = await Factory.create("live");
    await label(f, 6201, GO);
    await f.settle();
    expect(await f.claim(6201, 1)).toMatchObject({ claimed: true });
    await f.settle();
    openForkPull(f, 6201, 777);
    await f.webhook(fromFork(pullRequest(6201, 777, f.now + 1000, "opened")));
    await f.settle();
    expect(await f.planOf(6201)).toMatchObject({ phase: "implementing", turn: "ai", run: 1 });
    expect(
      f.received.filter((d) => d.issue === 6201),
      "fork の PR の出来事は、この Issue の出来事にしない",
    ).toHaveLength(1);
  });

  it("レビュー待ちで、fork の PR のチェックの失敗・外の人のレビュー・古い commit へのレビューでは、直す仕事を起動しない", async () => {
    const f = await Factory.create("live");
    await opened(f, 6202);
    // オーケストレーターに渡した、この Issue の出来事（受け口が渡したもの）
    const inbox = () =>
      f.received.filter((d) => d.issue === 6202 && d.deliveryId.startsWith("delivery-")).length;
    const before = inbox();

    await f.advance(MIN);
    // fork の PR（同じ名前のブランチ）のチェックが落ち、fork の PR に変更を求めるレビューが付いた
    openForkPull(f, 6202, 778);
    f.github.checks.set(FORK_SHA, [
      { name: "check", status: "completed", conclusion: "failure" },
      {
        name: PULLFROG_CHECK_NAME,
        status: "completed",
        conclusion: "failure",
        app: { slug: PULLFROG_APP_SLUG },
      },
    ]);
    const forkCheck = { sha: FORK_SHA, fork: true, pr: 778 };
    await f.webhook(checkRun(6202, "check", "failure", f.now, forkCheck));
    await f.webhook(
      checkRun(6202, PULLFROG_CHECK_NAME, "failure", f.now, {
        ...forkCheck,
        slug: PULLFROG_APP_SLUG,
      }),
    );
    await f.webhook(changesRequested(f, 6202, f.now, { fork: true, pr: 778, commit: FORK_SHA }));
    // 外の人の、頭の commit への変更を求めるレビュー
    for (const association of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE"]) {
      await f.webhook(changesRequested(f, 6202, f.now, { association, login: "stranger" }));
    }
    await f.settle();
    expect(await f.planOf(6202)).toMatchObject({ phase: "review-wait", run: null });
    expect(fires(f, 6202)).toHaveLength(1);
    expect(inbox(), "数えない出来事は、この Issue の出来事として渡さない").toBe(before);

    // 書き込みの権限のある人の SHA1 へのレビューの後で、頭が SHA2 に進んだ（古い commit へのレビュー）
    const old = changesRequested(f, 6202, f.now, { commit: SHA1, head: SHA2 });
    const pull = pullOf(f, 6202);
    if (pull) pull.sha = SHA2;
    await f.webhook(old);
    await f.settle();
    expect(await f.planOf(6202)).toMatchObject({ phase: "review-wait", run: null });
    expect(fires(f, 6202)).toHaveLength(1);

    // 書き込みの権限のある人の、頭の commit へのレビューは数える
    await f.webhook(changesRequested(f, 6202, f.now + 1000, { commit: SHA2, head: SHA2 }));
    await f.settle();
    expect(await f.planOf(6202)).toMatchObject({ turn: "ai", run: 2 });
    expect(fires(f, 6202)).toHaveLength(2);
    expect(await f.claim(6202, 2)).toMatchObject({ claimed: true, job: "fix" });
  });

  it("Pullfrog のレビュー（関わりが NONE）は、変更を求めたら直す仕事を起動する", async () => {
    const f = await Factory.create("live");
    await opened(f, 6203);
    await f.advance(MIN);
    await f.webhook(
      changesRequested(f, 6203, f.now, { association: "NONE", login: PULLFROG_REVIEWER }),
    );
    await f.settle();
    expect(await f.planOf(6203)).toMatchObject({ turn: "ai", run: 2 });
    expect(await f.claim(6203, 2)).toMatchObject({ claimed: true, job: "fix" });
  });
});

describe("H. マージせずに閉じた PR・止まったチェック", () => {
  it("レビュー待ちで PR が閉じたら人待ちにして state:needs-help を写し、期限が過ぎてもレビューの起こし直しを起動しない", async () => {
    const f = await Factory.create("live");
    await opened(f, 6204);
    await f.advance(5 * MIN);
    const pull = pullOf(f, 6204);
    if (pull) pull.state = "closed";
    await f.webhook(pullRequest(6204, PR(6204), f.now, "closed"));
    await f.settle();
    expect(await f.planOf(6204)).toMatchObject({
      phase: "human-wait",
      wait: "pr-closed",
      turn: "human",
    });
    expect(f.github.labelsOf(6204)).toEqual(["next:implement", "state:needs-help"]);

    const before = fires(f, 6204).length;
    await f.advance(OUTSIDE_DEADLINE_MS + MIN);
    await f.settle();
    expect(fires(f, 6204), "閉じた PR に、起こし直しも直しも起動しない").toHaveLength(before);
    expect(await f.planOf(6204)).toMatchObject({ phase: "human-wait", wait: "pr-closed" });
  });

  it("fork の PR が閉じても、レビュー待ちのまま", async () => {
    const f = await Factory.create("live");
    await opened(f, 6205);
    f.github.pulls.push({
      number: 779,
      ref: "claude/issue-6205",
      sha: FORK_SHA,
      state: "closed",
      draft: false,
      mergedAt: null,
      fork: true,
    });
    await f.webhook(fromFork(pullRequest(6205, 779, f.now + MIN, "closed")));
    await f.settle();
    expect(await f.planOf(6205)).toMatchObject({ phase: "review-wait", turn: "outside" });
  });

  it("CI が取り消された（cancelled）・承認待ち（action_required）なら、人待ちにする（直す仕事は起動しない）", async () => {
    for (const [issue, conclusion] of [
      [6206, "cancelled"],
      [6207, "action_required"],
    ] as const) {
      const f = await Factory.create("live");
      await opened(f, issue);
      await f.advance(MIN);
      ciOnly(f, SHA1, conclusion);
      await f.webhook(checkRun(issue, "check", conclusion, f.now));
      await f.settle();
      expect(await f.planOf(issue), conclusion).toMatchObject({
        phase: "human-wait",
        wait: "check-halted",
      });
      expect(fires(f, issue)).toHaveLength(1);
      expect(f.github.labelsOf(issue)).toEqual(["next:implement", "state:needs-help"]);
    }
  });

  it("neutral・skipped は番を動かさない（レビュー待ちのまま）", async () => {
    const f = await Factory.create("live");
    await opened(f, 6208);
    await f.advance(MIN);
    ciOnly(f, SHA1, "neutral");
    await f.webhook(checkRun(6208, "check", "neutral", f.now));
    await f.settle();
    expect(await f.planOf(6208)).toMatchObject({ phase: "review-wait", run: null });
    ciOnly(f, SHA1, "skipped");
    await f.webhook(checkRun(6208, "check", "skipped", f.now + 1000));
    await f.settle();
    expect(await f.planOf(6208)).toMatchObject({ phase: "review-wait", run: null });
    expect(fires(f, 6208)).toHaveLength(1);
  });
});

describe("D. 書き込みの結果を残す", () => {
  it("ラベルの写し: 書けたら written と HTTP の状態を残す", async () => {
    const f = await Factory.create("live");
    await opened(f, 6209);
    const writes = await writesOf(6209);
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) {
      expect(w).toMatchObject({ kind: "label", result: "written", http_status: 200, attempts: 1 });
      expect(typeof w.seq).toBe("number");
    }
  });

  it("ラベルの写しをあきらめたら、gave-up を残し、GET /state に出す（後の写しを書けたら消える）", async () => {
    const f = await Factory.create("live");
    const token = await claimed(f, 6210);
    // state:working の写しを、やり直しても無駄な応答で断る
    f.github.failNext = { count: 1, status: 422 };
    await f.pump();
    const [gaveUp] = await writesOf(6210);
    expect(gaveUp).toMatchObject({
      kind: "label",
      result: "gave-up",
      http_status: 422,
      graphql_error_type: null,
    });
    expect(await stateView(f, 6210)).toMatchObject({
      phase: "implementing",
      turn: "ai",
      labelGaveUp: { seq: gaveUp.seq },
    });

    // 次の写し（人待ちの state:needs-help）を書けたら、/state の印は消える
    expect(await f.done(6210, 1, "failed", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(6210)).toMatchObject({ phase: "human-wait", wait: "routine-failed" });
    expect((await writesOf(6210)).at(-1)).toMatchObject({ result: "written" });
    expect(f.github.labelsOf(6210)).toContain("state:needs-help");
    expect(await stateView(f, 6210)).toMatchObject({ turn: "human", labelGaveUp: null });
  });

  it("5xx は retry を残して受け直し、受け直しの上限であきらめたら gave-up を残す", async () => {
    const f = await Factory.create("live");
    await claimed(f, 6211);
    f.github.failNext = { count: 100, status: 503 };
    for (let i = 0; i < 20 && f.syncQueue.length > 0; i++) {
      await f.pump();
      await f.advance(15 * MIN);
      // 待つ間に生存の期限が切れて回が進まないよう、生存を知らせる
      expect(await f.heartbeat(6211, 1, "session-6211")).toBe(200);
    }
    f.github.failNext = { count: 0, status: 503 };
    const writes = await writesOf(6211);
    expect(writes.map((w) => w.result)).toEqual([
      ...Array.from({ length: 9 }, () => "retry"),
      "gave-up",
    ]);
    expect(writes.at(-1)).toMatchObject({ http_status: 503, attempts: 10 });
    expect(f.syncQueue).toHaveLength(0);
  });

  it("Ready にできたら written を残す", async () => {
    const f = await Factory.create("live");
    await opened(f, 6212);
    checks(f, SHA1, "success");
    await f.webhook(checkRun(6212, "check", "success", f.now + MIN));
    await f.webhook(
      checkRun(6212, PULLFROG_CHECK_NAME, "success", f.now + 2 * MIN, { slug: PULLFROG_APP_SLUG }),
    );
    await f.settle();
    expect(await f.planOf(6212)).toMatchObject({ phase: "approve-wait" });
    const ready = (await writesOf(6212)).filter((w) => w.kind === "ready");
    expect(ready).toEqual([
      expect.objectContaining({
        pr: PR(6212),
        sha: SHA1,
        result: "written",
        http_status: 200,
        graphql_error_type: null,
      }),
    ]);
  });

  it("Ready を GraphQL の誤りであきらめたら、誤りの種類と文の先頭を残し、人待ちにして state:needs-help を写す", async () => {
    const f = await Factory.create("live");
    await opened(f, 6213);
    f.github.graphqlErrors = [
      { type: "FORBIDDEN", message: `Resource not accessible by integration ${"x".repeat(300)}` },
    ];
    checks(f, SHA1, "success");
    await f.webhook(checkRun(6213, "check", "success", f.now + MIN));
    await f.webhook(
      checkRun(6213, PULLFROG_CHECK_NAME, "success", f.now + 2 * MIN, { slug: PULLFROG_APP_SLUG }),
    );
    await f.settle();
    const ready = (await writesOf(6213)).find((w) => w.kind === "ready");
    expect(ready).toMatchObject({
      result: "gave-up",
      http_status: 200,
      graphql_error_type: "FORBIDDEN",
    });
    expect(ready?.graphql_error_message).toHaveLength(200);
    expect(ready?.graphql_error_message?.startsWith("Resource not accessible")).toBe(true);
    expect(await f.planOf(6213)).toMatchObject({
      phase: "human-wait",
      wait: "ready-failed",
      turn: "human",
    });
    expect(pullOf(f, 6213)?.draft, "Ready にはなっていない").toBe(true);
    expect(f.github.labelsOf(6213)).toContain("state:needs-help");
    expect(
      (
        await rows<{ from_turn: string; to_turn: string }>(
          "SELECT from_turn, to_turn FROM turn_transitions WHERE issue = 6213 ORDER BY rowid",
        )
      ).at(-1),
    ).toEqual({ from_turn: "outside", to_turn: "human" });
  });

  it("古い頼み（PR の頭が進んだ）は stale を残し、新しい頭で決め直す", async () => {
    const f = await Factory.create("live");
    await opened(f, 6214);
    checks(f, SHA1, "success");
    await poke(f, 6214);
    // 見直しで Ready を頼んだ後、受け手が書く前に頭が進んだ
    await f.advance(PLAN_COALESCE_MS);
    expect(f.readyQueue).toHaveLength(1);
    const pull = pullOf(f, 6214);
    if (pull) pull.sha = SHA2;
    await f.pump();
    const ready = (await writesOf(6214)).find((w) => w.kind === "ready");
    expect(ready).toMatchObject({ result: "stale", http_status: 200 });
    expect(pull?.draft, "Ready にしない").toBe(true);
    await poke(f, 6214);
    await f.settle();
    expect(await f.planOf(6214)).toMatchObject({ phase: "review-wait", turn: "outside" });
  });
});

describe("Ready にするトークンの権限", () => {
  /** check と Pullfrog が通り、オーケストレーターが App のトークンで Ready にするところまで */
  async function readyByApp(issue: number, prepare: (f: Factory) => void) {
    forgetReadTokens();
    const f = await Factory.create("live");
    f.extraVars = { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    prepare(f);
    await opened(f, issue);
    checks(f, SHA1, "success");
    await f.webhook(checkRun(issue, "check", "success", f.now + MIN));
    await f.webhook(
      checkRun(issue, PULLFROG_CHECK_NAME, "success", f.now + 2 * MIN, { slug: PULLFROG_APP_SLUG }),
    );
    await f.settle();
    return f;
  }

  const readyResult = async (f: Factory, issue: number) => ({
    writes: (await writesOf(issue)).filter((w) => w.kind === "ready").map((w) => w.result),
    draft: pullOf(f, issue)?.draft,
    by: f.github.authorizations
      .filter((a) => a.path === "/graphql" && a.method === "POST")
      .map((a) => a.authorization),
  });

  it("非公開のリポジトリの PR は、Contents を書けるトークンで Ready にする", async () => {
    const f = await readyByApp(6215, (at) => {
      at.github.readyNeedsContents = true;
    });
    expect(await readyResult(f, 6215)).toEqual({
      writes: ["written"],
      draft: false,
      by: [expect.stringMatching(/\+pull_requests\+contents$/u)],
    });
  });

  it("App に Contents の書き込みが無ければ、個人のトークンでなく pull のトークンで Ready にする", async () => {
    const f = await readyByApp(6216, (at) => {
      at.github.missingWrites.add("contents");
    });
    expect(await readyResult(f, 6216)).toEqual({
      writes: ["written"],
      draft: false,
      by: [expect.stringMatching(/fake-installation-token\+pull_requests$/u)],
    });
  });

  it("トークンを一時的に作れないだけなら、pull に倒さず、受け直して Ready にする", async () => {
    const f = await readyByApp(6217, (at) => {
      at.github.readyNeedsContents = true;
      at.github.failContentsToken = 1;
      at.extraVars = { ...at.extraVars, GITHUB_WRITE_TOKEN: "" };
    });
    expect(await readyResult(f, 6217)).toEqual({ writes: ["retry"], draft: true, by: [] });
    await f.advance(2 * MIN);
    await f.settle();
    expect(await readyResult(f, 6217)).toEqual({
      writes: ["retry", "written"],
      draft: false,
      by: [expect.stringMatching(/\+pull_requests\+contents$/u)],
    });
  });
});
