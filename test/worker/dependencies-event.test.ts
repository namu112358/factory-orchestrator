/**
 * 前提を外した出来事から、待っていた Issue を見直して起動するまで。受け口・写しのキュー・オーケストレーター・偽の GitHub まで流し、
 * 毎時の突き合わせ（cron）は、確かめるとき以外は呼ばない
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UNBLOCKED_DELAY_SECONDS } from "../../src/github/core/dependencies-event.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { GO, label, poke } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const WAITING = 9271;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 前提が open 件開いていて、着手を止めている Issue */
async function blocked(open: number, mode: Mode = "live"): Promise<Factory> {
  const f = await Factory.create(mode);
  f.github.blockedBy.set(WAITING, open);
  await label(f, WAITING, GO);
  await f.settle();
  expect(f.fire.fired).toBe(0);
  return f;
}

const removal = (repository = FAKE_REPOSITORY, action = "blocked_by_removed") => ({
  event: "issue_dependencies",
  payload: {
    action,
    blocked_issue: {
      number: WAITING,
      state: "open",
      repository_url: `https://api.github.com/repos/${repository}`,
    },
    blocking_issue: { number: 8, state: "open" },
    repository: { id: 1, full_name: FAKE_REPOSITORY },
    sender: { login: "someone" },
  },
});

async function wait(f: Factory): Promise<void> {
  await f.advance(UNBLOCKED_DELAY_SECONDS * 1000);
  await f.settle();
}

describe("前提を外したとき", () => {
  it("最後の開いた前提を外すと、毎時の突き合わせを待たずに起動する", async () => {
    const f = await blocked(1);
    f.github.blockedBy.set(WAITING, 0);
    expect((await f.webhook(removal())).status).toBe(200);
    await wait(f);
    expect(f.fire.fired).toBe(1);
    expect(await f.planOf(WAITING)).toMatchObject({ run: 1, turn: "ai", blockedBy: 0 });
  });

  it("ほかの前提が開いていれば、起動しない", async () => {
    const f = await blocked(2);
    f.github.blockedBy.set(WAITING, 1);
    await f.webhook(removal());
    await wait(f);
    expect(f.fire.fired).toBe(0);
    expect(await f.planOf(WAITING)).toMatchObject({ job: null, blockedBy: 1 });
  });

  it("外した直後のほかの合図で前の数を読んでも、後の見直しで起動する", async () => {
    const f = await blocked(1);
    await f.webhook(removal());
    await poke(f, WAITING);
    await f.settle(3);
    expect(f.fire.fired, "GitHub がまだ前の数を返している").toBe(0);
    f.github.blockedBy.set(WAITING, 0);
    await wait(f);
    expect(f.fire.fired).toBe(1);
  });

  it("同じ出来事が 2 回・両側の Issue の分が届いても、起動は 1 回だけ", async () => {
    const f = await blocked(1);
    f.github.blockedBy.set(WAITING, 0);
    await f.webhook(removal(), "same-delivery");
    await f.webhook(removal(), "same-delivery");
    await f.webhook(removal(FAKE_REPOSITORY, "blocking_removed"));
    await wait(f);
    await f.webhook(removal());
    await wait(f);
    expect(f.fire.fired).toBe(1);
  });

  it("別のリポジトリの Issue の番号では、同じ番号の Issue を見直さない", async () => {
    const f = await blocked(1);
    f.github.blockedBy.set(WAITING, 0);
    await f.webhook(removal("owner/other"));
    expect(f.statusQueue).toEqual([]);
    await wait(f);
    expect(f.fire.fired).toBe(0);
  });

  it("出来事が届かなくても・キューに積めなくても、毎時の突き合わせで起動する", async () => {
    const f = await blocked(1);
    f.github.blockedBy.set(WAITING, 0);
    f.queueDown = true;
    expect((await f.webhook(removal())).status).toBe(200);
    f.queueDown = false;
    await wait(f);
    expect(f.fire.fired).toBe(0);
    await f.cron();
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("オーケストレーターに届かなければ、頼みを受け直す", async () => {
    const f = await blocked(1);
    f.github.blockedBy.set(WAITING, 0);
    await f.webhook(removal());
    f.directorDown = true;
    await wait(f);
    expect(f.fire.fired).toBe(0);
    f.directorDown = false;
    await f.advance(10 * 60_000);
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("影では起動しない", async () => {
    const f = await blocked(1, "shadow");
    f.github.blockedBy.set(WAITING, 0);
    await f.webhook(removal());
    await wait(f);
    expect(f.fire.fired).toBe(0);
  });
});
