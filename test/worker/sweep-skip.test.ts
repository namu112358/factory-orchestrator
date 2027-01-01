/** 毎時の突き合わせで、変わっていない Issue を読み飛ばす（src/director/plan-sweep.ts）。判定の場合分けは test/core/sweep-skip.test.ts */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runReconcile } from "../../src/reconcile/reconcile.ts";
import { Factory } from "./support/factory.ts";
import { HOUR, pullRequest } from "./support/inputs.ts";
import { listPage } from "./support/issue-pages.ts";
import { GO, implemented, openPull, PR, pullOf, SHA, start } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});
afterEach(() => {
  vi.useRealTimers();
});

/** 一覧と 1 件の答えに、比べる材料（更新の時刻と前提の数）が入る Issue を置く。Webhook は送らない */
function put(f: Factory, issue: number, labels: string[], blockedBy = 0): void {
  f.github.labels.set(issue, new Set(labels));
  f.github.updatedAt.set(issue, f.now);
  f.github.blockedBy.set(issue, blockedBy);
}

/** 毎時の突き合わせを 1 回流し、見直しまで終える。答えは、結果と、Issue ごとに GitHub を読んだか */
async function hourly(f: Factory) {
  await f.advance(HOUR);
  const from = f.github.calls.length;
  const result = await runReconcile(f.workerEnv(), f.github.fetch);
  await f.settle();
  const paths = f.github.calls.slice(from).map((c) => c.path);
  const issues = paths.flatMap((p) => /\/issues\/(\d+)$/u.exec(p)?.[1] ?? []).map(Number);
  return { result, paths, issues: [...new Set(issues)].toSorted((a, b) => a - b) };
}

/** 止めた待ち・人の番・人が進めている Issue を 1 件ずつ置き、印を控えるまで流す */
async function quiet(): Promise<Factory> {
  const f = await Factory.create("live");
  f.github.listsPulls = true;
  put(f, 6001, GO, 1);
  put(f, 6002, ["state:needs-answer"]);
  put(f, 6003, ["state:working"]);
  await hourly(f);
  await hourly(f);
  expect((await hourly(f)).issues, "変わらなければ読まない").toEqual([]);
  return f;
}

describe("変わっていない Issue を、毎時の突き合わせで読まない", () => {
  it("PR の無い Issue が 50 件で何も変わっていなければ、読むのは一覧だけ", async () => {
    const f = await Factory.create("live");
    const kinds = [GO, ["state:needs-answer"]];
    for (let i = 0; i < 50; i++) put(f, 6100 + i, kinds[i % 2] ?? GO, i % 2 === 0 ? 1 : 0);
    const first = await hourly(f);
    expect(first.issues, "初めは全部読む").toHaveLength(50);
    await hourly(f);
    const { result, paths } = await hourly(f);
    expect(result).toMatchObject({ status: "ok", issues: 50, swept: 0 });
    expect(result.detail).toContain("50 件は読み飛ばしました");
    // 前提の番号は、見直しとは別に、管理画面の控えのために毎回読む（src/reconcile/blockers.ts）
    const snapshot = (p: string) => p.endsWith("/dependencies/blocked_by");
    expect(paths.filter(snapshot), "前提のある Issue ごとに 1 回").toHaveLength(25);
    expect(
      paths.filter((p) => !p.endsWith("/check-runs") && !snapshot(p)),
      "土台の CI と控えのほかは、Issue と PR の一覧だけ",
    ).toEqual(["/repos/owner/repo/issues", "/repos/owner/repo/pulls"]);
  });

  it("ラベル・更新の時刻・前提の数だけが替わった Issue を、Webhook が無くても見直す", async () => {
    const f = await quiet();
    f.github.labels.set(6002, new Set(["next:human", "state:needs-answer"]));
    expect((await hourly(f)).issues, "ラベル").toEqual([6002]);
    f.github.updatedAt.set(6003, f.now);
    expect((await hourly(f)).issues, "本文・コメント").toEqual([6003]);
    f.github.blockedBy.set(6001, 0);
    expect((await hourly(f)).issues, "前提").toContain(6001);
    expect(await f.planOf(6001), "前提が閉じたので始める").toMatchObject({ run: 1 });
  });

  it("閉じた Webhook が届かなかった Issue も、終わりになる", async () => {
    const f = await quiet();
    for (const [issue, kind] of [
      [6001, "待ち"],
      [6002, "人の番"],
      [6003, "人が進めている"],
    ] as const) {
      f.github.close(issue);
      expect((await hourly(f)).issues, kind).toEqual([issue]);
      expect(await f.planOf(issue), kind).toMatchObject({ phase: "done" });
    }
    expect((await hourly(f)).issues, "終わった後は読まない").toEqual([]);
  });

  it("開いた PR のある Issue と、回が動いている Issue は、変わっていなくても読む", async () => {
    const f = await Factory.create("live");
    put(f, 6201, GO);
    put(f, 6202, GO);
    await implemented(f, 6201);
    await start(f, 6202);
    for (const issue of [6201, 6202]) f.github.updatedAt.set(issue, f.now);
    for (let i = 0; i < 2; i++) {
      await f.heartbeat(6202, 1, "session-6202-1");
      expect((await hourly(f)).issues, `${i + 1} 回め`).toEqual(
        expect.arrayContaining([6201, 6202]),
      );
    }
  });

  it("開いた Webhook の届かなかった PR が一覧に現れた回は、全部見直す。次の回は比べる", async () => {
    const f = await quiet();
    openPull(f, 6003, SHA(6003));
    expect((await hourly(f)).issues).toEqual([6001, 6002, 6003]);
    expect((await hourly(f)).issues, "PR のある Issue だけ").toEqual([6003]);
  });

  it("閉じた・開き直したの Webhook が両方届かなかった PR の Issue も、見直す", async () => {
    const f = await Factory.create("live");
    f.github.listsPulls = true;
    put(f, 6401, GO);
    await implemented(f, 6401);
    await f.webhook(pullRequest(6401, PR(6401), f.now, "opened"));
    await f.settle();
    const pull = pullOf(f, 6401);
    if (pull) pull.state = "closed";
    for (let i = 0; i < 3; i++) await hourly(f);
    expect(await f.planOf(6401)).toMatchObject({ phase: "human-wait", wait: "pr-closed" });
    expect((await hourly(f)).issues, "閉じた PR だけなら読まない").toEqual([]);
    if (pull) pull.state = "open";
    expect((await hourly(f)).issues, "開き直した").toEqual([6401]);
    expect(await f.planOf(6401)).not.toMatchObject({ wait: "pr-closed" });
  });

  it("設定が替わった回は、全部見直す", async () => {
    const f = await quiet();
    f.extraVars = { PLAN_OVERLAP_GATE: "false" };
    expect((await hourly(f)).issues).toEqual([6001, 6002, 6003]);
    expect((await hourly(f)).issues).toEqual([]);
  });

  it("書いた人に権限が無い・聞けないので拾わない Issue は、変わっていなくても聞き直し、権限が付いたら始める", async () => {
    const f = await Factory.create("live");
    f.extraVars = { PLAN_AUTO_REFINE: "true" };
    const outsider = (issue: number, login: string) => {
      put(f, issue, []);
      f.github.authors.set(issue, { login, association: "NONE" });
    };
    outsider(6301, "outside-a");
    outsider(6302, "outside-b");
    f.github.permissionFailures.set("outside-b", 502);
    for (let i = 0; i < 3; i++) expect((await hourly(f)).issues).toEqual([6301, 6302]);
    f.github.permissions.set("outside-a", "write");
    f.github.permissions.set("outside-b", "write");
    f.github.permissionFailures.clear();
    await hourly(f);
    expect(await f.planOf(6301)).toMatchObject({ run: 1, autoSkip: null });
    expect(await f.planOf(6302), "枠の空きを待つ").toMatchObject({
      turn: "waiting",
      autoSkip: null,
    });
  });

  it("一覧を読めなかった回は、台帳の Issue を今までどおり全部積む", async () => {
    const f = await quiet();
    await f.advance(HOUR);
    const broken = (() => Promise.resolve(new Response("x", { status: 502 }))) as typeof fetch;
    expect(await runReconcile(f.workerEnv(), broken)).toMatchObject({ status: "failed", swept: 2 });
  });

  it("網の Issue は、変わっていなくても見直す。網を読めない回は、比べずに全部積む", async () => {
    const f = await quiet();
    await f.advance(HOUR);
    await env.DB.prepare(
      `INSERT INTO github_events (delivery_id, event, action, issue, received_at, repository)
       VALUES ('sweep-net', 'issues', 'edited', 6002, ?, 'owner/repo')`,
    )
      .bind(f.now - 1)
      .run();
    expect(await runReconcile(f.workerEnv(), f.github.fetch)).toMatchObject({ swept: 1 });
    const workerEnv = f.workerEnv();
    const DB = {
      prepare: () => ({ bind: () => ({ all: () => Promise.reject(new Error("D1")) }) }),
    };
    const blind = { ...workerEnv, DB: DB as unknown as D1Database };
    expect(await runReconcile(blind, f.github.fetch)).toMatchObject({ swept: 3 });
  });

  it("読めなかった見直しの Issue は、変わっていなくても、次の回に見直す", async () => {
    const f = await quiet();
    f.github.unreadable.set(6002, { status: 502 });
    f.github.updatedAt.set(6002, f.now);
    expect((await hourly(f)).issues).toEqual([6002]);
    // 読み直しも使い切ってから、読めるようになる
    await f.advance(HOUR);
    f.github.unreadable.clear();
    expect((await hourly(f)).issues).toEqual([6002]);
    expect((await hourly(f)).issues).toEqual([]);
  });

  it("書けない状態から戻ったときの追いつきは、変わっていない Issue も積む", async () => {
    const f = await quiet();
    const swept = await runInDurableObject(f.stub, (director) =>
      director.planSweep([6001, 6002, 6003]),
    );
    expect(swept).toEqual({ swept: 3, skipped: 0 });
  });
});

describe("変わっていなくても読み直す回", () => {
  it("最後に全部を見直してから 1 日ごとに 1 回だけ、変わっていない Issue も全部読み直す", async () => {
    const f = await quiet();
    // 全部を見直した初めの回から 3 時間めが quiet の終わり
    const read: number[] = [];
    for (let hour = 3; hour <= 50; hour++) {
      const { issues, result } = await hourly(f);
      if (issues.length === 0) {
        expect(result.detail, `${hour} 時間め`).toContain("3 件は読み飛ばしました");
        continue;
      }
      expect(issues, `${hour} 時間め`).toEqual([6001, 6002, 6003]);
      read.push(hour);
    }
    expect(read).toEqual([24, 48]);
  });

  it("一覧が 500 件を超えても、最後まで読んで比べる。501 件め以降の変わっていない Issue も読まない", async () => {
    const f = await quiet();
    const pulls = Array.from({ length: 600 }, (_, i) => ({ number: 7000 + i, pull_request: {} }));
    const long: typeof fetch = (input, init) => {
      const url = new URL(new Request(input, init).url);
      if (!url.pathname.endsWith("/issues")) return f.github.fetch(input, init);
      const page = Number(url.searchParams.get("page"));
      if (page > 6) {
        url.searchParams.set("page", "1");
        return f.github.fetch(url, init);
      }
      const rows = pulls.slice((page - 1) * 100, page * 100);
      return Promise.resolve(listPage({ rows, next: page + 1 }));
    };
    await f.advance(HOUR);
    const first = await runReconcile(f.workerEnv(), long);
    expect(first, "知らない PR が現れた回は全部").toMatchObject({ status: "ok", swept: 3 });
    await f.settle();
    await f.advance(HOUR);
    const next = await runReconcile(f.workerEnv(), long);
    expect(next).toMatchObject({ status: "ok", swept: 0 });
    expect(next.detail).toContain("3 件は読み飛ばしました");
  });

  it("替わった直後に見直した Issue は、同じ秒のうちに本文がまた替わっていても、次の回に見直す", async () => {
    const f = await quiet();
    f.github.updatedAt.set(6002, f.now + HOUR);
    expect((await hourly(f)).issues, "替わったその時に読む").toEqual([6002]);
    expect((await hourly(f)).issues, "更新の時刻が同じでも読み直す").toEqual([6002]);
    expect((await hourly(f)).issues).toEqual([]);
  });
});
