/**
 * POST /pull で積んだ PR を、App が GitHub の Stacked PR につなぐ。鍵と値はすべて作り物。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { handleSessionPull } from "../../src/dispatch/session-pull.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(clearRecords);

const ROOT = `/repos/${FAKE_REPOSITORY}`;
const STACKS = `${ROOT}/stacks`;
const PULL_KEY = "test-session-pull-key";
const REFUSAL = { message: "Resource not accessible by integration" };

type Call = { method: string; url: URL; body: unknown };
/** pulls: ブランチごとの開いた PR の番号。stacks: スタックの番号ごとの、下から順の PR の番号 */
type World = { pulls: Record<string, number[]>; stacks: Record<number, number[]> };
type Place = "list" | "find" | "create" | "add";
type Serve = (world: World, call: Call) => Response;

/** その書き込み・読みの、断る口としての名前（ほかの口は null） */
function placeOf({ method, url }: Call): Place | null {
  if (url.pathname === `${ROOT}/pulls` && method === "GET") return "list";
  if (url.pathname.endsWith("/add")) return "add";
  if (url.pathname !== STACKS) return null;
  return method === "GET" ? "find" : "create";
}

const numbers = (list: number[]) => list.map((number) => ({ number }));

/** PR を作る。同じブランチの開いた PR があれば、本物と同じに 422 で断る */
function makePull({ pulls }: World, head: string): Response {
  if (pulls[head] !== undefined) return Response.json({}, { status: 422 });
  const number = 71 + Object.keys(pulls).length;
  pulls[head] = [number];
  return Response.json({ number }, { status: 201 });
}

const shown = (world: World, number: number) => ({
  number,
  open: true,
  pull_requests: numbers(world.stacks[number] ?? []),
});

const pullNumbers = (body: unknown) => (body as { pull_requests: number[] }).pull_requests;

/** 断らないときの、口ごとの答え */
const served = new Map<Place, Serve>([
  [
    "list",
    ({ pulls }, { url }) =>
      Response.json(numbers(pulls[url.searchParams.get("head")?.split(":")[1] ?? ""] ?? [])),
  ],
  [
    "find",
    (world, { url }) => {
      const asked = Number(url.searchParams.get("pull_request"));
      const found = Object.keys(world.stacks).map(Number);
      return Response.json(
        found.filter((n) => world.stacks[n]?.includes(asked)).map((n) => shown(world, n)),
      );
    },
  ],
  [
    "create",
    (world, { body }) => {
      world.stacks[501] = pullNumbers(body);
      return Response.json(shown(world, 501), { status: 201 });
    },
  ],
  [
    "add",
    (world, { url, body }) => {
      const number = Number(url.pathname.split("/").at(-2));
      world.stacks[number]?.push(...pullNumbers(body));
      return Response.json(shown(world, number));
    },
  ],
]);

/** その口を、その status で断る（0 なら届かない） */
function refused(status: number): Response {
  if (status === 0) throw new TypeError("network");
  return Response.json(REFUSAL, { status });
}

/** 積む先の一覧とスタックの口のほかの、PR を作るまでに呼ばれる口の答え */
const others = new Map<string, Serve>([
  [`GET ${ROOT}/installation`, () => Response.json({ id: 42 })],
  [
    "POST /app/installations/42/access_tokens",
    () =>
      Response.json(
        { token: "pr-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
        { status: 201 },
      ),
  ],
  [
    `GET ${ROOT}/activity`,
    () => Response.json([{ activity_type: "push", actor: { login: "someone" } }]),
  ],
  [`POST ${ROOT}/pulls`, (world, { body }) => makePull(world, (body as { head: string }).head)],
]);

const answerWith = (serve: Serve | undefined, world: World, call: Call): Response =>
  serve?.(world, call) ?? new Response("{}", { status: 404 });

function otherAnswer(world: World, call: Call): Response {
  const { method, url } = call;
  if (url.pathname.endsWith("/assignees"))
    return Response.json({ assignees: [{ login: "someone" }] }, { status: 201 });
  return answerWith(others.get(`${method} ${url.pathname}`), world, call);
}

/** スタックを持つ偽の GitHub。refuse: その口だけ、その status で断る（0 なら届かない） */
function fakeGithub(world: World, refuse: Partial<Record<Place, number>> = {}) {
  const calls: Call[] = [];
  const answer = (call: Call): Response => {
    const place = placeOf(call);
    if (place === null) return otherAnswer(world, call);
    const status = refuse[place];
    return status === undefined ? answerWith(served.get(place), world, call) : refused(status);
  };
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const body: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
    const call = { method: init.method ?? "GET", url: new URL(String(input)), body };
    calls.push(call);
    return await Promise.resolve(call).then(answer);
  }) as typeof fetch;
  /** スタックの口に送られたもの */
  const stackCalls = () =>
    calls
      .filter(({ url }) => url.pathname.startsWith(STACKS))
      .map(({ method, url, body }) => [`${method} ${url.pathname}${url.search}`, body]);
  const minted = () =>
    calls.filter(({ url }) => url.pathname.endsWith("/access_tokens")).map(({ body }) => body);
  return { fetcher, stackCalls, minted };
}

type Answer = { pull_request: number; assignee: string | null; stack?: unknown; todo?: string };

async function send(
  fake: { fetcher: typeof fetch },
  { head = "someone/second", base }: { head?: string; base?: string },
  over: Record<string, string> = {},
): Promise<Answer> {
  const workerEnv = {
    ...(await Factory.create("live")).workerEnv(),
    GITHUB_PR_APP_ID: "12345",
    GITHUB_PR_APP_PRIVATE_KEY: await testAppPem(),
    SESSION_PULL_KEY: PULL_KEY,
    ...over,
  } as Env;
  const given = { head, base, title: "feat(director): 足す", body: "Refs #1", session_id: "a" };
  const request = new Request("https://worker.example/pull", {
    method: "POST",
    headers: { "x-factory-pull-key": PULL_KEY },
    body: JSON.stringify(given),
  });
  const deps = { fetch: fake.fetcher, now: () => Date.now() };
  const answer = await handleSessionPull(request, workerEnv, deps);
  expect(answer.status).toBe(200);
  return answer.json<Answer>();
}

const lowerOpen = (stacks: World["stacks"] = {}): World => ({
  pulls: { "someone/first": [70] },
  stacks,
});

describe("POST /pull で積んだ PR を、スタックにつなぐ", () => {
  it("2 層めは新しいスタックを作り、3 層めは同じスタックに足し、呼び直しても重ねない", async () => {
    const world = lowerOpen();
    const second = fakeGithub(world);
    const linked = { assignee: "someone", recorded: true, stack: { linked: true, number: 501 } };
    expect(await send(second, { base: "someone/first" })).toEqual({ pull_request: 72, ...linked });
    expect(second.stackCalls()).toEqual([
      [`GET ${STACKS}?pull_request=70`, undefined],
      [`POST ${STACKS}`, { pull_requests: [70, 72] }],
    ]);
    expect(second.minted(), "権限は広げない").toMatchObject([
      { permissions: { pull_requests: "write", contents: "read" } },
    ]);

    const top = { head: "someone/third", base: "someone/second" };
    const third = fakeGithub(world);
    expect(await send(third, top)).toEqual({ pull_request: 73, ...linked });
    expect(third.stackCalls()).toEqual([
      [`GET ${STACKS}?pull_request=72`, undefined],
      [`POST ${STACKS}/501/add`, { pull_requests: [73] }],
    ]);

    const again = fakeGithub(world);
    expect(await send(again, top)).toEqual({ pull_request: 73, ...linked });
    expect(again.stackCalls()).toEqual([[`GET ${STACKS}?pull_request=72`, undefined]]);
    expect(world.stacks).toEqual({ 501: [70, 72, 73] });
  });

  it.each([403, 404, 409, 422, 500, 503, 0])(
    "積む先の PR の一覧かスタックの口が %i（0 は届かない）でも、PR の番号と、つなげなかった理由を答える",
    async (status) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const places: [Place, World["stacks"]][] = [
        ["list", {}],
        ["find", {}],
        ["create", {}],
        ["add", { 9: [70] }],
      ];
      for (const [place, stacks] of places) {
        logged.mockClear();
        const fake = fakeGithub(lowerOpen(stacks), { [place]: status });
        const detail = status === 0 ? "" : REFUSAL.message;
        const answer = await send(fake, { base: "someone/first" });
        expect(answer, place).toMatchObject({
          pull_request: 72,
          stack: { linked: false, http_status: status, detail },
          todo: expect.stringContaining(`HTTP ${status}`),
        });
        expect(logged.mock.calls).toEqual([[expect.any(String), { pr: 72, status, detail }]]);
      }
    },
  );

  it("積む先のブランチに開いた PR が 2 つあれば、どれも選ばず、スタックの口を呼ばずに理由を答える", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fake = fakeGithub({ pulls: { "someone/first": [70, 68] }, stacks: { 9: [70] } });
    const detail = expect.stringMatching(/#70・#68.*どれにつなぐか決められません/u);
    expect(await send(fake, { base: "someone/first" })).toMatchObject({
      pull_request: 72,
      stack: { linked: false, http_status: 200, detail },
      todo: expect.stringContaining("つなげませんでした"),
    });
    expect(fake.stackCalls()).toEqual([]);
    expect(logged.mock.calls).toEqual([[expect.any(String), { pr: 72, status: 200, detail }]]);
  });

  it("base が無い・既定のブランチ・開いた PR が無い・影なら、試みず、stack も答えない", async () => {
    const tries: [{ base?: string }, Record<string, string>?][] = [
      [{}],
      [{ base: "main" }],
      [{ base: "someone/gone" }],
      [{ base: "someone/first" }, { DIRECTOR_MODE: "shadow" }],
    ];
    for (const [given, over] of tries) {
      const fake = fakeGithub({ pulls: { "someone/first": [70], main: [69] }, stacks: {} });
      expect(await send(fake, given, over)).not.toHaveProperty("stack");
      expect(fake.stackCalls()).toEqual([]);
    }
  });
});
