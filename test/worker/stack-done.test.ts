/**
 * 積む相手（下の層）のある実装の回の `/done`。PR の向き先・スタックへのつなぎ・取り込みの頼み・台帳の記録を、受け手まで流して見る。鍵と値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleDone } from "../../src/dispatch/routine.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { GO, label, SHA } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";
import { lastRunRow, LOWER, putBelow } from "./support/stack.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ROOT = `/repos/${FAKE_REPOSITORY}`;
const LOWER_SHA = SHA(6);
const GUARDED = ".claude/settings.json";

type Sent = { route: string; body: unknown };
/** changed: 比べる土台ごとの、変わったファイル。stackStatus: スタックを作る口の答え */
type World = { changed: Record<string, string[]>; stackStatus: number };

/** 偽の GitHub に、PR を作る口・ブランチの開いた PR・差分・スタックの口を足す */
function withPullPorts(f: Factory, world: World): Sent[] {
  const sent: Sent[] = [];
  const real = f.github.fetch;
  const { pulls } = f.github;
  const openFrom = (ref: string) =>
    pulls.filter((p) => p.ref === ref && p.state === "open" && p.number !== LOWER.pr);
  const shown = (p: (typeof pulls)[number]) => ({ number: p.number, head: { sha: p.sha } });
  const makePull = ({ head, base }: { head: string; base: string }) => {
    // 本物と同じに、向き先が違えば、同じブランチから 2 つめを作れる
    if (openFrom(head).some((p) => p.base === base)) return Response.json({}, { status: 422 });
    const number = 77 + openFrom(head).length;
    const made = { number, ref: head, sha: SHA(0xabc), base, draft: true, behindBy: 1 };
    pulls.push({ ...made, state: "open", mergedAt: null, mergedSha: SHA(0xdef) });
    return Response.json({ number, head: { sha: made.sha } }, { status: 201 });
  };
  const answers: Record<string, (url: URL, body: unknown) => Response> = {
    [`POST ${ROOT}/pulls`]: (_, body) => makePull(body as { head: string; base: string }),
    [`GET ${ROOT}/pulls`]: (url) =>
      Response.json(openFrom(url.searchParams.get("head")?.split(":")[1] ?? "").map(shown)),
    [`GET ${ROOT}/stacks`]: () => Response.json([]),
    [`POST ${ROOT}/stacks`]: () => Response.json({ number: 501 }, { status: world.stackStatus }),
  };
  f.github.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const from = url.pathname.split("/compare/")[1]?.split("...")[0];
    const files = from === undefined ? undefined : world.changed[from];
    const merge = { merge_base_commit: { sha: SHA(1) } };
    if (files) return Response.json({ ...merge, files: files.map((filename) => ({ filename })) });
    const answer =
      url.searchParams.has("head") || request.method === "POST" || route.endsWith("/stacks");
    const serve = answer ? answers[route] : undefined;
    if (!serve) return real(request);
    const body: unknown = request.method === "POST" ? await request.json() : undefined;
    sent.push({ route, body });
    return serve(url, body);
  };
  return sent;
}

type Lower = "open" | "merged" | "closed";
function moveLower(f: Factory, to: Lower): void {
  const lower = f.github.pulls.find((p) => p.number === LOWER.pr);
  if (!lower) throw new Error("下の PR がありません");
  lower.state = to === "open" ? "open" : "closed";
  lower.mergedAt = to === "merged" ? new Date().toISOString() : null;
}

async function scene(
  issue: number,
  { lower = "open", stacked = true, mode = "live" as "live" | "shadow", ...over } = {} as {
    lower?: Lower;
    stacked?: boolean;
    mode?: "live" | "shadow";
  } & Partial<World>,
) {
  const f = await Factory.create("live");
  f.github.pulls.push({
    number: LOWER.pr,
    ref: LOWER.branch,
    sha: LOWER_SHA,
    state: "open",
    draft: true,
    mergedAt: null,
  });
  moveLower(f, lower);
  await label(f, issue, GO);
  await f.settle();
  if (stacked) await putBelow(f, issue);
  const { token = "" } = await f.claim(issue, 1);
  f.mode = mode;
  const sent = withPullPorts(f, { changed: {}, stackStatus: 201, ...over });
  const workerEnv = {
    ...f.workerEnv(),
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    PROTECTED_PATHS: ".claude/",
  } as Env;
  const head = `claude/issue-${issue}`;
  const pull = { head, title: "feat(director): 足す", body: `Refs #${issue}` };
  const done = (given: Env = workerEnv) => {
    const request = new Request("https://worker.example/done", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ issue, run: 1, outcome: "pr-created", pull_request: pull }),
    });
    return handleDone(request, given, { fetch: f.github.fetch, now: () => Date.now() });
  };
  const made = () => f.github.pulls.filter((p) => p.ref === head);
  const stacks = () => sent.filter(({ route }) => route === `POST ${ROOT}/stacks`);
  const runRow = () => lastRunRow(f, issue);
  return { f, workerEnv, done, made, stacks, runRow };
}

const ANSWER = { done: true, run: 1, outcome: "pr-created", pull_request: 77 };
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

describe("積む相手のある回の /done", () => {
  it("下の層へ向けて PR を作り、下の PR とスタックにつなぎ、つないだことが台帳に残る", async () => {
    const s = await scene(5201);
    const answer = await s.done();
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ...ANSWER, issue: 5201 });
    expect(s.made()).toMatchObject([{ number: 77, base: LOWER.branch }]);
    expect(s.stacks()).toMatchObject([{ body: { pull_requests: [LOWER.pr, 77] } }]);
    expect(await s.runRow()).toMatchObject({ end: "pr-created", below: LOWER, stackLinked: true });
    await s.f.settle();
    expect(s.f.github.branchUpdates).toEqual([]);
  });

  it("つなげなくても PR の番号を返し、つなげなかったことが、次の保存の後も台帳に残る", async () => {
    const logged = quiet();
    const s = await scene(5202, { stackStatus: 403 });
    expect(await (await s.done()).json()).toEqual({ ...ANSWER, issue: 5202 });
    await s.f.settle();
    expect(await s.runRow()).toMatchObject({ stackLinked: false });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("つなげません"), {
      pr: 77,
      why: expect.objectContaining({ http_status: 403 }),
    });
  });

  it("実装の間に下の層がマージされたら、既定のブランチへ向け、つながず、受け手が draft の PR に update-branch を 1 回呼ぶ", async () => {
    const s = await scene(5203, { lower: "merged" });
    expect((await s.done()).status).toBe(200);
    expect(s.made()).toMatchObject([{ base: "main", draft: true }]);
    expect(s.stacks()).toEqual([]);
    await s.f.settle();
    expect(s.f.github.branchUpdates).toEqual([{ pr: 77, expectedHeadSha: SHA(0xabc) }]);
    expect(s.made()).toMatchObject([{ sha: SHA(0xdef), draft: true }]);
    expect(await s.runRow()).not.toHaveProperty("stackLinked");
  });

  it("マージされずに閉じていたら、下の層へ向けたまま、つながずに、つなげなかったと残す", async () => {
    quiet();
    const s = await scene(5204, { lower: "closed" });
    expect((await s.done()).status).toBe(200);
    expect(s.made()).toMatchObject([{ base: LOWER.branch }]);
    expect(s.stacks()).toEqual([]);
    expect(await s.runRow()).toMatchObject({ stackLinked: false });
  });

  it("PR を作った後に終わりを受け損ね、下の層がマージされてから呼び直しても、PR は 2 つできない", async () => {
    const s = await scene(5205);
    const { DIRECTOR } = s.workerEnv;
    const lost = {
      getByName: (name: string) =>
        new Proxy(DIRECTOR.getByName(name), {
          get: (stub, key) =>
            key === "finish" ? () => Promise.reject(new Error("届かない")) : Reflect.get(stub, key),
        }),
    } as unknown as Env["DIRECTOR"];
    await expect(s.done({ ...s.workerEnv, DIRECTOR: lost })).rejects.toThrow("届かない");
    expect(s.made()).toHaveLength(1);
    moveLower(s.f, "merged");
    expect(await (await s.done()).json()).toMatchObject({ pull_request: 77 });
    expect(s.made()).toHaveLength(1);
  });

  it("下の PR を読めなければ、PR を作らずに 502 で、終わりも受けない（呼び直せる）", async () => {
    quiet();
    const s = await scene(5206);
    const pulls = s.f.github.pulls.splice(0);
    const failed = await s.done();
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ reason: "pr-create-failed" });
    expect(s.made()).toEqual([]);
    s.f.github.pulls.push(...pulls);
    expect((await s.done()).status).toBe(200);
  });

  it("影では、PR は下の層へ向けて作るが、スタックにつながず、印も残さない", async () => {
    const s = await scene(5207, { mode: "shadow" });
    expect((await s.done()).status).toBe(200);
    expect(s.made()).toMatchObject([{ base: LOWER.branch }]);
    expect(s.stacks()).toEqual([]);
    expect(await s.runRow()).not.toHaveProperty("stackLinked");
  });
});

describe("積む相手のある回の、変えさせないファイルの確かめ", () => {
  /** foreign: 上の層でなく、ほかの PR の変更が差分に出る土台。上の層の変更は、どの土台との差分にも出る */
  const cases: [string, Lower, string][] = [
    ["下の層から切り、下の層が開いている", "open", "main"],
    ["下の層から切り、下の層がマージされた", "merged", "main"],
    ["既定のブランチから切った・取り込み、下の層が開いている", "open", LOWER_SHA],
    ["既定のブランチから切り、下の層がマージされた", "merged", LOWER_SHA],
    ["既定のブランチから切り、下の層が閉じた", "closed", LOWER_SHA],
  ];
  it.each(cases)(
    "%s: ほかの PR だけが変えていれば断らず、上の層が変えていれば断る",
    async (title, lower, foreign) => {
      quiet();
      const changed = { [LOWER_SHA]: ["src/a.ts"], main: ["src/a.ts"] };
      const s = await scene(5211 + cases.findIndex(([t]) => t === title), { lower, changed });
      changed[LOWER_SHA] = [GUARDED];
      changed.main = [GUARDED];
      const refused = await s.done();
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ reason: "protected-paths", files: [GUARDED] });
      expect(s.made()).toEqual([]);
      changed[foreign === "main" ? LOWER_SHA : "main"] = ["src/a.ts"];
      expect((await s.done()).status).toBe(200);
    },
  );

  it("片方の差分を読めなければ、読めたほうだけで断る", async () => {
    quiet();
    const s = await scene(5217, { changed: { [LOWER_SHA]: [GUARDED] } });
    expect((await s.done()).status).toBe(400);
  });
});

describe("積む相手の無い回の /done", () => {
  it("既定のブランチへ向け、つながず、取り込みも頼まず、印も残さない", async () => {
    const s = await scene(5221, { stacked: false, changed: { main: ["src/a.ts"] } });
    expect(await (await s.done()).json()).toEqual({ ...ANSWER, issue: 5221 });
    expect(s.made()).toMatchObject([{ base: "main" }]);
    expect(s.stacks()).toEqual([]);
    await s.f.settle();
    expect(s.f.github.branchUpdates).toEqual([]);
    const row = await s.runRow();
    expect(row).not.toHaveProperty("below");
    expect(row).not.toHaveProperty("stackLinked");
  });
});
