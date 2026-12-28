/**
 * 人ごとの起動の口と枠の設定（core/ports.ts）。URL・トークン・ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { backoffSeconds, MAX_FIRE_FAILURES } from "../../src/dispatch/core/dispatch.ts";
import {
  candidatePorts,
  DEFAULT_LIMITS,
  DEFAULT_REFINE_LIMITS,
  DEFAULT_PORT,
  fireRetryDelay,
  fireWaitOf,
  fireWaitPort,
  loginOfVarSuffix,
  parseLimits,
  parseRefineLimits,
  parsePortBook,
  pickPort,
  formatPort,
  parsePort,
  portAccounts,
  portOf,
  type PortKind,
  portKindOf,
  portSpent,
  portsVarName,
  type PortVars,
} from "../../src/dispatch/core/ports.ts";

const URL_A = "https://fire-a.invalid/v1/claude_code/routines/trig_a/fire";
const URL_B = "https://fire-b.invalid/v1/claude_code/routines/trig_b/fire";
const URL_C = "https://fire-c.invalid/v1/claude_code/routines/trig_c/fire";
const URL_D = "https://fire-d.invalid/v1/claude_code/routines/trig_d/fire";

const port = (url: string, token: string) => ({ url, token });
const slot = (index: number, url: string, token: string) => ({ index, port: port(url, token) });
const book = (vars: Partial<PortVars>) => parsePortBook({ people: [], ...vars });

describe("秘密の値の名前（ROUTINE_FIRE_PORTS_<ログイン名>）", () => {
  it("ログイン名は大文字にし、- は _ に替える。戻すと小文字のログイン名", () => {
    assert.equal(portsVarName("dev-a"), "ROUTINE_FIRE_PORTS_DEV_A");
    assert.equal(portsVarName("Dev9"), "ROUTINE_FIRE_PORTS_DEV9");
    assert.equal(loginOfVarSuffix("DEV_A"), "dev-a");
    assert.equal(loginOfVarSuffix("DEV9"), "dev9");
  });

  it("大文字・数字・_ の形でない・ログイン名にならない名前は null", () => {
    assert.equal(loginOfVarSuffix("dev_a"), null);
    assert.equal(loginOfVarSuffix("_DEV"), null);
    assert.equal(loginOfVarSuffix(""), null);
  });
});

describe("parsePortBook（人ごとの口の並びと既定の口の並び）", () => {
  it("何も無ければ口は無い", () => {
    assert.deepEqual(book({}), {
      book: { people: new Map(), fallback: { shared: [], kinds: {} } },
      problems: [],
    });
  });

  it("1 組だけの値・並びの値を読む。並びの順が試す順", () => {
    const { book: b, problems } = book({
      people: [
        ["DEV_A", JSON.stringify({ url: URL_A, token: "tok-a" })],
        [
          "DEV_B",
          JSON.stringify([
            { url: URL_B, token: "tok-b1" },
            { url: URL_C, token: " tok-b2 " },
          ]),
        ],
      ],
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(b.people.get("dev-a")?.shared, [slot(0, URL_A, "tok-a")]);
    assert.deepEqual(b.people.get("dev-b")?.shared, [
      slot(0, URL_B, "tok-b1"),
      slot(1, URL_C, "tok-b2"),
    ]);
  });

  it("壊れた値の人は、登録はあるが使える口が無い（既定の口にも落ちず、起動しない）。ほかの人には響かない。理由に名前も値も入れない", () => {
    const { book: b, problems } = book({
      people: [
        ["DEV_A", JSON.stringify([{ url: URL_A, token: "tok-a" }])],
        ["DEV_B", "{not json"],
        ["DEV_C", JSON.stringify([{ url: "http://plain.invalid/fire", token: "tok-c" }])],
        ["DEV_D", "[]"],
        ["dev_e", JSON.stringify([{ url: URL_A, token: "tok-e" }])],
      ],
      defaultUrl: URL_D,
      defaultToken: "tok-default",
    });
    assert.deepEqual([...b.people.keys()], ["dev-a", "dev-b", "dev-c", "dev-d"]);
    assert.deepEqual(candidatePorts("dev-a", "implement", b), ["login:dev-a"]);
    for (const who of ["dev-b", "dev-c", "dev-d"])
      assert.deepEqual(candidatePorts(who, "implement", b), [], who);
    // 名前の形が合わない値は、だれのものか分からないので、だれの登録にもしない
    assert.deepEqual(candidatePorts("dev-e", "implement", b), [DEFAULT_PORT]);
    assert.deepEqual(problems, [
      "人ごとの口の値の 2 人め（名前の順）が JSON として読めません",
      "人ごとの口の値の 2 人め（名前の順）に使える口が無いので、その人の Issue は起動しません",
      "人ごとの口の値の 3 人め（名前の順）の 1 番めの口の形が合いません",
      "人ごとの口の値の 3 人め（名前の順）に使える口が無いので、その人の Issue は起動しません",
      "人ごとの口の値の 4 人め（名前の順）に口がありません",
      "人ごとの口の値の 4 人め（名前の順）に使える口が無いので、その人の Issue は起動しません",
      "人ごとの口の値の 5 人め（名前の順）の名前の形が合いません",
    ]);
    for (const p of problems) assert.doesNotMatch(p, /dev|DEV|tok-|invalid/u);
  });

  it("形の合わない口だけを飛ばし、合う口は使う。口の番号は値の中の位置から作る", () => {
    const { book: b, problems } = book({
      people: [
        [
          "DEV_A",
          JSON.stringify([
            { url: URL_A, token: "" },
            "secret-like",
            { url: URL_B, token: "tok-a2" },
          ]),
        ],
      ],
    });
    assert.deepEqual(b.people.get("dev-a")?.shared, [slot(2, URL_B, "tok-a2")]);
    assert.deepEqual(candidatePorts("dev-a", "implement", b), ["login:dev-a#3"]);
    assert.deepEqual(portOf("login:dev-a#3", b), port(URL_B, "tok-a2"));
    assert.equal(portOf("login:dev-a", b), null);
    assert.deepEqual(problems, [
      "人ごとの口の値の 1 人め（名前の順）の 1 番めの口の形が合いません",
      "人ごとの口の値の 1 人め（名前の順）の 2 番めの口の形が合いません",
    ]);
  });

  it("1 人の口は FIRE_PORTS_PER_OWNER（既定 3）まで。超えた分は使わない", () => {
    const four = JSON.stringify([
      { url: URL_A, token: "t1" },
      { url: URL_B, token: "t2" },
      { url: URL_C, token: "t3" },
      { url: URL_D, token: "t4" },
    ]);
    const { book: b, problems } = book({ people: [["DEV_A", four]] });
    assert.equal(b.people.get("dev-a")?.shared?.length, 3);
    assert.deepEqual(problems, [
      "人ごとの口の値の 1 人め（名前の順）の 4 番めの口は、上限（3）を超えるので使いません",
    ]);
    assert.equal(
      book({ people: [["DEV_A", four]], perOwner: "2" }).book.people.get("dev-a")?.shared?.length,
      2,
    );
    const bad = book({ people: [["DEV_A", four]], perOwner: "0" });
    assert.equal(bad.book.people.get("dev-a")?.shared?.length, 3);
    assert.match(bad.problems[0] ?? "", /FIRE_PORTS_PER_OWNER が合いません/u);
  });

  it("上限は値の中の位置で切る（形の合わない口も 1 つに数え、上限の後ろの口は使わない）", () => {
    const { book: b, problems } = book({
      people: [
        [
          "DEV_A",
          JSON.stringify([
            { url: URL_A, token: "" },
            { url: URL_B, token: "t2" },
            "broken",
            { url: URL_D, token: "t4" },
          ]),
        ],
      ],
    });
    assert.deepEqual(b.people.get("dev-a")?.shared, [slot(1, URL_B, "t2")]);
    assert.deepEqual(problems, [
      "人ごとの口の値の 1 人め（名前の順）の 1 番めの口の形が合いません",
      "人ごとの口の値の 1 人め（名前の順）の 3 番めの口の形が合いません",
      "人ごとの口の値の 1 人め（名前の順）の 4 番めの口は、上限（3）を超えるので使いません",
    ]);
  });

  it("既定の口は ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN を 1 つめに、ROUTINE_FIRE_PORTS_DEFAULT を後ろに。上限は合わせて数える", () => {
    const { book: b, problems } = book({
      defaultUrl: URL_A,
      defaultToken: "tok-1",
      defaultList: JSON.stringify([
        { url: URL_B, token: "tok-2" },
        { url: URL_C, token: "tok-3" },
        { url: URL_D, token: "tok-4" },
      ]),
    });
    assert.deepEqual(b.fallback.shared, [
      slot(0, URL_A, "tok-1"),
      slot(1, URL_B, "tok-2"),
      slot(2, URL_C, "tok-3"),
    ]);
    assert.deepEqual(problems, [
      "ROUTINE_FIRE_PORTS_DEFAULTの 3 番めの口は、上限（3）を超えるので使いません",
    ]);
    assert.deepEqual(
      book({ defaultUrl: URL_A }).book.fallback.shared,
      [],
      "トークンが無ければ 1 つめは無い",
    );
    // ROUTINE_FIRE_URL が無くても、控えの番号は値の中の位置から（default#2 から）
    const noUrl = book({ defaultList: JSON.stringify([{ url: URL_B, token: "tok-2" }]) }).book;
    assert.deepEqual(candidatePorts(null, "implement", noUrl), ["default#2"]);
  });

  it("#125 の ROUTINE_FIRE_PORTS は読まず、置かれていれば知らせる", () => {
    assert.deepEqual(book({ legacy: true }).problems, [
      "ROUTINE_FIRE_PORTS は読みません（人ごとの ROUTINE_FIRE_PORTS_<ログイン名> に分けてください）",
    ]);
  });
});

describe("口の値の repository（リポジトリごとの口）", () => {
  const MIXED = JSON.stringify([
    { url: URL_A, token: "t1" },
    { url: URL_B, token: "t2", repository: "Owner/Two" },
    { url: URL_C, token: "t3", repository: "owner/one" },
  ]);
  const one = { repository: "owner/one" };
  const two = { repository: "owner/two", registry: true };

  it("環境変数のリポジトリは、書いていない口と自分の名前の口を使う（今ある値はそのまま動く）", () => {
    const { book: b, problems } = book({ people: [["DEV_A", MIXED]], scope: one });
    assert.deepEqual(problems, []);
    assert.deepEqual(candidatePorts("dev-a", "implement", b), ["login:dev-a", "login:dev-a#3"]);
    assert.deepEqual(
      book({ people: [["DEV_A", MIXED]] }).book.people.get("dev-a")?.shared,
      [slot(0, URL_A, "t1")],
      "scope を渡さない呼び手",
    );
  });

  it("台帳のリポジトリは、その名前を書いた口だけを使う（大文字と小文字は分けない。口の番号は値の中の位置）", () => {
    const { book: b, problems } = book({
      people: [["DEV_A", MIXED]],
      defaultUrl: URL_D,
      defaultToken: "t0",
      defaultList: JSON.stringify([{ url: URL_A, token: "t5", repository: "owner/two" }]),
      scope: two,
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(candidatePorts("dev-a", "implement", b), ["login:dev-a#2"]);
    assert.deepEqual(portOf("login:dev-a#2", b), port(URL_B, "t2"));
    assert.deepEqual(
      candidatePorts(null, "implement", b),
      ["default#2"],
      "ROUTINE_FIRE_URL は使わない",
    );
  });

  it("そのリポジトリの口を書いていない人は、既定の口に移らず、口が無い（設定の誤りとしては出さない）", () => {
    const { book: b, problems } = book({
      people: [["DEV_A", MIXED]],
      defaultList: JSON.stringify([{ url: URL_D, token: "t0", repository: "owner/three" }]),
      scope: { repository: "owner/three", registry: true },
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(candidatePorts("dev-a", "implement", b), []);
    assert.deepEqual(candidatePorts("dev-z", "implement", b), ["default#2"]);
  });

  it("上限は、そのリポジトリで使う口の数で切る", () => {
    const raw = JSON.stringify([
      { url: URL_A, token: "t1" },
      { url: URL_B, token: "t2", repository: "owner/two" },
      { url: URL_C, token: "t3", repository: "owner/two" },
    ]);
    const read = book({ people: [["DEV_A", raw]], perOwner: "1", scope: two });
    assert.deepEqual(candidatePorts("dev-a", "implement", read.book), ["login:dev-a#2"]);
    assert.deepEqual(read.problems, [
      "人ごとの口の値の 1 人め（名前の順）の 3 番めの口は、上限（1）を超えるので使いません",
    ]);
  });

  it("台帳のリポジトリの既定の口は、使わない ROUTINE_FIRE_URL の分を上限に数えない", () => {
    const defaultList = JSON.stringify([
      { url: URL_A, token: "t1", repository: "owner/two" },
      { url: URL_B, token: "t2", repository: "owner/two" },
    ]);
    const registry = book({ defaultList, perOwner: "2", scope: two });
    assert.deepEqual(registry.problems, []);
    assert.deepEqual(candidatePorts(null, "implement", registry.book), ["default#2", "default#3"]);
    const own = book({ defaultList, perOwner: "2", scope: { repository: "owner/two" } });
    assert.deepEqual(candidatePorts(null, "implement", own.book), ["default#2"]);
  });

  it("形の合わない repository の口は、どのリポジトリでも使わず、名前を出さずに知らせる", () => {
    const raw = JSON.stringify([
      { url: URL_A, token: "t1", repository: "no-slash" },
      { url: URL_B, token: "t2", repository: 7 },
    ]);
    for (const scope of [one, two]) {
      const read = book({ people: [["DEV_A", raw]], scope });
      assert.deepEqual(candidatePorts("dev-a", "implement", read.book), []);
      assert.deepEqual(read.problems.slice(0, 2), [
        "人ごとの口の値の 1 人め（名前の順）の 1 番めの口のリポジトリの名前の形が合いません",
        "人ごとの口の値の 1 人め（名前の順）の 2 番めの口のリポジトリの名前の形が合いません",
      ]);
    }
  });
});

describe("candidatePorts・portOf（試す口の並びと、口の名前から URL とトークンを引く）", () => {
  const { book: b } = book({
    people: [
      [
        "DEV_A",
        JSON.stringify([
          { url: URL_A, token: "tok-a1" },
          { url: URL_B, token: "tok-a2" },
        ]),
      ],
    ],
    defaultUrl: URL_C,
    defaultToken: "tok-default",
    defaultList: JSON.stringify([{ url: URL_D, token: "tok-default2" }]),
  });

  it("登録のある人はその人の口だけ（既定の口には移らない）。無い人・分からないときは既定の口の並び", () => {
    assert.deepEqual(candidatePorts("Dev-A", "implement", b), ["login:dev-a", "login:dev-a#2"]);
    assert.deepEqual(candidatePorts("dev-b", "implement", b), ["default", "default#2"]);
    assert.deepEqual(candidatePorts(null, "implement", b), ["default", "default#2"]);
    assert.deepEqual(
      candidatePorts("dev-b", "implement", {
        people: b.people,
        fallback: { shared: [], kinds: {} },
      }),
      [],
    );
  });

  it("口の名前から URL とトークンを引く（無い口は null）", () => {
    assert.equal(formatPort({ owner: "Dev-A", kind: null, index: 1 }), "login:dev-a#2");
    assert.equal(formatPort({ owner: null, kind: null, index: 0 }), "default");
    assert.deepEqual(parsePort("login:dev-a#2"), { owner: "dev-a", kind: null, index: 1 });
    assert.deepEqual(parsePort("default"), { owner: null, kind: null, index: 0 });
    assert.equal(parsePort("login:dev-a#1"), null, "1 つめは # を付けない");
    assert.equal(formatPort({ owner: "dev-a", kind: "refine", index: 0 }), "login:dev-a/refine");
    assert.equal(formatPort({ owner: null, kind: "implement", index: 1 }), "default/implement#2");
    assert.deepEqual(parsePort("login:dev-a/refine#2"), {
      owner: "dev-a",
      kind: "refine",
      index: 1,
    });
    assert.equal(parsePort("login:dev-a/refine#1"), null);
    assert.equal(parsePort("login:dev-a/other"), null);
    assert.deepEqual(portOf("login:dev-a", b), port(URL_A, "tok-a1"));
    assert.deepEqual(portOf("login:dev-a#2", b), port(URL_B, "tok-a2"));
    assert.deepEqual(portOf(DEFAULT_PORT, b), port(URL_C, "tok-default"));
    assert.deepEqual(portOf("default#2", b), port(URL_D, "tok-default2"));
    assert.equal(portOf("login:dev-a#3", b), null);
    assert.equal(portOf("login:dev-a#1", b), null);
    assert.equal(portOf("login:dev-b", b), null);
    assert.equal(portOf("other", b), null);
  });
});

describe("pickPort・portSpent・fireRetryDelay（次の口に移る）", () => {
  const ports = ["login:dev-a", "login:dev-a#2", "login:dev-a#3"];
  const T = 1_000_000;

  it("使い切っていない・待っていない最初の口を選ぶ", () => {
    assert.deepEqual(pickPort(ports, new Set(), new Map()), { kind: "go", port: "login:dev-a" });
    assert.deepEqual(pickPort(ports, new Set(["login:dev-a"]), new Map()), {
      kind: "go",
      port: "login:dev-a#2",
    });
    assert.deepEqual(pickPort(ports, new Set(), new Map([["login:dev-a", T]])), {
      kind: "go",
      port: "login:dev-a#2",
    });
  });

  it("どれも待っていれば、いちばん早く空く時刻まで待つ。どれも使い切っていれば none", () => {
    const limited = new Map([
      ["login:dev-a", T + 5000],
      ["login:dev-a#2", T + 2000],
      ["login:dev-a#3", T + 9000],
    ]);
    assert.deepEqual(pickPort(ports, new Set(), limited), { kind: "wait", until: T + 2000 });
    assert.deepEqual(pickPort(ports, new Set(["login:dev-a#2"]), limited), {
      kind: "wait",
      until: T + 5000,
    });
    assert.deepEqual(pickPort(ports, new Set(ports), new Map()), { kind: "none" });
    assert.deepEqual(pickPort([], new Set(), new Map()), { kind: "none" });
  });

  it("やり直しても無駄な答えはすぐ、5xx・通信の失敗は MAX_FIRE_FAILURES 回で、その口を使い切る", () => {
    assert.equal(portSpent(false, 1), true);
    assert.equal(portSpent(true, MAX_FIRE_FAILURES - 1), false);
    assert.equal(portSpent(true, MAX_FIRE_FAILURES), true);
  });

  it("同じ口なら失敗の数で間を空け、別の口ならすぐ、待つなら空く時刻まで、無ければやり直さない", () => {
    const error = { kind: "error" as const, retryable: true };
    const go = (p: string) => ({ kind: "go" as const, port: p });
    assert.equal(fireRetryDelay(error, go("login:dev-a"), "login:dev-a", 2, T), backoffSeconds(2));
    assert.equal(fireRetryDelay(error, go("login:dev-a#2"), "login:dev-a", 5, T), 0);
    assert.equal(fireRetryDelay(error, { kind: "wait", until: T + 1500 }, "login:dev-a", 5, T), 2);
    assert.equal(fireRetryDelay(error, { kind: "none" }, "login:dev-a", 5, T), null);
    const limited = { kind: "rate-limited" as const, delaySeconds: 120 };
    assert.equal(fireRetryDelay(limited, go("login:dev-a#2"), "login:dev-a", 0, T), 0);
    assert.equal(
      fireRetryDelay(limited, { kind: "wait", until: T + 30_000 }, "login:dev-a", 0, T),
      30,
    );
  });

  it("口を知らない結果は今までどおり（429 は Retry-After、失敗は MAX_FIRE_FAILURES 回であきらめる）", () => {
    assert.equal(fireRetryDelay({ kind: "rate-limited", delaySeconds: 90 }, null, null, 0, T), 90);
    assert.equal(
      fireRetryDelay({ kind: "error", retryable: true }, null, null, 1, T),
      backoffSeconds(1),
    );
    assert.equal(
      fireRetryDelay({ kind: "error", retryable: true }, null, null, MAX_FIRE_FAILURES, T),
      null,
    );
    assert.equal(fireRetryDelay({ kind: "error", retryable: false }, null, null, 1, T), null);
  });
});

describe("parseLimits（枠の設定）", () => {
  it("無ければ、人ごとに 3・全体は上限無し", () => {
    assert.deepEqual(parseLimits({}), { limits: DEFAULT_LIMITS, problems: [] });
    assert.deepEqual(DEFAULT_LIMITS, { perOwner: 3, total: null });
  });

  it("1 以上の整数だけを使い、合わない値は既定にする", () => {
    assert.deepEqual(parseLimits({ WIP_LIMIT_PER_OWNER: "2", WIP_LIMIT_TOTAL: " 3 " }).limits, {
      perOwner: 2,
      total: 3,
    });
    const bad = parseLimits({ WIP_LIMIT_PER_OWNER: "0", WIP_LIMIT_TOTAL: "-1" });
    assert.deepEqual(bad.limits, DEFAULT_LIMITS);
    assert.equal(bad.problems.length, 2);
  });

  it("リファインメントの枠は、列ごとに読む。無ければ優先度 1・自動の範囲 2 で、合わない値はその列だけ既定", () => {
    assert.deepEqual(DEFAULT_REFINE_LIMITS, { priority: 1, scope: 2 });
    assert.deepEqual(parseRefineLimits({ priority: undefined, scope: undefined }), {
      limits: DEFAULT_REFINE_LIMITS,
      problems: [],
    });
    const read = parseRefineLimits({ priority: " 5 ", scope: "0" });
    assert.deepEqual(read.limits, { priority: 5, scope: 2 });
    assert.deepEqual(read.problems, ["WIP_LIMIT_REFINE_SCOPE_PER_OWNER が合いません"]);
  });
});

describe("口の種類（refine・implement。Issue #129）", () => {
  const split = (v: unknown) => JSON.stringify(v);

  it("仕事の種類: 小さい Issue の口は実装だけ。直しは小さい Issue でも直しの口、起こし直しと見直しは実装の口", () => {
    const kinds = (small: boolean) =>
      (["refine", "implement", "fix", "rereview", "reassess"] as const).map((job) =>
        portKindOf(job, small),
      );
    assert.deepEqual(kinds(false), ["refine", "implement", "fix", "implement", "implement"]);
    assert.deepEqual(kinds(true), ["refine", "implement-small", "fix", "implement", "implement"]);
  });

  it("小さい Issue の実装と直しは、その口の後に、実装の口とフォールバックを試す。無ければ実装の口から", () => {
    const tried = (kinds: readonly (PortKind | null)[], job: "implement" | "fix") => {
      const ports = kinds.map((kind, i) => ({ kind, slot: 0, url: URL_A, token: `tok-${i}` }));
      const { book: b, problems } = book({ stored: [{ login: "dev-a", ports, broken: 0 }] });
      assert.deepEqual(problems, []);
      return candidatePorts("dev-a", job, b, true);
    };
    const all = [null, "refine", "implement", "implement-small", "fix"] as const;
    assert.deepEqual(tried(all, "implement"), [
      "login:dev-a/implement-small",
      "login:dev-a/implement",
      "login:dev-a",
    ]);
    assert.deepEqual(tried(all, "fix"), [
      "login:dev-a/fix",
      "login:dev-a/implement",
      "login:dev-a",
    ]);
    assert.deepEqual(tried(["implement"], "implement"), ["login:dev-a/implement"]);
    assert.deepEqual(tried(["implement"], "fix"), ["login:dev-a/implement"]);
    assert.deepEqual(parsePort("login:dev-a/implement-small#2"), {
      owner: "dev-a",
      kind: "implement-small",
      index: 1,
    });
  });

  it("直しの口が使えなくても、実装の口があれば、起動しないとは知らせない", () => {
    const broken = { url: "http://insecure.invalid", token: "t" };
    const read = (value: object) =>
      book({ people: [["DEV_A", split(value)]] }).problems.filter((p) =>
        p.includes("起動しません"),
      );
    assert.deepEqual(read({ fix: [broken], implement: [{ url: URL_A, token: "t" }] }), []);
    assert.equal(read({ fix: [broken], refine: [{ url: URL_A, token: "t" }] }).length, 1);
  });

  it("種類ごとの並びを読み、仕事の種類の口を試す。口の名前に種類を付ける（1 つめに番号を付けない）", () => {
    const { book: b, problems } = book({
      people: [
        [
          "DEV_A",
          split({
            refine: [{ url: URL_A, token: "tok-r" }],
            implement: [
              { url: URL_B, token: "tok-i1" },
              { url: URL_C, token: "tok-i2" },
            ],
          }),
        ],
      ],
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(candidatePorts("dev-a", "refine", b), ["login:dev-a/refine"]);
    for (const job of ["implement", "fix", "rereview"] as const) {
      assert.deepEqual(
        candidatePorts("dev-a", job, b),
        ["login:dev-a/implement", "login:dev-a/implement#2"],
        job,
      );
    }
    assert.deepEqual(portOf("login:dev-a/refine", b), port(URL_A, "tok-r"));
    assert.deepEqual(portOf("login:dev-a/implement#2", b), port(URL_C, "tok-i2"));
    assert.equal(portOf("login:dev-a", b), null, "種類を分けない口は無い");
  });

  it("種類を書かない値（#128 の形）は、どの仕事にも同じ口を使う", () => {
    const { book: b } = book({
      people: [
        [
          "DEV_A",
          split([
            { url: URL_A, token: "t1" },
            { url: URL_B, token: "t2" },
          ]),
        ],
      ],
    });
    for (const job of ["refine", "implement", "fix", "rereview"] as const) {
      assert.deepEqual(candidatePorts("dev-a", job, b), ["login:dev-a", "login:dev-a#2"], job);
    }
  });

  it("片方の種類だけを書いた人の、書いていない種類の仕事は、口が無い（既定の口にも落とさず、人の番にする）", () => {
    const { book: b, problems } = book({
      people: [["DEV_A", split({ refine: { url: URL_A, token: "tok-r" } })]],
      defaultUrl: URL_D,
      defaultToken: "tok-default",
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(candidatePorts("dev-a", "refine", b), ["login:dev-a/refine"]);
    assert.deepEqual(candidatePorts("dev-a", "implement", b), []);
    assert.deepEqual(candidatePorts("dev-a", "fix", b), []);
    // 登録の無い人は既定の口
    assert.deepEqual(candidatePorts("dev-b", "implement", b), [DEFAULT_PORT]);
  });

  it("上限は種類ごとに数える。書いた種類に使える口が無ければ、その種類の仕事は起動しない", () => {
    const four = [1, 2, 3, 4].map((n) => ({ url: URL_A, token: `t${n}` }));
    const { book: b, problems } = book({
      people: [
        ["DEV_A", split({ refine: four, implement: [{ url: "http://x.invalid", token: "t" }] })],
      ],
    });
    assert.equal(b.people.get("dev-a")?.kinds.refine?.length, 3);
    assert.deepEqual(candidatePorts("dev-a", "implement", b), []);
    assert.deepEqual(problems, [
      "人ごとの口の値の 1 人め（名前の順）の refine の 4 番めの口は、上限（3）を超えるので使いません",
      "人ごとの口の値の 1 人め（名前の順）の implement の 1 番めの口の形が合いません",
      "人ごとの口の値の 1 人め（名前の順）の implement に使える口が無いので、その人の implement の仕事は起動しません",
    ]);
  });

  it("種類でない鍵があるオブジェクトは、1 組だけの口として読む（形が合わなければ使える口が無い）", () => {
    const { book: b, problems } = book({
      people: [["DEV_A", split({ refine: [{ url: URL_A, token: "t" }], other: [] })]],
    });
    assert.deepEqual(candidatePorts("dev-a", "refine", b), []);
    assert.deepEqual(problems, [
      "人ごとの口の値の 1 人め（名前の順）の 1 番めの口の形が合いません",
      "人ごとの口の値の 1 人め（名前の順）に使える口が無いので、その人の Issue は起動しません",
    ]);
  });

  it("既定の口も種類で分けられる。書いた種類はその並びの後に、書いていない種類は初めから、ROUTINE_FIRE_URL", () => {
    const { book: b } = book({
      defaultUrl: URL_A,
      defaultToken: "tok-1",
      defaultList: split({
        refine: [
          { url: URL_B, token: "tok-r1" },
          { url: URL_C, token: "tok-r2" },
        ],
      }),
    });
    assert.deepEqual(candidatePorts(null, "refine", b), [
      "default/refine",
      "default/refine#2",
      "default",
    ]);
    assert.deepEqual(candidatePorts("dev-b", "implement", b), ["default"]);
    assert.deepEqual(portOf("default/refine#2", b), port(URL_C, "tok-r2"));
    assert.deepEqual(portOf("default", b), port(URL_A, "tok-1"));
  });
});

describe("口のアカウントの名前（account。Issue #306）", () => {
  it("メールアドレスも名前になり、大文字と小文字・前後の空白の違いは同じアカウントにする（環境の値・登録した口）", () => {
    const names = ["Me+1@Example.com", " me+1@example.com ", "Main"];
    const ports = [URL_A, URL_B, URL_C].map((url, i) => ({
      url,
      token: `token-${i}`,
      account: names[i],
    }));
    const expected = ["me+1@example.com", "me+1@example.com", "main"];
    const fromEnv = book({ people: [["DEV_A", JSON.stringify(ports)]] });
    assert.deepEqual(fromEnv.problems, []);
    assert.deepEqual([...portAccounts(fromEnv.book).values()], expected);

    const stored = ports.map(({ account, ...rest }, i) => ({
      ...rest,
      kind: null,
      slot: i,
      label: account ?? "",
    }));
    const fromD1 = book({ stored: [{ login: "dev-a", ports: stored, broken: 0 }] });
    assert.deepEqual(fromD1.problems, []);
    assert.deepEqual([...portAccounts(fromD1.book).values()], expected);
  });

  it("正しい名前は口に持たせ、口の名前 → アカウントの名前の引きを作る（人の口・既定の口・種類ごとの並び）", () => {
    const { book: b, problems } = book({
      people: [
        [
          "DEV_A",
          JSON.stringify([
            { url: URL_A, token: "token-a", account: "a1" },
            { url: URL_B, token: "token-b", account: "a2" },
            { url: URL_C, token: "token-c" },
          ]),
        ],
        ["DEV_B", JSON.stringify({ refine: { url: URL_D, token: "token-d", account: "b_1-x" } })],
      ],
      defaultUrl: URL_A,
      defaultToken: "token-0",
      defaultList: JSON.stringify([{ url: URL_B, token: "token-1", account: "a1" }]),
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(b.people.get("dev-a")?.shared, [
      { index: 0, port: port(URL_A, "token-a"), account: "a1" },
      { index: 1, port: port(URL_B, "token-b"), account: "a2" },
      slot(2, URL_C, "token-c"),
    ]);
    assert.deepEqual(
      portAccounts(b),
      new Map([
        ["login:dev-a", "a1"],
        ["login:dev-a#2", "a2"],
        ["login:dev-b/refine", "b_1-x"],
        ["default#2", "a1"],
      ]),
    );
    // 引きの口の名前は、試す口の並び（candidatePorts）と同じ形
    assert.deepEqual(candidatePorts("dev-b", "refine", b), ["login:dev-b/refine"]);
    assert.deepEqual(candidatePorts("dev-z", "implement", b), ["default", "default#2"]);
  });

  it("形の合わない名前は「名前無し」にし（口は使う）、理由を残す。理由に名前・URL・トークンを入れない", () => {
    const bad = ["", "-a", "a b", "x".repeat(33), "あ", 12, null, true];
    const { book: b, problems } = book({
      people: [
        [
          "DEV_A",
          JSON.stringify(bad.map((account, i) => ({ url: URL_A, token: `token-${i}`, account }))),
        ],
      ],
      perOwner: "9",
    });
    assert.equal(b.people.get("dev-a")?.shared?.length, bad.length);
    assert.ok(b.people.get("dev-a")?.shared?.every((s) => !("account" in s)));
    assert.deepEqual(portAccounts(b), new Map());
    assert.equal(problems.length, bad.length);
    assert.match(problems[0] ?? "", /1 番めの口の、Claude のアカウントの形が合いません/u);
    for (const problem of problems) {
      for (const secret of ["dev-a", "fire-a", "token", "a b", "-a"]) {
        assert.ok(!problem.includes(secret), `${problem} に ${secret} が無い`);
      }
    }
  });

  it("account が無ければ名前無し（今の登録のまま。引きは空）", () => {
    const { book: b, problems } = book({
      people: [["DEV_A", JSON.stringify({ url: URL_A, token: "token-a" })]],
      defaultUrl: URL_B,
      defaultToken: "token-0",
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(b.people.get("dev-a")?.shared, [slot(0, URL_A, "token-a")]);
    assert.deepEqual(portAccounts(b), new Map());
  });
});

describe("上限（429）の待ちの見え方（Issue #201）", () => {
  it("待たせた口: 使い切っていない口が 1 つだけならその名前、2 つ以上・0 なら null", () => {
    assert.equal(fireWaitPort(["default"], new Set()), "default");
    assert.equal(
      fireWaitPort(["login:dev-a", "login:dev-a#2"], new Set(["login:dev-a"])),
      "login:dev-a#2",
    );
    assert.equal(fireWaitPort(["login:dev-a", "login:dev-a#2"], new Set()), null);
    assert.equal(fireWaitPort([], new Set()), null);
  });

  it("印が立ち、借りの終わりが今より後のときだけ fireWait を返す", () => {
    const now = 1_000_000;
    assert.deepEqual(fireWaitOf({ rateLimited: true, leaseUntil: now + 1, port: "default" }, now), {
      until: now + 1,
      port: "default",
    });
    assert.deepEqual(fireWaitOf({ rateLimited: true, leaseUntil: now + 5, port: null }, now), {
      until: now + 5,
      port: null,
    });
    // 起動中の借り（印が無い）・時刻が過ぎた・借りが無い
    assert.equal(fireWaitOf({ rateLimited: false, leaseUntil: now + 1, port: null }, now), null);
    assert.equal(fireWaitOf({ rateLimited: true, leaseUntil: now, port: "default" }, now), null);
    assert.equal(fireWaitOf({ rateLimited: true, leaseUntil: null, port: null }, now), null);
  });
});
