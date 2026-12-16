/**
 * Approve 待ちの番と、期限切れの人の番からの戻り（Issue #122）を、受け口から指揮・キュー・偽の GitHub まで端から端まで流す。
 * Approve 待ちの DM と毎時のまとめは、指揮の送る口を差し替えて確かめる。値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import approvalWaits from "../../queries/approval-waits.sql?raw";
import {
  APPROVAL_REMIND_MS,
  OUTSIDE_DEADLINE_MS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
} from "../../src/core/rules.ts";
import type { DmNotice } from "../../src/core/slack.ts";
import type { Action } from "../../src/core/types.ts";
import type { Director } from "../../src/director.ts";
import { runDigest } from "../../src/slack.ts";
import {
  clearRecords,
  Factory,
  HOUR,
  issueLabel,
  MIN,
  pullRequest,
  rows,
  T0,
} from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
  await env.DB.prepare("DELETE FROM approval_waits").run();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = "1".repeat(40);
const prOf = (issue: number) => 900 + (issue % 100);

const checkRun = (issue: number, name: string, at: number, slug: string, sha = SHA1) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      name,
      conclusion: "success",
      status: "completed",
      head_sha: sha,
      completed_at: new Date(at).toISOString(),
      app: { slug },
      pull_requests: [
        {
          number: prOf(issue),
          head: { ref: `claude/issue-${issue}`, sha, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    },
    sender: { login: `${slug}[bot]` },
  },
});
const ciPassed = (issue: number, at: number) => checkRun(issue, "check", at, "github-actions");
const pullfrogPassed = (issue: number, at: number) =>
  checkRun(issue, PULLFROG_CHECK_NAME, at, PULLFROG_APP_SLUG);

/** status:ready から実装の回 1 を取り、draft の PR を作って外の番にする */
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
  expect(await f.stateOf(issue)).toMatchObject({ turn: "outside", run: 1 });
}

/** 外の番の期限を 2 回切らして、係が人の番にする（needs:help を写す） */
async function expiredToHuman(f: Factory, issue: number): Promise<void> {
  await f.advance(OUTSIDE_DEADLINE_MS + MIN);
  await f.advance(OUTSIDE_DEADLINE_MS + MIN);
  expect(await f.stateOf(issue)).toMatchObject({ turn: "human", expiredHuman: true });
  await f.pump();
  expect(f.github.labelsOf(issue)).toContain("needs:help");
}

const pullOf = (f: Factory, issue: number) => f.github.pulls.find((p) => p.number === prOf(issue));

type Wait = {
  issue: number;
  pr: number | null;
  from_turn: string;
  left_reason: string | null;
  wait_minutes: number | null;
};

describe("Approve 待ち", () => {
  it("Ready の後、Approve まで 11 時間かかっても needs:help を付けず、マージで終わる。待ち時間が D1 に残る", async () => {
    const f = await Factory.create("live");
    await opened(f, 7201);
    await f.advance(5 * MIN);
    await f.webhook(ciPassed(7201, f.now));
    const readyAt = f.now + 1000;
    await f.webhook(pullfrogPassed(7201, readyAt));
    expect(await f.stateOf(7201)).toMatchObject({ turn: "outside", passed: true, deadline: null });
    await f.pump();
    expect(pullOf(f, 7201)?.draft).toBe(false);

    await f.advance(11 * HOUR);
    expect(await f.stateOf(7201)).toMatchObject({ turn: "outside", passed: true });
    await f.pump();
    expect(f.github.labelsOf(7201)).not.toContain("needs:help");
    expect(f.fire.calls, "実装の 1 回だけ（レビューの起こし直しも直しも起動しない）").toHaveLength(
      1,
    );

    const mergedAt = f.now;
    await f.webhook(pullRequest(7201, prOf(7201), mergedAt, "merged"));
    expect(await f.stateOf(7201)).toMatchObject({ turn: "done" });

    expect(
      await rows(
        "SELECT issue, pr, sha, from_turn, entered_reason, entered_at, left_at, left_reason, left_turn FROM approval_waits",
      ),
    ).toEqual([
      {
        issue: 7201,
        pr: prOf(7201),
        sha: SHA1,
        from_turn: "outside",
        entered_reason: "review-passed",
        entered_at: readyAt,
        left_at: mergedAt,
        left_reason: "merged",
        left_turn: "done",
      },
    ]);
    const waits = (await env.DB.prepare(approvalWaits).all<Wait>()).results;
    expect(waits).toEqual([
      expect.objectContaining({
        issue: 7201,
        left_reason: "merged",
        wait_minutes: Math.round((mergedAt - readyAt) / 6000) / 10,
      }),
    ]);
  });

  it("Approve 待ちでチェックが落ちたら、直しに戻す（D1 の行は直しで出たと残る）", async () => {
    const f = await Factory.create("live");
    await opened(f, 7202);
    await f.webhook(ciPassed(7202, f.now + 1000));
    await f.webhook(pullfrogPassed(7202, f.now + 2000));
    await f.advance(3 * HOUR);
    await f.webhook({
      ...ciPassed(7202, f.now),
      payload: {
        ...ciPassed(7202, f.now).payload,
        check_run: { ...ciPassed(7202, f.now).payload.check_run, conclusion: "failure" },
      },
    });
    expect(await f.stateOf(7202)).toMatchObject({ turn: "ai", work: "fix", passed: false });
    expect(await rows("SELECT left_reason, left_turn FROM approval_waits")).toEqual([
      { left_reason: "ci-failed", left_turn: "ai" },
    ]);
  });
});

describe("期限切れの人の番からの戻り", () => {
  it("期限切れで人の番になった PR が、頭の commit でチェックが両方通ると、needs:help を外して Approve 待ちに戻り、マージで終わる", async () => {
    const f = await Factory.create("live");
    await opened(f, 7211);
    await expiredToHuman(f, 7211);

    await f.webhook(ciPassed(7211, f.now));
    expect(await f.stateOf(7211)).toMatchObject({ turn: "human" });
    await f.webhook(pullfrogPassed(7211, f.now + 1000));
    expect(await f.stateOf(7211)).toMatchObject({
      turn: "outside",
      passed: true,
      deadline: null,
      expiredHuman: false,
    });
    await f.pump();
    expect(f.github.labelsOf(7211)).not.toContain("needs:help");
    expect(f.github.labelsOf(7211)).toContain("status:in-progress");
    expect(pullOf(f, 7211)?.draft, "draft のままだった PR を Ready にした").toBe(false);

    await f.advance(2 * HOUR);
    await f.webhook(pullRequest(7211, prOf(7211), f.now, "merged"));
    expect(await f.stateOf(7211)).toMatchObject({ turn: "done" });
    expect(await rows("SELECT from_turn, left_reason FROM approval_waits")).toEqual([
      { from_turn: "human", left_reason: "merged" },
    ]);
  });

  it("人が implement:interactive を付けた後は、チェックが通っても戻さず、直しも起動しない", async () => {
    const f = await Factory.create("live");
    await opened(f, 7213);
    await expiredToHuman(f, 7213);
    const fired = f.fire.calls.length;
    f.github.addLabel(7213, "implement:interactive");
    await f.webhook(issueLabel(7213, "implement:interactive", f.now));
    expect(await f.stateOf(7213)).toMatchObject({ turn: "human", expiredHuman: false });

    await f.webhook(ciPassed(7213, f.now + 1000));
    await f.webhook(pullfrogPassed(7213, f.now + 2000));
    await f.pump();
    expect(await f.stateOf(7213)).toMatchObject({ turn: "human" });
    expect(f.readyQueue).toHaveLength(0);
    expect(f.fire.calls, "印を消した後は、何も起動しない").toHaveLength(fired);
  });

  it("人が needs:answer を付けた後は、チェックが通っても戻さない", async () => {
    const f = await Factory.create("live");
    await opened(f, 7212);
    await expiredToHuman(f, 7212);
    f.github.addLabel(7212, "needs:answer");
    await f.webhook(issueLabel(7212, "needs:answer", f.now));
    expect(await f.stateOf(7212)).toMatchObject({ turn: "human", expiredHuman: false });

    await f.webhook(ciPassed(7212, f.now + 1000));
    await f.webhook(pullfrogPassed(7212, f.now + 2000));
    await f.pump();
    expect(await f.stateOf(7212)).toMatchObject({ turn: "human" });
    expect(f.github.labelsOf(7212)).toContain("needs:help");
    expect(f.readyQueue).toHaveLength(0);
  });
});

// ---- Approve 待ちの Slack の知らせ（指揮の送る口を差し替える） ----

let seq = 0;
type Stub = ReturnType<typeof env.DIRECTOR.getByName>;
type Patchable = {
  now: () => number;
  env: Env;
  dispatch: (actions: Action[]) => Promise<void>;
  notify: (notices: DmNotice[]) => Promise<void>;
};

async function director(mode: "live" | "shadow") {
  const stub = env.DIRECTOR.getByName(`approval-${Date.now()}-${++seq}`);
  const box = { notices: [] as DmNotice[], clock: T0 };
  await runInDurableObject(stub, (instance: Director) => {
    const p = instance as unknown as Patchable;
    p.env = { ...env, DIRECTOR_MODE: mode } as unknown as Env;
    p.now = () => box.clock;
    p.dispatch = async () => {};
    p.notify = async (notices) => {
      box.notices.push(...notices);
    };
  });
  return { stub, box };
}

let delivery = 0;
const send = (stub: Stub, issue: number, event: Parameters<Stub["receive"]>[0]["event"]) =>
  stub.receive({ deliveryId: `approval-d-${++delivery}`, issue, event });

/** 待ち → AI の番 → PR → 両方が通って Approve 待ち */
async function toApproval(stub: Stub, issue: number, t: number) {
  const head = { pr: 50 + issue, sha: SHA1 };
  await send(stub, issue, { type: "ready", at: t });
  await send(stub, issue, { type: "pr-opened", at: t + 1 });
  await send(stub, issue, { type: "ci-passed", head, at: t + 2 });
  await send(stub, issue, { type: "review-passed", humanCheck: false, head, at: t + 3 });
}

const alarm = (stub: Stub) =>
  runInDurableObject(stub, async (instance: Director) => {
    await instance.alarm();
  });

describe("Approve 待ちの知らせ", () => {
  it("24 時間たっても動かなければ、担当者への DM を 1 回だけ渡す（アラームはその時刻に掛かる）", async () => {
    const { stub, box } = await director("live");
    await toApproval(stub, 7221, T0);
    expect(box.notices).toEqual([]);
    const alarmAt = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarmAt).toBe(T0 + APPROVAL_REMIND_MS);

    box.clock = T0 + APPROVAL_REMIND_MS - 1;
    await alarm(stub);
    expect(box.notices).toEqual([]);
    box.clock = T0 + APPROVAL_REMIND_MS;
    await alarm(stub);
    expect(box.notices).toEqual([
      expect.objectContaining({ kind: "dm", issue: 7221, reason: "approval", pr: 7271 }),
    ]);
    expect(await stub.isHumanEntry(7221, box.notices[0].id), "受け手が送る前に聞く").toBe(true);

    box.clock = T0 + 3 * APPROVAL_REMIND_MS;
    await alarm(stub);
    expect(box.notices, "1 回だけ").toHaveLength(1);

    // マージされた後に届いた知らせは、受け手が送らない
    await send(stub, 7221, { type: "merged", at: box.clock });
    expect(await stub.isHumanEntry(7221, box.notices[0].id)).toBe(false);
  });

  it("24 時間の前に Approve 待ちを出たら、DM を渡さない", async () => {
    const { stub, box } = await director("live");
    await toApproval(stub, 7222, T0);
    box.clock = T0 + HOUR;
    await send(stub, 7222, { type: "review-changes", at: box.clock });
    box.clock = T0 + APPROVAL_REMIND_MS;
    await alarm(stub);
    expect(box.notices).toEqual([]);
  });

  it("影のときは DM を渡さず、送るはずだった知らせを D1 に残す", async () => {
    await env.DB.prepare("DELETE FROM slack_notices").run();
    const { stub, box } = await director("shadow");
    await toApproval(stub, 7223, T0);
    box.clock = T0 + APPROVAL_REMIND_MS;
    await alarm(stub);
    expect(box.notices).toEqual([]);
    expect(
      await rows(
        "SELECT kind, issue, reason, result, detail FROM slack_notices WHERE issue = 7223",
      ),
    ).toEqual([
      { kind: "dm", issue: 7223, reason: "approval", result: "skipped", detail: "not-live" },
    ]);
  });

  it("毎時のまとめに、Approve を待っている PR を人の番とは別に入れる", async () => {
    const { stub } = await director("live");
    await toApproval(stub, 7224, T0);
    expect(await stub.approvalEntries()).toEqual([{ issue: 7224, pr: 7274, since: T0 }]);
    const sent: unknown[] = [];
    const queue = { send: async (body: unknown) => void sent.push(body) } as unknown as Queue;
    const run = await runDigest(
      { ...env, SLACK_QUEUE: queue } as Env,
      T0 + 2 * HOUR,
      [{ issue: 7224, title: "題", people: ["alice"], open: true }],
      stub,
    );
    expect(run).toEqual({ status: "queued", count: 1 });
    expect(sent[0]).toMatchObject({
      kind: "digest",
      count: 0,
      approvals: {
        count: 1,
        groups: [{ login: "alice", total: 1, items: [{ issue: 7224, pr: 7274, since: T0 }] }],
      },
    });
  });
});
