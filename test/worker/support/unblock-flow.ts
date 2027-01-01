/**
 * 前提が外れたとき・閉じたときに共通の場面。待っていた Issue を少し待ってから見直すことと、取りこぼしを毎時の突き合わせが拾うことを、
 * 出来事の種類ごとに同じに確かめる
 */
import { expect, it } from "vitest";

import { UNBLOCKED_DELAY_SECONDS } from "../../../src/github/core/dependencies-event.ts";
import { Factory, type Mode } from "./factory.ts";
import { GO, label, poke } from "./plan-flow.ts";

export type Setup = {
  mode?: Mode;
  open?: number;
  labels?: string[];
};

/** 前提が open 件開いていて、着手を止めている Issue */
export async function blocked(issue: number, setup: Setup = {}): Promise<Factory> {
  const { mode = "live", open = 1, labels = GO } = setup;
  const f = await Factory.create(mode);
  f.github.blockedBy.set(issue, open);
  await label(f, issue, labels);
  await f.settle();
  expect(f.fire.fired).toBe(0);
  return f;
}

/** 見直しに積むまで（seconds 秒）待ち、起動した数を返す */
export async function startedAfter(f: Factory, seconds = UNBLOCKED_DELAY_SECONDS): Promise<number> {
  await f.advance(seconds * 1000);
  await f.settle();
  return f.fire.fired;
}

/** 毎時の突き合わせを流し、起動した数を返す */
export async function startedByHourly(f: Factory): Promise<number> {
  await f.cron();
  await f.settle();
  return f.fire.fired;
}

/** 出来事を届ける。left は、届いたときに GitHub が返す、開いている前提の数 */
type Send = (f: Factory, left: number) => Promise<void>;

export function itUnblocks(
  issue: number,
  waiting: (setup?: Setup) => Promise<Factory>,
  send: Send,
) {
  it("ほかの前提が開いていれば、起動しない", async () => {
    const f = await waiting({ open: 2 });
    await send(f, 1);
    expect(await startedAfter(f)).toBe(0);
    expect(await f.planOf(issue)).toMatchObject({ job: null, blockedBy: 1 });
  });

  it("直後のほかの合図で前の数を読んでも、後の見直しで起動する", async () => {
    const f = await waiting();
    await send(f, 1);
    await poke(f, issue);
    await f.settle(3);
    expect(f.fire.fired, "GitHub がまだ前の数を返している").toBe(0);
    f.github.blockedBy.set(issue, 0);
    expect(await startedAfter(f)).toBe(1);
  });

  it("影では起動しない", async () => {
    const f = await waiting({ mode: "shadow" });
    await send(f, 0);
    expect(await startedAfter(f)).toBe(0);
  });

  it("キューに積めなくても受け口は落ちず、毎時の突き合わせが拾う", async () => {
    const f = await waiting();
    f.queueDown = true;
    await send(f, 0);
    f.queueDown = false;
    expect(await startedAfter(f)).toBe(0);
    expect(await startedByHourly(f)).toBe(1);
  });

  it("オーケストレーターに届かなければ、受け直す", async () => {
    const f = await waiting();
    await send(f, 0);
    f.directorDown = true;
    expect(await startedAfter(f)).toBe(0);
    f.directorDown = false;
    expect(await startedAfter(f, 600)).toBe(1);
  });
}
