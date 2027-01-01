/** 毎時の突き合わせが、管理画面の控えに渡す親子と前提（src/reconcile/blockers.ts）。偽の GitHub で、読む回数と止まる所を確かめる */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { promiseOf } from "../../src/flow/core/promise.ts";
import { MAX_BLOCKER_READS } from "../../src/reconcile/blockers.ts";
import { runReconcile } from "../../src/reconcile/reconcile.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { listPage } from "./support/issue-pages.ts";
import { clearRecords } from "./support/records.ts";

const API = `https://api.github.com/repos/${FAKE_REPOSITORY}`;
const OPEN_7 = { number: 7, state: "open", repository_url: API };

/** blocked_by は、開いている前提の数 */
type Waiting = { number: number; blocked_by: number };
const waitingRow = ({ number, blocked_by }: Waiting) => ({
  number,
  labels: [],
  title: `題 ${number}`,
  issue_dependencies_summary: { blocked_by },
});
const waitingRows = (range: { length: number }) =>
  Array.from(range, (_, i) => waitingRow({ number: i + 1, blocked_by: 1 }));

type Github = { listed: object[]; answer: (asked: Pick<Waiting, "number">) => Response };

/** 突き合わせを 1 回流し、前提を読んだ Issue の番号（読んだ順）と、Issue ごとの前提の番号を返す */
async function reconcileWith({ listed, answer }: Github) {
  const asked: number[] = [];
  const fetcher = ((input: RequestInfo | URL) =>
    promiseOf(() => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.pathname.endsWith("/check-runs")) return Response.json({ check_runs: [] });
      const found = /\/issues\/(\d+)\/dependencies\/blocked_by$/u.exec(url.pathname);
      if (found === null) {
        const page = Number(url.searchParams.get("page"));
        const next = listed.length > page * 100 ? page + 1 : null;
        return listPage({ rows: listed.slice((page - 1) * 100, page * 100), next });
      }
      const number = Number(found[1]);
      asked.push(number);
      return answer({ number });
    })) as typeof fetch;
  const f = await Factory.create("live");
  const result = await runReconcile(f.workerEnv(), fetcher);
  const blockers = new Map(result.issueLinks?.map((l) => [l.issue, l.blockers?.issues]));
  return { asked, result, blockers };
}

beforeEach(async () => {
  await clearRecords();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("管理画面の控えに渡す、親子と前提", () => {
  it("前提のある Issue だけを 1 回ずつ読み、同じリポジトリの開いている前提だけを入れる。親子のためには読まない", async () => {
    const family = {
      number: 1,
      parent_issue_url: `${API}/issues/9`,
      sub_issues_summary: { total: 2, completed: 1 },
    };
    const { asked, result } = await reconcileWith({
      listed: [
        family,
        waitingRow({ number: 2, blocked_by: 2 }),
        waitingRow({ number: 3, blocked_by: 0 }),
      ],
      answer: () =>
        Response.json([
          OPEN_7,
          { ...OPEN_7, number: 8, state: "closed" },
          { ...OPEN_7, number: 6, repository_url: "https://api.github.com/repos/owner/other" },
        ]),
    });
    expect(asked).toEqual([2]);
    expect(result).toMatchObject({ status: "ok", apiCalls: 3 });
    expect(result.issueLinks).toEqual([
      { issue: 1, parent: 9, children: { total: 2, completed: 1 }, blockers: null },
      { issue: 2, parent: null, children: null, blockers: { count: 2, issues: [7] } },
      { issue: 3, parent: null, children: null, blockers: { count: 0, issues: [] } },
    ]);
  });

  it("読む数は上限までで、番号の新しい順に読み、超えた分は分からないままにする", async () => {
    const listed = waitingRows({ length: MAX_BLOCKER_READS + 2 });
    const { asked, blockers } = await reconcileWith({
      listed,
      answer: () => Response.json([OPEN_7]),
    });
    const newest = listed.map((r) => r.number).toReversed();
    expect(asked).toEqual(newest.slice(0, MAX_BLOCKER_READS));
    expect([blockers.get(3), blockers.get(2), blockers.get(1)]).toEqual([[7], null, null]);
  });

  it("読めない Issue があっても残りを読み、突き合わせは続ける", async () => {
    const { result, blockers } = await reconcileWith({
      listed: waitingRows({ length: 3 }),
      answer: ({ number }) => {
        if (number === 3) return new Response("x", { status: 502 });
        return Response.json(number === 2 ? { message: "一覧でない" } : [OPEN_7]);
      },
    });
    expect(result.status).toBe("ok");
    expect(Object.fromEntries(blockers)).toEqual({ 1: [7], 2: null, 3: null });
  });

  it.each([
    ["読みの残りが尽きた", () => new Response("x", { status: 429 })],
    [
      "外への呼び出しを使い切った",
      () => {
        throw new Error("Too many subrequests by single Worker invocation.");
      },
    ],
  ])("%sら、残りは読まない", async (_, refuse) => {
    const { asked, result, blockers } = await reconcileWith({
      listed: waitingRows({ length: 3 }),
      answer: ({ number }) => (number === 3 ? Response.json([OPEN_7]) : refuse()),
    });
    expect(asked).toEqual([3, 2]);
    expect(result.status).toBe("ok");
    expect(Object.fromEntries(blockers)).toEqual({ 1: null, 2: null, 3: [7] });
  });
});
