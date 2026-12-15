/**
 * 試しの前の手当て（Issue #62）を、受け口から指揮・キュー・受け手まで、端から端まで流す。
 * B: fork の PR・外の人のレビュー・古い commit へのレビューで、番が動かない。
 * D: GitHub への書き込みの結果が D1（github_writes）と `GET /state` に残り、Ready をあきらめたら人の番になる。
 * H: マージせずに閉じた PR・取り消したチェックで、人の番になる（閉じた PR にレビューの起こし直しを起動しない）。
 * 外は偽の /fire と偽の GitHub だけ（test/worker/support/factory.ts）。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME, PULLFROG_REVIEWER } from "../../src/core/rules.ts";
import { handleState } from "../../src/state.ts";
import {
  clearRecords,
  Factory,
  issueLabel,
  MIN,
  pullRepos,
  pullRequest,
  rows,
} from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const prOf = (issue: number) => 700 + (issue % 100);
const iso = (t: number) => new Date(t).toISOString();

/** チェックが終わった Webhook。fork: fork から出た PR に付いたチェック */
const checkRun = (
  issue: number,
  name: string,
  conclusion: string,
  at: number,
  o: { slug?: string; sha?: string; fork?: boolean } = {},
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
          number: prOf(issue),
          head: { ref: `claude/issue-${issue}`, sha: o.sha ?? SHA1, repo: { id: o.fork ? 2 : 1 } },
          base: { ref: "probe/setup", repo: { id: 1 } },
        },
      ],
    },
    sender: { login: "ci-bot" },
  },
});

/** 変更を求めるレビューの Webhook。commit はレビューの対象、head はその時の PR の頭 */
const changesRequested = (
  issue: number,
  at: number,
  o: { association?: string; login?: string; commit?: string; head?: string; fork?: boolean } = {},
) => {
  const { headRepo, base } = pullRepos(o.fork);
  return {
    event: "pull_request_review",
    payload: {
      action: "submitted",
      review: {
        state: "changes_requested",
        submitted_at: iso(at),
        commit_id: o.commit ?? SHA1,
        author_association: o.association ?? "OWNER",
        user: { login: o.login ?? "maintainer" },
      },
      pull_request: {
        number: prOf(issue),
        head: { ref: `claude/issue-${issue}`, sha: o.head ?? SHA1, repo: headRepo },
        base,
      },
      sender: { login: o.login ?? "maintainer" },
    },
  };
};

/** status:ready から実装の回 1 を取り、draft の PR を作って外の番にする（ラベルの写しも書き終える） */
async function opened(f: Factory, issue: number): Promise<void> {
  f.github.pulls.push({
    number: prOf(issue),
    ref: `claude/issue-${issue}`,
    sha: SHA1,
    state: "open",
    draft: true,
    mergedAt: null,
  });
  f.github.addLabel(issue, "status:ready");
  f.github.addLabel(issue, "implement:auto");
  await f.webhook(issueLabel(issue, "status:ready", f.now));
  await f.pump();
  const implement = await f.claim(issue, 1);
  expect(implement).toMatchObject({ claimed: true, job: "implement" });
  await f.webhook(pullRequest(issue, prOf(issue), f.now + 1000, "opened"));
  expect(await f.done(issue, 1, "pr-created", implement.token as string)).toBe(200);
  await f.pump();
  expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });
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
  const body = await response.json<{ issues: Record<string, unknown>[] }>();
  return body.issues.find((s) => s.issue === issue);
}

describe("B. 他人が番を動かせない", () => {
  it("fork から出た同じ名前のブランチの PR を開いても、実装の AI の番から外の番に移らない", async () => {
    const f = await Factory.create("live");
    f.github.addLabel(6201, "status:ready");
    f.github.addLabel(6201, "implement:auto");
    await f.webhook(issueLabel(6201, "status:ready", f.now));
    await f.pump();
    expect(await f.claim(6201, 1)).toMatchObject({ claimed: true });
    await f.webhook(pullRequest(6201, 777, f.now + 1000, "opened", true));
    expect(await f.stateOf(6201)).toMatchObject({ turn: "ai", run: 1, claimed: true });
    expect(await rows("SELECT 1 FROM director_inbox WHERE issue = 6201")).toHaveLength(1);
  });

  it("外の番で、fork の PR のチェックの失敗・外の人のレビュー・古い commit へのレビューでは、直す仕事を起動しない", async () => {
    const f = await Factory.create("live");
    await opened(f, 6202);
    const fires = f.fire.calls.length;

    await f.advance(MIN);
    await f.webhook(checkRun(6202, "check", "failure", f.now, { fork: true }));
    await f.webhook(
      checkRun(6202, PULLFROG_CHECK_NAME, "failure", f.now, {
        slug: PULLFROG_APP_SLUG,
        fork: true,
      }),
    );
    await f.webhook(changesRequested(6202, f.now, { fork: true }));
    for (const association of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE"]) {
      await f.webhook(changesRequested(6202, f.now, { association, login: "stranger" }));
    }
    // 頭が SHA2 に進んだ後に届いた、SHA1 へのレビュー
    await f.webhook(changesRequested(6202, f.now, { commit: SHA1, head: SHA2 }));
    expect(await f.stateOf(6202)).toMatchObject({ turn: "outside", run: 1, fixes: 0 });
    expect(f.fireQueue).toHaveLength(0);
    await f.pump();
    expect(f.fire.calls).toHaveLength(fires);
    expect(
      await rows(
        "SELECT 1 FROM director_inbox WHERE issue = 6202 AND delivery_id LIKE 'delivery-%'",
      ),
      "数えない出来事は受け箱に入れない（PR を開いた・ラベルの 2 つだけ）",
    ).toHaveLength(2);

    // 書き込みの権限のある人の、頭の commit へのレビューは数える
    await f.webhook(changesRequested(6202, f.now + 1000));
    expect(await f.stateOf(6202)).toMatchObject({ turn: "ai", run: 2, work: "fix", fixes: 1 });
  });

  it("Pullfrog のレビュー（関わりが NONE）は、変更を求めたら直す仕事を起動する", async () => {
    const f = await Factory.create("live");
    await opened(f, 6203);
    await f.advance(MIN);
    await f.webhook(
      changesRequested(6203, f.now, { association: "NONE", login: PULLFROG_REVIEWER }),
    );
    expect(await f.stateOf(6203)).toMatchObject({ turn: "ai", run: 2, work: "fix" });
  });
});

describe("H. マージせずに閉じた PR・止まったチェック", () => {
  it("外の番で PR が閉じたら人の番にして status:needs-human を写し、期限が過ぎてもレビューの起こし直しを起動しない", async () => {
    const f = await Factory.create("live");
    await opened(f, 6204);
    await f.advance(5 * MIN);
    await f.webhook(pullRequest(6204, prOf(6204), f.now, "closed"));
    expect(await f.stateOf(6204)).toMatchObject({ turn: "human", deadline: null });
    await f.pump();
    expect(f.github.labelsOf(6204)).toEqual(["implement:auto", "needs:help"]);

    const fires = f.fire.calls.length;
    await f.advance(3 * 60 * MIN);
    await f.pump();
    expect(f.fire.calls, "閉じた PR に、起こし直しも直しも起動しない").toHaveLength(fires);
    expect(await f.stateOf(6204)).toMatchObject({ turn: "human" });
  });

  it("fork の PR が閉じても、番は動かない", async () => {
    const f = await Factory.create("live");
    await opened(f, 6205);
    await f.webhook(pullRequest(6205, 778, f.now + MIN, "closed", true));
    expect(await f.stateOf(6205)).toMatchObject({ turn: "outside" });
  });

  it("CI が取り消された（cancelled）・承認待ち（action_required）なら、人の番にする（直す仕事は起動しない）", async () => {
    for (const [issue, conclusion] of [
      [6206, "cancelled"],
      [6207, "action_required"],
    ] as const) {
      const f = await Factory.create("live");
      await opened(f, issue);
      await f.advance(MIN);
      await f.webhook(checkRun(issue, "check", conclusion, f.now));
      expect(await f.stateOf(issue), conclusion).toMatchObject({ turn: "human", run: 1 });
      expect(f.fireQueue).toHaveLength(0);
      await f.pump();
      expect(f.github.labelsOf(issue)).toEqual(["implement:auto", "needs:help"]);
    }
  });

  it("neutral・skipped は番を動かさない（外の番のまま）", async () => {
    const f = await Factory.create("live");
    await opened(f, 6208);
    await f.advance(MIN);
    await f.webhook(checkRun(6208, "check", "neutral", f.now));
    await f.webhook(checkRun(6208, "check", "skipped", f.now + 1000));
    expect(await f.stateOf(6208)).toMatchObject({ turn: "outside", run: 1 });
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
    f.github.addLabel(6210, "status:ready");
    f.github.addLabel(6210, "implement:auto");
    await f.webhook(issueLabel(6210, "status:ready", f.now));
    await f.pump();
    expect(await f.claim(6210, 1)).toMatchObject({ claimed: true });
    // status:in-progress の写しを、やり直しても無駄な応答で断る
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
      turn: "ai",
      labelGaveUp: { seq: gaveUp.seq },
    });

    // 次の写し（人の番）を書けたら、/state の印は消える
    await f.webhook({
      event: "issues",
      payload: {
        action: "labeled",
        issue: { number: 6210, updated_at: iso(f.now + 1000), labels: [] },
        label: { name: "needs:answer" },
        sender: { login: "someone" },
      },
    });
    await f.pump();
    expect((await writesOf(6210)).at(-1)).toMatchObject({ result: "written" });
    expect(await stateView(f, 6210)).toMatchObject({ turn: "human", labelGaveUp: null });
  });

  it("5xx は retry を残して受け直し、受け直しの上限であきらめたら gave-up を残す", async () => {
    const f = await Factory.create("live");
    f.github.addLabel(6211, "status:ready");
    f.github.addLabel(6211, "implement:auto");
    await f.webhook(issueLabel(6211, "status:ready", f.now));
    await f.pump();
    expect(await f.claim(6211, 1)).toMatchObject({ claimed: true });
    f.github.failNext = { count: 100, status: 503 };
    for (let i = 0; i < 20 && f.syncQueue.length > 0; i++) {
      await f.pump();
      await f.advance(15 * MIN);
      // 待つ間に AI の番の期限（生存で延びる）が切れて回が進まないよう、生存を知らせる
      expect(await f.heartbeat(6211, 1, "session-6211")).toBe(200);
    }
    f.github.failNext = { count: 0, status: 503 };
    const writes = await writesOf(6211);
    expect(writes.map((w) => w.result)).toEqual([...Array(9).fill("retry"), "gave-up"]);
    expect(writes.at(-1)).toMatchObject({ http_status: 503, attempts: 10 });
    expect(f.syncQueue).toHaveLength(0);
  });

  it("Ready にできたら written を残す", async () => {
    const f = await Factory.create("live");
    await opened(f, 6212);
    await f.webhook(checkRun(6212, "check", "success", f.now + MIN));
    await f.webhook(
      checkRun(6212, PULLFROG_CHECK_NAME, "success", f.now + 2 * MIN, { slug: PULLFROG_APP_SLUG }),
    );
    await f.pump();
    const ready = (await writesOf(6212)).filter((w) => w.kind === "ready");
    expect(ready).toEqual([
      expect.objectContaining({
        pr: prOf(6212),
        sha: SHA1,
        result: "written",
        http_status: 200,
        graphql_error_type: null,
      }),
    ]);
  });

  it("Ready を GraphQL の誤りであきらめたら、誤りの種類と文の先頭を残し、人の番にして status:needs-human を写す", async () => {
    const f = await Factory.create("live");
    await opened(f, 6213);
    f.github.graphqlErrors = [
      { type: "FORBIDDEN", message: `Resource not accessible by integration ${"x".repeat(300)}` },
    ];
    await f.webhook(checkRun(6213, "check", "success", f.now + MIN));
    await f.webhook(
      checkRun(6213, PULLFROG_CHECK_NAME, "success", f.now + 2 * MIN, { slug: PULLFROG_APP_SLUG }),
    );
    expect(await f.stateOf(6213)).toMatchObject({ turn: "outside", passed: true });
    await f.pump();
    const [ready] = (await writesOf(6213)).filter((w) => w.kind === "ready");
    expect(ready).toMatchObject({
      result: "gave-up",
      http_status: 200,
      graphql_error_type: "FORBIDDEN",
    });
    expect(ready.graphql_error_message).toHaveLength(200);
    expect(ready.graphql_error_message?.startsWith("Resource not accessible")).toBe(true);
    expect(await f.stateOf(6213)).toMatchObject({ turn: "human", passed: false, deadline: null });
    expect(f.github.labelsOf(6213)).toEqual(["implement:auto", "needs:help"]);
    expect(
      await rows(
        "SELECT from_turn, to_turn FROM turn_transitions WHERE issue = 6213 AND reason = 'ready-failed'",
      ),
    ).toEqual([{ from_turn: "outside", to_turn: "human" }]);
  });

  it("古い頼み（PR の頭が進んだ）は stale を残し、番は動かさない", async () => {
    const f = await Factory.create("live");
    await opened(f, 6214);
    await f.webhook(checkRun(6214, "check", "success", f.now + MIN));
    await f.webhook(
      checkRun(6214, PULLFROG_CHECK_NAME, "success", f.now + 2 * MIN, { slug: PULLFROG_APP_SLUG }),
    );
    const pull = f.github.pulls.find((p) => p.number === prOf(6214));
    if (pull) pull.sha = SHA2;
    await f.pump();
    const [ready] = (await writesOf(6214)).filter((w) => w.kind === "ready");
    expect(ready).toMatchObject({ result: "stale", http_status: 200 });
    expect(await f.stateOf(6214)).toMatchObject({ turn: "outside", passed: true });
  });
});
