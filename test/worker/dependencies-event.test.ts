/**
 * 前提を外した出来事から、待っていた Issue を見直して起動するまで。受け口・写しのキュー・オーケストレーター・偽の GitHub まで流し、
 * 毎時の突き合わせ（cron）は、確かめるとき以外は呼ばない
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { clearRecords } from "./support/records.ts";
import { blocked, itUnblocks, type Setup, startedAfter } from "./support/unblock-flow.ts";

const WAITING = 9271;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const waiting = (setup?: Setup) => blocked(WAITING, setup);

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

/** 前提を外し、GitHub の数も減らす */
async function remove(f: Factory, left = 0): Promise<void> {
  f.github.blockedBy.set(WAITING, left);
  expect((await f.webhook(removal())).status).toBe(200);
}

describe("前提を外したとき", () => {
  itUnblocks(WAITING, waiting, remove);

  it("最後の開いた前提を外すと、毎時の突き合わせを待たずに起動する", async () => {
    const f = await waiting();
    await remove(f);
    expect(await startedAfter(f)).toBe(1);
    expect(await f.planOf(WAITING)).toMatchObject({ run: 1, turn: "ai", blockedBy: 0 });
  });

  it("同じ出来事が 2 回・両側の Issue の分が届いても、起動は 1 回だけ", async () => {
    const f = await waiting();
    f.github.blockedBy.set(WAITING, 0);
    await f.webhook(removal(), "same-delivery");
    await f.webhook(removal(), "same-delivery");
    await f.webhook(removal(FAKE_REPOSITORY, "blocking_removed"));
    await startedAfter(f);
    await f.webhook(removal());
    expect(await startedAfter(f)).toBe(1);
  });

  it("別のリポジトリの Issue の番号では、同じ番号の Issue を見直さない", async () => {
    const f = await waiting();
    f.github.blockedBy.set(WAITING, 0);
    await f.webhook(removal("owner/other"));
    expect(f.statusQueue).toEqual([]);
    expect(await startedAfter(f)).toBe(0);
  });
});
