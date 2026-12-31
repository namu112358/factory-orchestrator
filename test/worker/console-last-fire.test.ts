/**
 * 起動用 API の一覧に出す、口ごとの最後の起動（src/console/ports-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { handleClaim } from "../../src/dispatch/routine.ts";
import { START_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import {
  call,
  cleanConsole,
  NOW,
  port,
  PORTS,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";
import { Factory } from "./support/factory.ts";
import { fires, GO, label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeAll(prepareConsole);
afterEach(cleanConsole);

/** 本物のオーケストレーターで起動し、止めてから、headers を返せばその鍵か札で /claim を送る */
async function pausedAfterFire(
  issue: number,
  headers: (launchToken: string) => Record<string, string> | null,
): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await clearRecords();
    const f = await Factory.create("live");
    await label(f, issue, GO);
    await f.settle();
    const { text } = fires(f, issue)[0]!.body as { text: string };
    const given = headers((JSON.parse(text) as { claim_token: string }).claim_token);
    f.mode = "paused";
    if (given !== null) {
      const request = new Request("https://worker.example/claim", {
        method: "POST",
        headers: { "content-type": "application/json", ...given },
        body: JSON.stringify({ issue, run: 1 }),
      });
      expect(await (await handleClaim(request, f.workerEnv())).json()).toEqual({
        claimed: false,
        action: "exit",
      });
    }
  } finally {
    vi.useRealTimers();
  }
  // 偽の GitHub のリポジトリと環境の口で起動したので、管理画面の台のリポジトリ・口・時計に合わせる
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE routine_fire_attempts SET repository = ?, port = 'login:dev-a', called_at = ?",
    ).bind(REPOSITORY, NOW - START_DEADLINE_MS - 1),
    env.DB.prepare("UPDATE routine_claims SET repository = ?, received_at = ?").bind(
      REPOSITORY,
      NOW - START_DEADLINE_MS,
    ),
  ]);
}

describe("最後の起動", () => {
  it("口ごとに、最後の起動の結果を出す（ほかの人の口・ほかのリポジトリ・登録より前の起動は混ぜない）", async () => {
    await seed();
    const a = await signIn("code-a");
    await call("/api/accounts/acme/ports", { ...a, method: "PUT", body: port() });
    await call("/api/accounts/acme/ports", {
      ...a,
      method: "PUT",
      body: port({ kind: "refine", slot: 1 }),
    });
    const attempt = (
      id: string,
      at: { repository: string; name: string },
      result: string,
      ms: number,
    ) =>
      env.DB.prepare(
        `INSERT INTO routine_fire_attempts (id, issue, run, job, result, http_status, called_at, port, repository)
         VALUES (?, 1, 1, 'implement', ?, ?, ?, ?, ?)`,
      )
        .bind(id, result, result === "fired" ? 200 : 401, ms, at.name, at.repository)
        .run();
    const mine = { repository: REPOSITORY, name: "login:dev-a" };
    await attempt("c-1", mine, "fired", NOW + 1000);
    await attempt("c-2", mine, "fatal", NOW + 2000);
    await attempt("c-3", { ...mine, name: "login:dev-b" }, "fired", NOW + 2500);
    await attempt("c-5", { ...mine, name: "login:dev-a/refine#2" }, "fired", NOW - 1000);
    await attempt(
      "c-4",
      { repository: "acme/other", name: "login:dev-a/refine#2" },
      "fired",
      NOW + 2500,
    );
    const listed = (await (await call("/api/accounts/acme/ports", a)).json()) as {
      ports: { kind: string; last: unknown }[];
    };
    expect(listed.ports.map((p) => [p.kind, p.last])).toEqual([
      [
        "",
        {
          result: "fatal",
          http_status: 401,
          called_at: NOW + 2000,
          job: "implement",
          claimed: null,
          outdated: false,
        },
      ],
      ["refine", null],
    ]);
    await env.DB.exec("DELETE FROM routine_fire_attempts WHERE id LIKE 'c-%'");
  });

  it("最後の起動の /claim が期限を過ぎても届いていない口を見分ける。リポジトリの名前の大文字・小文字は問わない", async () => {
    await seed();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await env.DB.prepare("UPDATE fire_ports SET updated_at = ?")
      .bind(NOW - 2 * START_DEADLINE_MS)
      .run();
    const late = NOW - START_DEADLINE_MS - 1;
    const fire = (id: string, run: number, at: number) =>
      env.DB.prepare(
        `INSERT INTO routine_fire_attempts (id, issue, run, job, result, http_status, called_at, port, repository)
         VALUES (?, 7, ?, 'implement', 'fired', 200, ?, 'login:dev-a', ?)`,
      )
        .bind(id, run, at, REPOSITORY.toUpperCase())
        .run();
    const claim = (id: string, issue: number, run: number, repository: string) =>
      env.DB.prepare(
        `INSERT INTO routine_claims (id, issue, run, claimed, received_at, repository)
         VALUES (?, ?, ?, 0, ?, ?)`,
      )
        .bind(id, issue, run, NOW, repository)
        .run();
    const claimed = async () => {
      const listed = (await (await call(PORTS, a)).json()) as {
        ports: { last: { claimed: boolean | null } | null }[];
      };
      return listed.ports.map((p) => p.last?.claimed);
    };
    await fire("u-1", 2, late);
    await claim("u-1", 7, 1, REPOSITORY);
    await claim("u-2", 8, 2, REPOSITORY);
    await claim("u-3", 7, 2, "acme/other");
    expect(await claimed(), "ほかの回・Issue・リポジトリの /claim").toEqual([false]);
    await claim("u-4", 7, 2, REPOSITORY.toLowerCase());
    expect(await claimed(), "取れなかった /claim も、届いたと数える").toEqual([true]);
    await fire("u-2", 3, NOW - START_DEADLINE_MS);
    expect(await claimed(), "期限の前").toEqual([null]);
    await env.DB.prepare("UPDATE fire_ports SET updated_at = ?").bind(NOW).run();
    expect(await claimed(), "登録より前の起動").toEqual([undefined]);
    await env.DB.exec("DELETE FROM routine_fire_attempts WHERE id LIKE 'u-%'");
    await env.DB.exec("DELETE FROM routine_claims WHERE id LIKE 'u-%'");
  });

  it("最後の起動の /claim に、貼った指示文の版が無い口を見分ける", async () => {
    await seed();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await env.DB.prepare("UPDATE fire_ports SET updated_at = 0").run();
    const fire = (run: number, result: string) =>
      env.DB.prepare(
        `INSERT INTO routine_fire_attempts (id, issue, run, job, result, called_at, port, repository)
         VALUES (?, 7, ?, 'implement', ?, ?, 'login:dev-a', ?)`,
      )
        .bind(`p-${run}`, run, result, NOW + run, REPOSITORY)
        .run();
    const claim = (id: string, run: number, paste: number | null) =>
      env.DB.prepare(
        `INSERT INTO routine_claims (id, issue, run, claimed, received_at, repository, paste)
         VALUES (?, 7, ?, 1, ?, ?, ?)`,
      )
        .bind(id, run, NOW, REPOSITORY, paste)
        .run();
    const outdated = async () => {
      const listed = (await (await call(PORTS, a)).json()) as {
        ports: { last: { outdated: boolean } | null }[];
      };
      return listed.ports.map((p) => p.last?.outdated);
    };
    await fire(1, "fired");
    expect(await outdated(), "/claim がまだ無い").toEqual([false]);
    await claim("p-1", 1, null);
    expect(await outdated(), "前の指示文").toEqual([true]);
    await fire(2, "fired");
    await claim("p-2", 2, 1);
    expect(await outdated(), "貼り直した後の起動").toEqual([false]);
    await fire(3, "error");
    await claim("p-3", 3, null);
    expect(await outdated(), "この口は起動に失敗し、別の口の Routine が取った").toEqual([false]);
    await env.DB.exec("DELETE FROM routine_fire_attempts WHERE id LIKE 'p-%'");
    await env.DB.exec("DELETE FROM routine_claims WHERE id LIKE 'p-%'");
  });
});

describe("止めている間の /claim と、最後の起動", () => {
  it.each([
    ["共有の合言葉で届いた", 7101, () => ({ "x-factory-claim-key": env.ROUTINE_CLAIM_KEY }), true],
    ["起動の札で届いた", 7102, (token: string) => ({ "x-factory-claim-token": token }), true],
    ["届かなかった", 7103, () => null, false],
  ] as const)(
    "起動の後に止め、その間に /claim が%s起動",
    async (_name, issue, headers, arrived) => {
      await seed();
      const a = await signIn("code-a");
      await call(PORTS, { ...a, method: "PUT", body: port() });
      await env.DB.prepare("UPDATE fire_ports SET updated_at = 0").run();
      await pausedAfterFire(issue, headers);
      const listed = (await (await call(PORTS, a)).json()) as {
        ports: { last: { result: string; claimed: boolean | null } | null }[];
      };
      expect(listed.ports.map((p) => p.last)).toMatchObject([
        { result: "fired", claimed: arrived },
      ]);
      expect(await env.DB.prepare("SELECT claimed FROM routine_claims").all()).toMatchObject({
        results: arrived ? [{ claimed: 0 }] : [],
      });
      await clearRecords();
    },
  );
});
