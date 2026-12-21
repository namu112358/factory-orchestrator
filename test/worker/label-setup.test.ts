/**
 * App を入れて台帳に足したリポジトリに、流れのラベルを作る（src/dispatch/label-setup.ts）。GitHub は偽物
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { LABEL_SPECS } from "../../src/flow/core/labels.ts";
import { labelSetupRequest } from "../../src/repository/core/installation.ts";

const REPO = "owner/two";

type Call = { method: string; path: string; body: unknown };

/** existing: もうあるラベル。failing: この回数だけ、一覧の読みに 500 を返す */
function github(existing: string[], failing = 0) {
  const calls: Call[] = [];
  let failures = failing;
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    return request.text().then((text) => {
      const call = { method: request.method, path: pathname, body: text ? JSON.parse(text) : null };
      calls.push(call);
      if (call.method === "GET" && failures > 0) {
        failures -= 1;
        return new Response("{}", { status: 500 });
      }
      if (call.method === "GET") return Response.json(existing.map((name) => ({ name })));
      return Response.json(call.body, { status: 201 });
    });
  };
  return { calls, fetch };
}

function message(attempts = 1) {
  const state = { acked: false, retried: null as number | null };
  const item = {
    id: "m1",
    timestamp: new Date(),
    attempts,
    body: labelSetupRequest(REPO),
    ack: () => {
      state.acked = true;
    },
    retry: (o?: { delaySeconds?: number }) => {
      state.retried = o?.delaySeconds ?? 0;
    },
  } as unknown as Message<unknown>;
  return { item, state };
}

const run = async (mode: string, fetch: typeof globalThis.fetch, m = message()) => {
  const scoped = { ...env, GITHUB_REPOSITORY: REPO, DIRECTOR_MODE: mode } as unknown as Env;
  await handleGithubSyncBatch({ messages: [m.item] } as unknown as MessageBatch<unknown>, scoped, {
    fetch,
  });
  return m.state;
};

describe("流れのラベルを作る頼み", () => {
  it("影でも、無いラベルだけをそのリポジトリに作る", async () => {
    const [first, ...rest] = LABEL_SPECS;
    const world = github([first?.name.toUpperCase() ?? ""]);
    const state = await run("shadow", world.fetch as typeof fetch);
    expect(state).toEqual({ acked: true, retried: null });
    const posts = world.calls.filter((c) => c.method === "POST");
    expect(posts.every((c) => c.path === `/repos/${REPO}/labels`)).toBe(true);
    expect(posts.map((c) => c.body)).toEqual(rest.map((spec) => ({ ...spec })));
  });

  it("止め札のときは、GitHub を呼ばずに受け取る", async () => {
    const world = github([]);
    const state = await run("paused", world.fetch as typeof fetch);
    expect(state.acked).toBe(true);
    expect(world.calls).toEqual([]);
  });

  it("読めなければ遅らせて受け直し、続けばあきらめて受け取る", async () => {
    const again = await run("live", github([], 99).fetch as typeof fetch, message(1));
    expect(again.acked).toBe(false);
    expect(again.retried).toBeGreaterThan(0);
    const gaveUp = await run("live", github([], 99).fetch as typeof fetch, message(5));
    expect(gaveUp).toEqual({ acked: true, retried: null });
  });
});
