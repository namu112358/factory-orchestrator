/**
 * 枝の形に合わない人の PR が、本文の閉じる言葉で Issue を指すときは、その Issue の実装の回を起動しない（Issue #868）。
 * PR は引き取らず（Ready・ラベルの書き換えはしない）、止めた PR の番号を /state（planSnapshot）の linkedHold に出す
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { byCodeUnit } from "../../src/flow/core/order.ts";
import { ASSESSED, Factory } from "./support/factory.ts";
import { HOUR, MIN, pullRequest } from "./support/inputs.ts";
import { fires, GO, label, poke } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const ISSUE = 8681;

const humanPull = (
  o: { number?: number; body?: string; fork?: boolean; state?: "open" | "closed" } = {},
) => ({
  number: o.number ?? 900,
  ref: "someone/own-branch",
  sha: "h900",
  state: o.state ?? "open",
  draft: false,
  mergedAt: null,
  author: "someone",
  body: o.body ?? `作りました。\n\nCloses #${ISSUE}`,
  ...(o.fork === undefined ? {} : { fork: o.fork }),
});

const view = async (f: Factory, issue: number) =>
  (await f.stub.planSnapshot()).find((v) => v.issue === issue);

/** 開いた PR の一覧（head で絞らない）を読んだ回数 */
const listed = (f: Factory) =>
  f.github.queries.filter((c) => c.path.endsWith("/pulls") && c.query.includes("state=open"))
    .length;

describe("閉じる言葉で Issue を指す人の PR（Issue #868）", () => {
  it("同じリポジトリの枝の PR が指していれば、実装の回を起動せず、PR の番号を /state に出す", async () => {
    const f = await Factory.create("live");
    f.github.pulls.push(humanPull());
    await label(f, ISSUE, GO);
    await f.settle();
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "implement-wait", job: null });
    expect(f.fire.fired).toBe(0);
    expect((await view(f, ISSUE))?.linkedHold).toBe(900);
  });

  it("fork から出た PR が指していても、今までどおり起動する", async () => {
    const f = await Factory.create("live");
    f.github.pulls.push(humanPull({ fork: true }));
    await label(f, ISSUE, GO);
    await f.settle();
    expect(await f.planOf(ISSUE)).toMatchObject({ job: "implement" });
    expect(f.fire.fired).toBe(1);
    expect((await view(f, ISSUE))?.linkedHold).toBeNull();
  });

  it("閉じる言葉の無い参照だけなら、今までどおり起動する", async () => {
    const f = await Factory.create("live");
    f.github.pulls.push(humanPull({ body: `Refs #${ISSUE}` }));
    await label(f, ISSUE, GO);
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("人の PR が閉じたら、次の見直しで起動する", async () => {
    const f = await Factory.create("live");
    const pull = humanPull();
    f.github.pulls.push(pull);
    await label(f, ISSUE, GO);
    await f.settle();
    expect(f.fire.fired).toBe(0);
    pull.state = "closed";
    await label(f, ISSUE, GO);
    await f.settle();
    expect(f.fire.fired).toBe(1);
    expect((await view(f, ISSUE))?.linkedHold).toBeNull();
  });

  it.each(["closed", "merged", "edited"] as const)(
    "人の PR を待つ調査は、その PR の出来事（%s）で見直す",
    async (kind) => {
      const f = await Factory.create("live");
      const pull = humanPull();
      f.github.pulls.push(pull);
      await label(f, ISSUE, ["next:research"]);
      await f.settle();
      expect((await view(f, ISSUE))?.linkedHold).toBe(900);
      if (kind === "edited") pull.body = "作りました";
      else pull.state = "closed";
      const { event, payload } = pullRequest(
        ISSUE,
        900,
        f.now,
        kind === "merged" ? kind : "closed",
      );
      const head = { ...payload.pull_request.head, ref: pull.ref };
      const pull_request = { ...payload.pull_request, state: pull.state, head };
      const action = kind === "edited" ? kind : "closed";
      await f.webhook({ event, payload: { ...payload, action, pull_request } });
      // マージの直後は、GitHub がまだ Issue を閉じていないことがある
      await f.settle(2);
      expect(fires(f, ISSUE)).toHaveLength(kind === "merged" ? 0 : 1);
      if (kind === "merged") f.github.close(ISSUE);
      await f.advance(MIN);
      await f.settle();
      expect(fires(f, ISSUE)).toHaveLength(kind === "merged" ? 0 : 1);
    },
  );

  it("合図のある Issue だけ、開いた PR の一覧を読む", async () => {
    const f = await Factory.create("live");
    f.github.pulls.push(humanPull());
    await label(f, ISSUE, ["priority:p2"]);
    await f.settle();
    expect(listed(f)).toBe(0);
    await label(f, ISSUE, GO);
    await f.settle();
    expect(listed(f)).toBeGreaterThan(0);
  });

  it("整えの回が refined で終わった直後の実装も、合図のラベルが GitHub に無いまま止める", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, ["next:refine"]);
    await f.settle();
    const claim = await f.claim(ISSUE, 1, "session-refine");
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    f.github.pulls.push(humanPull());
    expect(await f.done(ISSUE, 1, "refined", claim.token as string)).toBe(200);
    await f.settle();
    expect(f.fire.fired, "実装の回を起動しない").toBe(1);
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "implement-wait", job: null });
    expect((await view(f, ISSUE))?.linkedHold).toBe(900);
    expect(
      f.github.labelsOf(ISSUE).toSorted(byCodeUnit),
      "整えが決めた進め方と見立ては書き、自動で付けたラベルは外す",
    ).toEqual(["next:implement", ...Object.values(ASSESSED)].toSorted(byCodeUnit));
  });

  it("答えの後の整えの出し直しも止める", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, ["next:refine"]);
    await f.settle();
    const claim = await f.claim(ISSUE, 1, "session-refine");
    await f.settle();
    expect(await f.done(ISSUE, 1, "blocked", claim.token as string)).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(ISSUE)).toContain("state:needs-answer");
    f.github.pulls.push(humanPull());
    f.github.removeLabel(ISSUE, "state:needs-answer");
    await poke(f, ISSUE);
    await f.settle();
    expect(f.fire.fired, "整えを出し直さない").toBe(1);
    expect((await view(f, ISSUE))?.linkedHold).toBe(900);
  });

  it("答えのコメントで人待ちが解けた見直しでも止め、止めている間はラベルを書かず、人の PR が閉じたら毎時の突き合わせで起動する", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, ["next:refine"]);
    await f.settle();
    const claim = await f.claim(ISSUE, 1, "session-refine");
    await f.settle();
    const done = { comment_id: 500 };
    expect(await f.done(ISSUE, 1, "blocked", claim.token as string, done)).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(ISSUE)).toContain("state:needs-answer");
    const pull = humanPull();
    f.github.pulls.push(pull);
    await answer(f, ISSUE, 510);
    await f.settle();
    expect(f.fire.fired, "整えを出し直さない").toBe(1);
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "refine-wait", job: null });
    expect((await view(f, ISSUE))?.linkedHold).toBe(900);
    // 止めている間は human-driven と同じくラベルを書かない（自動で付けたラベルは、起動し直すときに外す）
    expect(f.github.labelsOf(ISSUE)).toContain("state:needs-answer");
    // 人の PR がマージされずに閉じた: 合図のラベルが無くても、毎時の突き合わせが見直して起動する
    pull.state = "closed";
    await f.advance(HOUR);
    await f.cron();
    await f.settle();
    expect(f.fire.fired).toBe(2);
    expect((await view(f, ISSUE))?.linkedHold).toBeNull();
    expect(f.github.labelsOf(ISSUE)).not.toContain("state:needs-answer");
  });
});

/** Issue への人の答えのコメント（test/worker/answer.test.ts の comment と同じ形。作成者 someone の答え） */
async function answer(f: Factory, issue: number, id: number): Promise<void> {
  const at = new Date(f.now).toISOString();
  const r = await f.webhook({
    event: "issue_comment",
    payload: {
      action: "created",
      issue: {
        number: issue,
        updated_at: at,
        user: { login: "someone" },
        assignees: [],
        labels: f.github.labelsOf(issue).map((name) => ({ name })),
      },
      comment: {
        id,
        created_at: at,
        user: { login: "someone", type: "User" },
        author_association: "NONE",
        body: "答えです",
      },
      sender: { login: "someone" },
    },
  });
  expect(r.status).toBe(200);
}
