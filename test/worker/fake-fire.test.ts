/** 偽の `/fire`（FakeFire）が、mode ごとに何を返すか。ほかの Worker のテストは間接に通すだけなので、ここで直接確かめる。 */
import { describe, expect, it } from "vitest";

import { FakeFire, type FakeFireMode } from "./support/fake-fire.ts";

const URL_FIRE = "https://fire.invalid/fire";
const LIMIT_HEADER = "x-ratelimit-reset";
const headers = { [LIMIT_HEADER]: "1" };

const send = (fake: FakeFire, token = "right"): Promise<Response> =>
  fake.fetch(URL_FIRE, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ text: "x" }),
  });

describe("FakeFire", () => {
  it("network-error は、トークンが違っても例外を投げ、それでも calls に残る", async () => {
    const fake = new FakeFire("network-error", { expectedToken: "right" });
    await expect(send(fake, "wrong")).rejects.toThrow(TypeError);
    expect(fake.calls).toMatchObject([
      { url: URL_FIRE, authorization: "Bearer wrong", body: { text: "x" } },
    ]);
    expect(fake.fired).toBe(0);
  });

  it.each<FakeFireMode>([
    "ok",
    "rate-limited",
    "rate-limited-once",
    "server-error",
    "not-found",
    "started-server-error",
  ])(
    "%s でも、トークン違いは先に 401 になり、headers を付けず、fired を増やさない",
    async (mode) => {
      const fake = new FakeFire(mode, { expectedToken: "right", headers });
      const response = await send(fake, "wrong");
      expect(response.status).toBe(401);
      expect(response.headers.get(LIMIT_HEADER)).toBeNull();
      expect(fake.fired).toBe(0);
      expect(fake.calls).toHaveLength(1);
    },
  );

  it("トークン違いは、rate-limited-once の 1 回めの 429 を使わない", async () => {
    const fake = new FakeFire("rate-limited-once", { expectedToken: "right" });
    const statuses: number[] = [];
    for (const token of ["wrong", "right", "right"])
      statuses.push((await send(fake, token)).status);
    expect(statuses).toEqual([401, 429, 200]);
    expect(fake.fired).toBe(1);
  });

  it.each<[FakeFireMode, number, number]>([
    ["ok", 200, 1],
    ["rate-limited", 429, 0],
    ["server-error", 503, 0],
    ["not-found", 404, 0],
    ["started-server-error", 503, 1],
  ])("%s は headers を付けた %i を返し、fired は %i になる", async (mode, status, fired) => {
    const fake = new FakeFire(mode, { headers });
    const response = await send(fake);
    expect(response.status).toBe(status);
    expect(response.headers.get(LIMIT_HEADER)).toBe("1");
    expect(fake.fired).toBe(fired);
  });
});
