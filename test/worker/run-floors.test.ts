/**
 * 空から始まるオーケストレーターが、D1 の runs にある回の番号より上から数える（src/director/run-floors.ts）
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import type { Director } from "../../src/director/director.ts";

type Inside = {
  env: Env;
  ctx: DurableObjectState;
  scope: { refresh: (now: number) => Promise<void>; floors: { blocked: boolean } };
  planner: {
    ensure: (issue: number) => { run_floor: number };
    signal: (issue: number, cause: string, urgent: boolean, now: number) => void;
  };
  alarm: () => Promise<void>;
};

const inside = <T>(name: string, run: (d: Inside) => Promise<T>): Promise<T> =>
  runInDurableObject(env.DIRECTOR.getByName(name), (instance: Director) =>
    run(instance as unknown as Inside),
  );

const record = (repository: string, issue: number, run: number) =>
  env.DB.prepare("INSERT INTO runs (repository, issue, run, job) VALUES (?, ?, ?, 'implement')")
    .bind(repository, issue, run)
    .run();

const unreadable = {
  prepare: () => {
    throw new Error("D1 に届かない");
  },
} as unknown as D1Database;

afterEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM repositories"),
    env.DB.prepare("DELETE FROM runs"),
  ]);
});

describe("回の番号の控え", () => {
  it("新しいオーケストレーターは、D1 にあるそのリポジトリの回より上から数える（ほかのリポジトリの回は数えない）", async () => {
    const name = `owner/floors-${crypto.randomUUID()}`;
    await record(name, 7, 1);
    await record(name, 7, 3);
    await record("owner/else", 8, 5);
    const floors = await inside(name, async (d) => {
      await d.scope.refresh(Date.now());
      return [d.planner.ensure(7).run_floor, d.planner.ensure(8).run_floor];
    });
    expect(floors).toEqual([3, 0]);
  });

  it("D1 を読めない間は台帳を作らず、読めたら控えて作る", async () => {
    const name = `owner/floors-${crypto.randomUUID()}`;
    await record(name, 7, 2);
    const floor = await inside(name, async (d) => {
      const real = d.env;
      d.ctx.storage.kv.delete("runFloors.ready");
      d.ctx.storage.sql.exec("DELETE FROM run_floors");
      d.env = { ...real, DB: unreadable };
      await d.scope.refresh(Date.now());
      expect(d.scope.floors.blocked).toBe(true);
      expect(() => d.planner.ensure(7)).toThrow();
      d.planner.signal(7, "test", true, Date.now() - 1);
      await d.alarm();
      const pending = d.ctx.storage.sql.exec("SELECT taken FROM plan_pending WHERE issue = 7");
      expect(pending.toArray(), "見直しを始めない").toEqual([{ taken: 0 }]);
      d.ctx.storage.sql.exec("DELETE FROM plan_pending");
      d.env = real;
      await d.scope.refresh(Date.now());
      expect(d.scope.floors.blocked).toBe(false);
      return d.planner.ensure(7).run_floor;
    });
    expect(floor).toBe(2);
  });

  it("回を振った跡のあるオーケストレーターは、D1 を読まない", async () => {
    const name = `owner/floors-${crypto.randomUUID()}`;
    const floor = await inside(name, async (d) => {
      const real = d.env;
      d.ctx.storage.kv.delete("runFloors.ready");
      d.ctx.storage.sql.exec(
        `INSERT INTO fires (issue, run, job, status, failures, updated_at)
         VALUES (7, 4, 'implement', 'fired', 0, 0)`,
      );
      d.env = { ...real, DB: unreadable };
      await d.scope.refresh(Date.now());
      d.env = real;
      expect(d.scope.floors.blocked).toBe(false);
      return d.planner.ensure(7).run_floor;
    });
    expect(floor).toBe(4);
  });

  it("リポジトリの名前の形でない名前のオーケストレーターは、D1 を読まずに数える", async () => {
    await record(env.GITHUB_REPOSITORY, 7, 9);
    const floor = await inside(`plain-${crypto.randomUUID()}`, async (d) => {
      await d.scope.refresh(Date.now());
      return d.planner.ensure(7).run_floor;
    });
    expect(floor).toBe(0);
  });
});
