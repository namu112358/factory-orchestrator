/** 開いている PR で、設定に無いチェックが終わったら、まとめて見直す（受け口からオーケストレーターまで）。値はすべて作り物 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { MIN, pullRequest } from "./support/inputs.ts";
import { approvable, implemented, PR, SHA } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

const SECOND = 1000;
const OWN_APP = ROUTINE_PR_AUTHOR.replace("[bot]", "");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

let ids = 50_000;

/** チェックが 1 つ終わった */
function completed(f: Factory, pr: number, o: { name?: string; slug?: string; failed?: boolean }) {
  const side = { repo: { id: 1, full_name: FAKE_REPOSITORY } };
  const at = new Date(f.now).toISOString();
  return f.webhook({
    event: "check_run",
    payload: {
      action: "completed",
      check_run: {
        id: ++ids,
        name: o.name ?? "extra-scan",
        status: "completed",
        conclusion: o.failed === true ? "failure" : "success",
        head_sha: SHA(pr),
        started_at: at,
        completed_at: at,
        app: { slug: o.slug ?? "extra-app" },
        pull_requests: [{ number: pr, head: side, base: side }],
      },
    },
  });
}

/** PR の姿を Webhook で届け、その見直しも済ませる */
async function delivered(f: Factory, pr: number, draft: boolean, ref: string) {
  const w = pullRequest(1, pr, f.now, "opened");
  const pull = w.payload.pull_request;
  const head = { ...pull.head, sha: SHA(pr), ref };
  const user = { login: ROUTINE_PR_AUTHOR };
  const pull_request = { ...pull, state: "open", draft, user, head };
  await f.webhook({ ...w, payload: { ...w.payload, pull_request } });
  await f.advance(2 * MIN);
  await f.settle();
}

const draftIssue = async (f: Factory, issue: number): Promise<number> => {
  await implemented(f, issue);
  await delivered(f, PR(issue), true, `claude/issue-${issue}`);
  return PR(issue);
};

const reviews = async (issue: number) =>
  (await rows("SELECT id FROM plan_shadow WHERE issue = ?", issue)).length;

const inDirector = <T extends Record<string, SqlStorageValue>>(f: Factory, sql: string) =>
  runInDurableObject(f.stub, (_i, state) => state.storage.sql.exec<T>(sql).toArray());

const queued = async (f: Factory) =>
  (
    await inDirector<{ n: number }>(
      f,
      "SELECT (SELECT COUNT(*) FROM deliveries) + (SELECT COUNT(*) FROM outbox) AS n",
    )
  )[0]?.n;

describe("開いている PR で、設定に無いチェックが終わった", () => {
  it("20 件続けて終わっても、成功も失敗も 1 分後の 1 回にまとめ、配送の表と送り待ちに書かない", async () => {
    const f = await Factory.create("live");
    const issue = 8101;
    const pr = await draftIssue(f, issue);
    const before = await reviews(issue);
    const rowsBefore = await queued(f);

    for (let i = 0; i < 20; i++) {
      await completed(f, pr, { name: `scan-${i}`, failed: i % 2 === 1 });
      await f.advance(2 * SECOND);
    }
    expect(await queued(f)).toBe(rowsBefore);
    expect(await reviews(issue), "まだ見直さない").toBe(before);
    expect(await rows("SELECT id FROM check_results WHERE pr = ?", pr)).toHaveLength(20);

    await f.advance(20 * SECOND);
    expect(await reviews(issue), "最初の完了から 1 分").toBe(before + 1);
    await f.advance(5 * MIN);
    expect(await reviews(issue)).toBe(before + 1);

    await completed(f, pr, {});
    await f.advance(MIN);
    expect(await reviews(issue), "後の完了は、次の 1 回").toBe(before + 2);
  });

  it("会話で進めた PR も、draft でも Ready でも見直す", async () => {
    const f = await Factory.create("live");
    for (const [pr, draft] of [
      [8111, true],
      [8112, false],
    ] as const) {
      const ref = `someone/thread-${pr}`;
      const pull = { number: pr, ref, sha: SHA(pr), state: "open", draft, mergedAt: null } as const;
      f.github.pulls.push({ ...pull });
      await delivered(f, pr, draft, ref);
      const before = await reviews(pr);
      await completed(f, pr, { failed: true });
      await f.advance(2 * MIN);
      expect((await reviews(pr)) - before, String(pr)).toBe(1);
    }
  });

  it("Ready の PR でも見直す", async () => {
    const f = await Factory.create("live");
    const issue = 8102;
    await approvable(f, issue);
    await delivered(f, PR(issue), false, `claude/issue-${issue}`);
    const before = await reviews(issue);
    await completed(f, PR(issue), {});
    await f.advance(5 * MIN);
    expect(await reviews(issue)).toBe(before + 1);
  });

  it("Mergify と、オーケストレーターの App が書くチェックでは見直さない", async () => {
    const f = await Factory.create("live");
    const issue = 8103;
    const pr = await draftIssue(f, issue);
    const before = await reviews(issue);
    await completed(f, pr, { name: "Mergify Merge Protections", slug: "mergify", failed: true });
    await completed(f, pr, { name: "merge-approval", slug: OWN_APP });
    await completed(f, pr, { name: "Trunk Merge Protection", slug: OWN_APP, failed: true });
    await f.advance(5 * MIN);
    expect(await reviews(issue)).toBe(before);

    await completed(f, pr, { name: "merge-approval", slug: "extra-app" });
    await f.advance(MIN);
    expect(await reviews(issue), "ほかの App の同じ名前").toBe(before + 1);
  });

  it("先に待つのが期限の目覚ましなら、生存の知らせで延びない合図に替え、期限が遠いときだけ急がない扱いにする", async () => {
    const f = await Factory.create("live");
    const issue = 8104;
    const pr = await draftIssue(f, issue);
    for (const { deadlineIn, dueIn, urgent } of [
      { deadlineIn: 30 * SECOND, dueIn: 30 * SECOND, urgent: 1 },
      { deadlineIn: 61 * MIN - 1, dueIn: MIN, urgent: 1 },
      { deadlineIn: 61 * MIN, dueIn: MIN, urgent: 0 },
    ]) {
      await inDirector(
        f,
        `INSERT OR REPLACE INTO plan_pending (issue, due_at, urgent, attempts, cause, taken)
         VALUES (${issue}, ${f.now + deadlineIn}, 1, 0, 'deadline', 0)`,
      );
      await completed(f, pr, {});
      const pending = await inDirector<{ cause: string; due_at: number; urgent: number }>(
        f,
        `SELECT cause, due_at, urgent FROM plan_pending WHERE issue = ${issue}`,
      );
      expect(pending, String(deadlineIn)).toEqual([
        { cause: "draft-check", due_at: f.now + dueIn, urgent },
      ]);
    }
  });

  it("人や PR の出来事の急ぐ見直しが待っていれば、急ぐまま残す", async () => {
    const f = await Factory.create("live");
    const issue = 8107;
    const pr = await draftIssue(f, issue);
    await inDirector(
      f,
      `INSERT OR REPLACE INTO plan_pending (issue, due_at, urgent, attempts, cause, taken)
       VALUES (${issue}, ${f.now + 2 * 60 * MIN}, 1, 0, 'pull', 0)`,
    );
    await completed(f, pr, {});
    expect(
      await inDirector(f, `SELECT cause, urgent FROM plan_pending WHERE issue = ${issue}`),
    ).toEqual([{ cause: "pull", urgent: 1 }]);
  });

  it("台帳の知らない PR と閉じた PR では、見直しに積まない", async () => {
    const f = await Factory.create("live");
    const issue = 8106;
    const pr = await draftIssue(f, issue);
    const closed = pullRequest(issue, pr, f.now, "closed");
    await f.webhook(closed);
    await f.advance(MIN);
    await f.settle();
    const pending = () => inDirector(f, "SELECT issue, due_at, cause FROM plan_pending");
    const before = await pending();
    for (const number of [pr, 8199]) {
      await runInDurableObject(f.stub, (d: Director) => d.draftCheck(number));
    }
    expect(await pending()).toEqual(before);
  });

  it("合図を渡せなくても、受け口は 200 を返し、記録を残す", async () => {
    const f = await Factory.create("live");
    const issue = 8105;
    const pr = await draftIssue(f, issue);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    f.directorDown = true;
    const answer = await completed(f, pr, {});
    expect(answer).toMatchObject({ status: 200, body: { stored: true } });
    expect(error).toHaveBeenCalledOnce();
    expect(await rows("SELECT id FROM check_results WHERE pr = ?", pr)).toHaveLength(1);
    expect(await rows("SELECT delivery_id FROM director_inbox")).toEqual([]);
  });
});

it("この App の merge-approval が通ったら、衝突を置いた PR と、見直しの途中の PR だけを見直しに積む", async () => {
  const f = await Factory.create("live");
  const pr = await draftIssue(f, 8108);
  const pending = async (o: { failed?: boolean } = {}) => {
    await completed(f, pr, { name: "merge-approval", slug: OWN_APP, ...o });
    return inDirector(f, "SELECT taken FROM plan_pending WHERE issue = 8108");
  };
  await inDirector(f, "DELETE FROM plan_pending");
  expect(await pending(), "置いていない").toEqual([]);
  await inDirector(f, "UPDATE plan_issues SET phase = 'approve-wait', conflict_sha = 'a1'");
  expect(await pending({ failed: true })).toEqual([]);
  expect(await pending()).toEqual([{ taken: 0 }]);
  await inDirector(f, "UPDATE plan_issues SET conflict_sha = NULL");
  await inDirector(f, "UPDATE plan_pending SET taken = 1");
  expect(await pending(), "見直しの途中").toEqual([{ taken: 0 }]);
});
