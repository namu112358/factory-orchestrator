/**
 * OTel の細かい記録を Axiom へ流すときの決め方。値はすべて作り物（本物のホスト名・データセット・トークンではない）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { axiomConfigOf, axiomTarget } from "../../src/dispatch/core/axiom-target.ts";
import {
  AXIOM_ATTEMPTS,
  AXIOM_CHUNK_BYTES,
  AXIOM_DEADLINE_MS,
  AXIOM_TIMEOUT_MS,
  axiomDelta,
  axiomRetryDelayMs,
  axiomVerdict,
  axiomView,
  recordCount,
  sessionIdsByResource,
  splitOtlp,
  withFactory,
  withRepository,
} from "../../src/telemetry/core/axiom.ts";

const VARS = {
  AXIOM_DOMAIN: "axiom.invalid",
  AXIOM_TOKEN: "test-axiom-token",
  AXIOM_DATASET_LOGS: "test-logs",
  AXIOM_DATASET_TRACES: "test-traces",
  AXIOM_DATASET_METRICS: "test-metrics",
};

const str = (key: string, v: string) => ({ key, value: { stringValue: v } });

const rec = (session: string | null, extra = "") => ({
  body: { stringValue: `x${extra}` },
  attributes: session === null ? [] : [str("session.id", session)],
});

function logs(resources: { attrs: unknown[]; records: ReturnType<typeof rec>[] }[]) {
  return {
    resourceLogs: resources.map((r) => ({
      resource: { attributes: r.attrs },
      scopeLogs: [{ scope: { name: "scope" }, logRecords: r.records }],
    })),
  };
}

describe("axiomConfigOf", () => {
  it("5 つがそろえば設定にする（前後の空白は除く）", () => {
    assert.deepEqual(axiomConfigOf({ ...VARS, AXIOM_DOMAIN: " axiom.invalid " }), {
      domain: "axiom.invalid",
      token: "test-axiom-token",
      datasets: { logs: "test-logs", traces: "test-traces", metrics: "test-metrics" },
    });
  });

  it("1 つでも無い・空・文字列でないなら null", () => {
    for (const key of Object.keys(VARS)) {
      assert.equal(axiomConfigOf({ ...VARS, [key]: undefined }), null, key);
      assert.equal(axiomConfigOf({ ...VARS, [key]: "  " }), null, key);
      assert.equal(axiomConfigOf({ ...VARS, [key]: 1 }), null, key);
    }
  });

  it("ドメインにスキーム・パス・空白が混じれば null", () => {
    for (const domain of [
      "https://axiom.invalid",
      "axiom.invalid/v1",
      "a b.invalid",
      "-a.invalid",
    ]) {
      assert.equal(axiomConfigOf({ ...VARS, AXIOM_DOMAIN: domain }), null, domain);
    }
    assert.ok(axiomConfigOf({ ...VARS, AXIOM_DOMAIN: "localhost:8787" }));
  });
});

describe("axiomTarget", () => {
  const config = axiomConfigOf(VARS)!;
  it("ログとトレースは x-axiom-dataset、メトリクスは x-axiom-metrics-dataset", () => {
    assert.deepEqual(axiomTarget(config, "logs"), {
      url: "https://axiom.invalid/v1/logs",
      headers: {
        authorization: "Bearer test-axiom-token",
        "content-type": "application/json",
        "x-axiom-dataset": "test-logs",
      },
    });
    assert.equal(axiomTarget(config, "traces").url, "https://axiom.invalid/v1/traces");
    assert.equal(axiomTarget(config, "traces").headers["x-axiom-dataset"], "test-traces");
    const metrics = axiomTarget(config, "metrics");
    assert.equal(metrics.url, "https://axiom.invalid/v1/metrics");
    assert.equal(metrics.headers["x-axiom-metrics-dataset"], "test-metrics");
    assert.equal(metrics.headers["x-axiom-dataset"], undefined);
  });
});

describe("Issue と回の足し方", () => {
  it("resource ごとに、resource、次に記録の session.id・ccr.session.id を集める。factory.* のある resource は空", () => {
    const input = logs([
      { attrs: [str("ccr.session.id", "ccr-1")], records: [rec("s-1"), rec("s-1"), rec("s-2")] },
      { attrs: [str("factory.issue", "7")], records: [rec("s-3")] },
      { attrs: [], records: [rec(null)] },
    ]);
    assert.deepEqual(sessionIdsByResource("logs", input), [["ccr-1", "s-1", "s-2"], [], []]);
  });

  it("scope が 2 つ以上あれば、並びの順にどれからも集める。object でない scope と記録は飛ばす", () => {
    const input = {
      resourceLogs: [
        {
          resource: { attributes: [str("ccr.session.id", "ccr-1")] },
          scopeLogs: [
            { logRecords: [rec("s-2"), null, "x", [rec("s-in-array")], rec("s-1")] },
            null,
            "x",
            [{ logRecords: [rec("s-in-array")] }],
            { logRecords: "x" },
            { logRecords: [rec("s-1"), rec("s-3")] },
          ],
        },
      ],
    };
    assert.deepEqual(sessionIdsByResource("logs", input), [["ccr-1", "s-2", "s-1", "s-3"]]);
  });

  it("メトリクスは点の属性から集める", () => {
    const input = {
      resourceMetrics: [
        {
          resource: { attributes: [] },
          scopeMetrics: [
            {
              metrics: [
                { name: "m", sum: { dataPoints: [{ attributes: [str("session.id", "s-9")] }] } },
              ],
            },
          ],
        },
      ],
    };
    assert.deepEqual(sessionIdsByResource("metrics", input), [["s-9"]]);
  });

  it("ID は intValue も文字列で読み、空の stringValue は飛ばして、後ろの同じキーの値を読む", () => {
    const id = (value: unknown) => ({ key: "session.id", value });
    const idsOf = (...attributes: unknown[]) =>
      sessionIdsByResource("logs", logs([{ attrs: attributes, records: [] }]));
    assert.deepEqual(idsOf(id({ intValue: 12 })), [["12"]]);
    assert.deepEqual(idsOf(id({ intValue: "34" })), [["34"]]);
    assert.deepEqual(idsOf(id({ stringValue: "" })), [[]]);
    assert.deepEqual(idsOf(id({ stringValue: "" }), id({ stringValue: "s-1" })), [["s-1"]]);
  });

  it("分かった回が 1 つなら resource に文字列で足す。元は変えない", () => {
    const input = logs([{ attrs: [str("service.name", "claude-code")], records: [rec("s-1")] }]);
    const before = JSON.stringify(input);
    const { body, added } = withFactory("logs", input, (id) =>
      id === "s-1" ? { issue: 320, run: 3 } : null,
    );
    assert.equal(added, 1);
    assert.equal(JSON.stringify(input), before);
    assert.deepEqual((body as ReturnType<typeof logs>).resourceLogs[0].resource.attributes, [
      str("service.name", "claude-code"),
      str("factory.issue", "320"),
      str("factory.round", "3"),
    ]);
  });

  it("既に factory.* がある・分からない・違う回が混じるときは足さない", () => {
    const input = logs([
      { attrs: [str("factory.round", "1")], records: [rec("s-1")] },
      { attrs: [], records: [rec("s-unknown")] },
      { attrs: [], records: [rec("s-1"), rec("s-2")] },
    ]);
    const runs: Record<string, { issue: number; run: number }> = {
      "s-1": { issue: 1, run: 1 },
      "s-2": { issue: 2, run: 1 },
    };
    const { body, added } = withFactory("logs", input, (id) => runs[id] ?? null);
    assert.equal(added, 0);
    assert.deepEqual(body, input);
  });

  it("同じ回を指す 2 つのセッションの ID（session.id と ccr.session.id）は足す", () => {
    const input = logs([{ attrs: [str("ccr.session.id", "c-1")], records: [rec("s-1")] }]);
    const { added } = withFactory("logs", input, () => ({ issue: 5, run: 2 }));
    assert.equal(added, 1);
  });
});

describe("リポジトリの足し方", () => {
  it("どの resource にも足す（セッションの分からない resource にも）。元は変えない", () => {
    const input = logs([
      { attrs: [str("service.name", "claude-code")], records: [rec("s-1")] },
      { attrs: [], records: [rec(null)] },
    ]);
    const before = JSON.stringify(input);
    const body = withRepository("logs", input, "test-owner/test-repo") as ReturnType<typeof logs>;
    assert.equal(JSON.stringify(input), before);
    assert.deepEqual(
      body.resourceLogs.map((r) => r.resource.attributes),
      [
        [str("service.name", "claude-code"), str("factory.repository", "test-owner/test-repo")],
        [str("factory.repository", "test-owner/test-repo")],
      ],
    );
  });

  it("resource の無い入れ物にも足す（メトリクス）", () => {
    const input = { resourceMetrics: [{ scopeMetrics: [] }] };
    assert.deepEqual(withRepository("metrics", input, "test-owner/test-repo"), {
      resourceMetrics: [
        {
          scopeMetrics: [],
          resource: { attributes: [str("factory.repository", "test-owner/test-repo")] },
        },
      ],
    });
  });

  it("空の値と、既に付いている resource には足さない", () => {
    const input = logs([
      { attrs: [str("factory.repository", "other-owner/other-repo")], records: [rec("s-1")] },
    ]);
    assert.deepEqual(withRepository("logs", input, "test-owner/test-repo"), input);
    const bare = logs([{ attrs: [], records: [rec("s-1")] }]);
    assert.equal(withRepository("logs", bare, ""), bare);
  });
});

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;

describe("splitOtlp", () => {
  const big = (n: number, size: number) =>
    logs([
      {
        attrs: [str("service.name", "claude-code")],
        records: Array.from({ length: n }, (_, i) => rec("s-1", `${i}-${"y".repeat(size)}`)),
      },
      { attrs: [str("service.name", "other")], records: [rec("s-2", "z".repeat(size))] },
    ]);

  it("上限に収まれば、元のまま 1 件", () => {
    const input = big(3, 10);
    const { chunks, tooLarge } = splitOtlp("logs", input, 10_000);
    assert.equal(tooLarge, 0);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0], input);
  });

  it("超えれば、記録の件数で分け、どの件も上限以下、合わせると元の記録がすべて順に入る", () => {
    const input = big(40, 500);
    const max = 5_000;
    assert.ok(bytes(input) > max);
    const { chunks, tooLarge } = splitOtlp("logs", input, max);
    assert.equal(tooLarge, 0);
    assert.ok(chunks.length > 1);
    for (const c of chunks) assert.ok(bytes(c) <= max, `${bytes(c)} <= ${max}`);
    assert.equal(
      chunks.reduce((n, c) => n + recordCount("logs", c), 0),
      recordCount("logs", input),
    );
    const bodies = chunks.flatMap((c) =>
      (c as ReturnType<typeof logs>).resourceLogs.flatMap((r) =>
        r.scopeLogs.flatMap((s) => s.logRecords.map((x) => x.body.stringValue)),
      ),
    );
    const original = input.resourceLogs.flatMap((r) =>
      r.scopeLogs.flatMap((s) => s.logRecords.map((x) => x.body.stringValue)),
    );
    assert.deepEqual(bodies, original);
    // resource・scope の形は保つ
    const last = chunks.at(-1) as ReturnType<typeof logs>;
    assert.deepEqual(last.resourceLogs.at(-1)!.resource, input.resourceLogs[1].resource);
    assert.deepEqual(last.resourceLogs.at(-1)!.scopeLogs[0].scope, { name: "scope" });
  });

  it("日本語を含んでも、バイトで数えて上限以下", () => {
    const input = logs([
      {
        attrs: [],
        records: Array.from({ length: 30 }, (_, i) => rec("s", `${i}あいうえお`.repeat(40))),
      },
    ]);
    const { chunks } = splitOtlp("logs", input, 4_000);
    assert.ok(chunks.length > 1);
    for (const c of chunks) assert.ok(bytes(c) <= 4_000);
    assert.equal(
      chunks.reduce((n, c) => n + recordCount("logs", c), 0),
      30,
    );
  });

  it("1 件だけで上限を超える記録は入れずに数え、ほかは送る", () => {
    const input = logs([
      { attrs: [], records: [rec("s", "a"), rec("s", "b".repeat(6_000)), rec("s", "c")] },
    ]);
    const { chunks, tooLarge } = splitOtlp("logs", input, 2_000);
    assert.equal(tooLarge, 1);
    assert.equal(
      chunks.reduce((n, c) => n + recordCount("logs", c), 0),
      2,
    );
  });

  it("トレースとメトリクスも同じ入れ子の名前で分ける", () => {
    const traces = {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              scope: {},
              spans: Array.from({ length: 20 }, (_, i) => ({ name: `${i}`.repeat(200) })),
            },
          ],
        },
      ],
    };
    const t = splitOtlp("traces", traces, 1_500);
    assert.ok(t.chunks.length > 1);
    assert.equal(
      t.chunks.reduce((n, c) => n + recordCount("traces", c), 0),
      20,
    );
    const metrics = {
      resourceMetrics: [
        {
          resource: { attributes: [] },
          scopeMetrics: [
            {
              scope: {},
              metrics: Array.from({ length: 20 }, (_, i) => ({ name: `${i}`.repeat(200) })),
            },
          ],
        },
      ],
    };
    const m = splitOtlp("metrics", metrics, 1_500);
    assert.ok(m.chunks.length > 1);
    assert.equal(
      m.chunks.reduce((n, c) => n + recordCount("metrics", c), 0),
      20,
    );
  });
});

// キーの順まで固定するため、本文は JSON の文字列で比べる
const json = (values: unknown[]) => values.map((v) => JSON.stringify(v));
const scopeOf = (name: string, logRecords: unknown[]) => ({
  scope: { name },
  logRecords,
  schemaUrl: "scope-schema",
});
const resourceOf = (name: string, scopeLogs: unknown[]) => ({
  resource: { attributes: [str("service.name", name)] },
  scopeLogs,
  schemaUrl: "resource-schema",
});
const bodyOf = (resourceLogs: unknown[]) => ({ before: 1, resourceLogs, after: { kept: true } });
// 区切りの 1 バイトを足した大きさ。scope・resource の名前はどれも 2 文字にそろえる
const TOP = bytes(bodyOf([]));
const RESOURCE = bytes(resourceOf("r1", [])) + 1;
const SCOPE = bytes(scopeOf("s1", [])) + 1;
const item = (name: string) => ({ body: { stringValue: name.padEnd(400, ".") } });
const RECORD = bytes(item("a")) + 1;
const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map(item);
const huge = { body: { stringValue: "h".repeat(5_000) } };

describe("splitOtlp の本文の形と境目", () => {
  it("resource と scope をまたいで分けても、外側のほかのキーと順を保ち、開いていた入れ物を作り直す", () => {
    const input = bodyOf([
      resourceOf("r1", [scopeOf("s1", [a, b, c]), scopeOf("s2", [d])]),
      resourceOf("r2", [scopeOf("s3", [e])]),
    ]);
    const { chunks, tooLarge } = splitOtlp("logs", input, TOP + RESOURCE + SCOPE * 2 + RECORD * 2);
    assert.equal(tooLarge, 0);
    assert.deepEqual(
      json(chunks),
      json([
        bodyOf([resourceOf("r1", [scopeOf("s1", [a, b])])]),
        bodyOf([resourceOf("r1", [scopeOf("s1", [c]), scopeOf("s2", [d])])]),
        bodyOf([resourceOf("r2", [scopeOf("s3", [e])])]),
      ]),
    );
  });

  it("中身が同じ resource・scope が続いても、1 つにまとめない", () => {
    const resources = [
      resourceOf("r1", [scopeOf("s1", [a]), scopeOf("s1", [b])]),
      resourceOf("r1", [scopeOf("s1", [c])]),
    ];
    const input = bodyOf([...resources, resourceOf("r2", [scopeOf("s2", [huge])])]);
    const { chunks, tooLarge } = splitOtlp("logs", input, 3_000);
    assert.equal(tooLarge, 1);
    assert.deepEqual(json(chunks), json([bodyOf(resources)]));
  });

  it("1 件の大きさは、外側・resource・scope・記録の合計が上限ちょうどなら入り、1 バイト超えると tooLarge", () => {
    const input = bodyOf([resourceOf("r1", [scopeOf("s1", [a, b])])]);
    const max = TOP + RESOURCE + SCOPE + RECORD;
    const fits = splitOtlp("logs", input, max);
    assert.equal(fits.tooLarge, 0);
    assert.deepEqual(
      json(fits.chunks),
      json([a, b].map((x) => bodyOf([resourceOf("r1", [scopeOf("s1", [x])])]))),
    );
    assert.deepEqual(splitOtlp("logs", input, max - 1), { chunks: [], tooLarge: 2 });
  });

  it("本文に足すときも、上限ちょうどなら同じ本文に入り、1 バイト超えると次の本文に分ける", () => {
    const inScope = (xs: unknown[]) => resourceOf("r1", [scopeOf("s1", xs)]);
    const cases = [
      {
        title: "開いている scope に足す",
        resources: [inScope([a, b, c, d])],
        max: TOP + RESOURCE + SCOPE + RECORD * 2,
        fits: [[inScope([a, b])], [inScope([c, d])]],
        over: [[inScope([a])], [inScope([b])], [inScope([c])], [inScope([d])]],
      },
      {
        title: "同じ resource の次の scope を開く",
        resources: [resourceOf("r1", [scopeOf("s1", [a]), scopeOf("s2", [b, c])])],
        max: TOP + RESOURCE + SCOPE * 2 + RECORD * 2,
        fits: [
          [resourceOf("r1", [scopeOf("s1", [a]), scopeOf("s2", [b])])],
          [resourceOf("r1", [scopeOf("s2", [c])])],
        ],
        over: [[inScope([a])], [resourceOf("r1", [scopeOf("s2", [b, c])])]],
      },
      {
        title: "次の resource を開く",
        resources: [inScope([a]), resourceOf("r2", [scopeOf("s2", [b, c])])],
        max: TOP + RESOURCE * 2 + SCOPE * 2 + RECORD * 2,
        fits: [
          [inScope([a]), resourceOf("r2", [scopeOf("s2", [b])])],
          [resourceOf("r2", [scopeOf("s2", [c])])],
        ],
        over: [[inScope([a])], [resourceOf("r2", [scopeOf("s2", [b, c])])]],
      },
    ];
    for (const { title, resources, max, fits, over } of cases) {
      const input = bodyOf(resources);
      assert.deepEqual(
        json(splitOtlp("logs", input, max).chunks),
        json(fits.map(bodyOf)),
        `${title}: ちょうど`,
      );
      assert.deepEqual(
        json(splitOtlp("logs", input, max - 1).chunks),
        json(over.map(bodyOf)),
        `${title}: 1 バイト超える`,
      );
    }
  });

  it("大きすぎる記録は飛ばすだけで、本文を区切らず、入る記録の無い resource・scope は落とす", () => {
    const input = bodyOf([
      resourceOf("r0", [scopeOf("s0", [huge])]),
      resourceOf("r1", [
        scopeOf("s1", [a, huge, b]),
        scopeOf("s2", [huge]),
        scopeOf("s3", []),
        scopeOf("s4", [huge, c]),
      ]),
      resourceOf("r2", []),
    ]);
    const { chunks, tooLarge } = splitOtlp("logs", input, 3_000);
    assert.equal(tooLarge, 4);
    assert.deepEqual(
      json(chunks),
      json([bodyOf([resourceOf("r1", [scopeOf("s1", [a, b]), scopeOf("s4", [c])])])]),
    );
  });

  it("すべての記録が大きすぎれば、本文は無く、件数だけを数える", () => {
    const input = bodyOf([
      resourceOf("r1", [scopeOf("s1", [huge, huge]), scopeOf("s2", [huge])]),
      resourceOf("r2", [scopeOf("s3", [huge])]),
    ]);
    assert.deepEqual(splitOtlp("logs", input, 3_000), { chunks: [], tooLarge: 4 });
  });

  it("オブジェクトでない入力は空の結果、分けるときのオブジェクトでない resource・scope は飛ばす", () => {
    for (const input of [null, undefined, "x", 1, [bodyOf([])]]) {
      assert.deepEqual(splitOtlp("logs", input, 1), { chunks: [], tooLarge: 0 });
    }
    const input = bodyOf([
      null,
      "x",
      [resourceOf("r0", [scopeOf("s0", [a])])],
      resourceOf("r1", [null, 1, [scopeOf("s0", [b])], scopeOf("s1", [c, huge])]),
      { resource: {}, scopeLogs: "x" },
    ]);
    const { chunks, tooLarge } = splitOtlp("logs", input, 3_000);
    assert.equal(tooLarge, 1);
    assert.deepEqual(json(chunks), json([bodyOf([resourceOf("r1", [scopeOf("s1", [c])])])]));
  });
});

describe("試し直しの判定", () => {
  it("2xx は送れた", () => {
    assert.deepEqual(axiomVerdict(200, 1, AXIOM_DEADLINE_MS), { action: "sent" });
    assert.deepEqual(axiomVerdict(204, AXIOM_ATTEMPTS, 0), { action: "sent" });
  });

  it("429・5xx・届かないときは、回数の上限まで間をおいて試し直し、上限で諦める", () => {
    for (const status of [null, 429, 500, 503]) {
      assert.deepEqual(
        axiomVerdict(status, 1, AXIOM_DEADLINE_MS),
        { action: "retry", delayMs: 1_000 },
        String(status),
      );
      assert.deepEqual(axiomVerdict(status, AXIOM_ATTEMPTS, AXIOM_DEADLINE_MS), {
        action: "give-up",
        reason: "attempts",
      });
    }
  });

  it("期限までに、間をおいてもう 1 回待てなければ諦める", () => {
    const need = axiomRetryDelayMs(1) + AXIOM_TIMEOUT_MS;
    assert.equal(axiomVerdict(503, 1, need).action, "retry");
    assert.deepEqual(axiomVerdict(503, 1, need - 1), { action: "give-up", reason: "deadline" });
  });

  it("どの回も待ちの上限まで答えが無くても、上限の回数まで期限の中で試せる", () => {
    let left = AXIOM_DEADLINE_MS - AXIOM_TIMEOUT_MS;
    let attempts = 1;
    for (;;) {
      const verdict = axiomVerdict(null, attempts, left);
      if (verdict.action !== "retry") {
        assert.deepEqual(verdict, { action: "give-up", reason: "attempts" });
        break;
      }
      left -= verdict.delayMs + AXIOM_TIMEOUT_MS;
      attempts++;
    }
    assert.equal(attempts, AXIOM_ATTEMPTS);
    assert.ok(left >= 0);
  });

  it("期限は、答えを返した後に続けられる 30 秒より前", () => {
    assert.ok(AXIOM_DEADLINE_MS < 30_000);
  });

  it("受け口の本文の上限（1MB）を分けた数を上限の回数まで試しても、外への呼び出しの上限（50）に収まる", () => {
    // 回を足した属性で少し大きくなる分を見込む
    const chunks = Math.ceil((1024 * 1024 * 1.1) / AXIOM_CHUNK_BYTES);
    assert.ok(chunks * AXIOM_ATTEMPTS <= 50, String(chunks));
  });

  it("429 以外の 4xx は試し直さず諦める", () => {
    for (const status of [400, 401, 403, 404, 413, 415]) {
      assert.deepEqual(axiomVerdict(status, 1, AXIOM_DEADLINE_MS), {
        action: "give-up",
        reason: "rejected",
      });
    }
  });

  it("間は 1 秒・2 秒と延ばす", () => {
    assert.deepEqual([0, 1, 2].map(axiomRetryDelayMs), [1_000, 1_000, 2_000]);
  });
});

describe("数", () => {
  it("諦めた数は内訳を足す（キューに入れられなかった数は、もう出さない）", () => {
    assert.deepEqual(
      axiomView(true, { enqueued: 10, sent: 6, gaveUp: 1, tooLarge: 2, enqueueFailed: 3 }),
      {
        enabled: true,
        attempted: 10,
        sent: 6,
        gaveUp: 3,
        gaveUpBy: { response: 1, tooLarge: 2 },
      },
    );
  });

  it("足し分は負でない整数に揃える", () => {
    assert.deepEqual(axiomDelta({ enqueued: 2, sent: -1, gaveUp: 1.5 }), {
      enqueued: 2,
      sent: 0,
      gaveUp: 0,
      tooLarge: 0,
      enqueueFailed: 0,
    });
  });
});
