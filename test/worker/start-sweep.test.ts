/** 自動で始める範囲が広がったとき、毎時の突き合わせを待たずに、たまっている Issue を見直すこと（src/reconcile/start-sweep.ts） */
import { createExecutionContext, createMessageBatch, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import worker from "../../src/index.ts";
import { MEMBER, opened, WIDE } from "./support/auto-stage.ts";
import { Factory } from "./support/factory.ts";
import { fires } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const { directorName: _, ...SETTINGS } = WIDE;
let f: Factory;
let repository: string;

/** 台帳の行と、その行を重ねたオーケストレーターの環境変数を、一緒に替えて、変えた記録を残す */
async function save(settings: Record<string, string>, limit: number): Promise<void> {
  f.extraVars = { ...settings, directorName: "main", WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "9" };
  await env.DB.batch([
    env.DB.prepare("UPDATE repositories SET settings = ? WHERE repository = ?").bind(
      JSON.stringify(settings),
      repository,
    ),
    env.DB.prepare(
      `INSERT INTO auto_start_changes (repository, to_value, changed_by, changed_at)
       VALUES (?, ?, 'boss', ?)`,
    ).bind(repository, limit, Date.now()),
  ]);
}

const knock = async (): Promise<unknown> => {
  const request = new Request(`https://worker.example/r/${repository}/starts`, { method: "POST" });
  const response = await worker.fetch(request as never, f.workerEnv(), createExecutionContext());
  return response.json();
};

/** 積まれた頼みを、時刻が来てから本物の受け手に渡す */
async function deliver(): Promise<void> {
  const messages = f.statusQueue.splice(0).map(({ id, body, attempts, notBefore }) => {
    vi.setSystemTime(Math.max(Date.now(), notBefore));
    return { id, body, attempts, timestamp: new Date() };
  });
  await worker.queue(createMessageBatch("routines-metrics-github-sync", messages), f.workerEnv());
  await f.settle();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
  f = await Factory.create("live");
  repository = f.workerEnv().GITHUB_REPOSITORY;
  vi.stubGlobal("fetch", f.github.fetch);
  await env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
  )
    .bind(repository)
    .run();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await env.DB.exec("DELETE FROM repositories");
  await env.DB.exec("DELETE FROM auto_start_changes");
});

it("「広い」にすると、前からたまっている合図の無い Issue を拾う。1 つの変更では 1 回だけ積む", async () => {
  f.github.authors.set(21701, MEMBER);
  f.github.labels.set(21701, new Set());
  expect(await knock(), "標準の間").toEqual({ queued: false });
  await save(SETTINGS, 9);
  expect(await knock()).toEqual({ queued: true });
  expect(await knock(), "もう積んだ変更").toEqual({ queued: false });
  await deliver();
  expect(fires(f, 21701)).toHaveLength(1);
});

it("上限を増やすと、翌日まで待たせた Issue を、その日のうちに始める", async () => {
  await save({ ...SETTINGS, AUTO_START_PER_DAY: "1" }, 1);
  await opened(f, 21702);
  await opened(f, 21703);
  expect([fires(f, 21702).length, fires(f, 21703).length]).toEqual([1, 0]);
  vi.setSystemTime(Date.now() + 1);
  await save({ ...SETTINGS, AUTO_START_PER_DAY: "2" }, 2);
  expect(await knock()).toEqual({ queued: true });
  await deliver();
  expect(fires(f, 21703)).toHaveLength(1);
});

it("積んだ後に「標準」へ戻すと、拾わない", async () => {
  f.github.authors.set(21704, MEMBER);
  f.github.labels.set(21704, new Set());
  await save(SETTINGS, 9);
  expect(await knock()).toEqual({ queued: true });
  await save({ ...SETTINGS, MERGE_MODE: "behavior" }, 9);
  await deliver();
  expect(fires(f, 21704)).toHaveLength(0);
});

it("オーケストレーターを作り直しても、もう積んだ変更は取らない。承認の判定し直しとは別に数える", async () => {
  const take = (at: number) =>
    runInDurableObject(f.stub, (instance: Director) => instance.takeStartChange(at));
  await runInDurableObject(f.stub, (instance: Director) => instance.takeApprovalChange(9));
  expect(await take(5)).toBe(true);
  await f.restart();
  expect([await take(5), await take(6)]).toEqual([false, true]);
});
