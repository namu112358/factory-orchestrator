/**
 * 配った物に付けるタグの決め方。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";

import type { Answer } from "../../scripts/deploy-lookups.ts";
import {
  type Call,
  readConfig,
  tagAll,
  tagSummary,
  targetsOf,
} from "../../scripts/tag-resources.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const D1_ID = "abcdef01-2345-6789-abcd-ef0123456789";
const ok = (result: unknown): Answer => ({ status: 200, body: { success: true, result } });

const config = {
  name: "factory-example-app",
  account_id: ACCOUNT,
  vars: { GITHUB_REPOSITORY: "example-owner/example-app" },
  queues: {
    producers: [
      { binding: "FIRE_QUEUE", queue: "factory-example-app-fire" },
      { binding: "SLACK_QUEUE", queue: "factory-example-app-slack" },
    ],
    consumers: [{ queue: "factory-example-app-fire", max_retries: 100 }],
  },
  d1_databases: [{ binding: "DB", database_name: "factory-records", database_id: D1_ID }],
};

const OWN = {
  "managed-by": "factory-orchestrator",
  "target-repository": "example-owner/example-app",
};

type Put = { resource_type: string; resource_id: string; tags: Record<string, string> };

/**
 * 偽の API。今のタグを `current`（鍵は resource_id）から答え、PUT の本文とキューの一覧を読んだパスを残す。
 * `queues` を配列で渡すと、ページごとに答えを変える（無いページは 404）
 */
const fake = (opts: {
  current?: Record<string, Record<string, string>>;
  queues?: Answer | Answer[];
  putStatus?: number;
}) => {
  const puts: Put[] = [];
  const queueReads: string[] = [];
  const call: Call = (method, path, body) => {
    if (method === "PUT") {
      puts.push(body as Put);
      return Promise.resolve({ status: opts.putStatus ?? 200, body: undefined });
    }
    const query = new URLSearchParams(path.split("?")[1]);
    if (path.includes("/queues?")) {
      queueReads.push(path);
      if (Array.isArray(opts.queues))
        return Promise.resolve(
          opts.queues[Number(query.get("page")) - 1] ?? { status: 404, body: undefined },
        );
      return Promise.resolve(
        opts.queues ??
          ok([
            { queue_id: "q-fire", queue_name: "factory-example-app-fire" },
            { queue_id: "q-slack", queue_name: "factory-example-app-slack" },
            { queue_id: "q-other", queue_name: "factory-second-app-fire" },
          ]),
      );
    }
    const id = query.get("resource_id") ?? "";
    return Promise.resolve(ok({ tags: opts.current?.[id] ?? {} }));
  };
  return { puts, queueReads, call };
};

const FIRE = { queue_id: "q-fire", queue_name: "factory-example-app-fire" };
const SLACK = { queue_id: "q-slack", queue_name: "factory-example-app-slack" };

/** `first` の後を、ほかのキューで 100 件まで埋めた 1 ページ */
const fullPage = (...first: unknown[]): Answer =>
  ok([
    ...first,
    ...Array.from({ length: 100 - first.length }, (_, i) => ({
      queue_id: `q-other-${i}`,
      queue_name: `factory-other-${i}`,
    })),
  ]);
const queuesPath = (page: number): string =>
  `/accounts/${ACCOUNT}/queues?per_page=100&page=${page}`;

describe("targetsOf", () => {
  it("Worker とキューには見るリポジトリも付け、共有の D1 には付けない", () => {
    assert.deepEqual(targetsOf(config), [
      { type: "worker", name: "factory-example-app", id: "factory-example-app", tags: OWN },
      { type: "queue", name: "factory-example-app-fire", tags: OWN },
      { type: "queue", name: "factory-example-app-slack", tags: OWN },
      {
        type: "d1_database",
        name: "factory-records",
        id: D1_ID,
        tags: { "managed-by": "factory-orchestrator" },
      },
    ]);
  });

  it("読めない設定からは、何も決めない", () => {
    assert.deepEqual(targetsOf(undefined), []);
    assert.deepEqual(targetsOf({}), []);
  });
});

describe("tagAll", () => {
  it("今のタグを残して、この仕組みのタグだけを足す", async () => {
    const api = fake({ current: { "q-fire": { team: "platform", "managed-by": "old" } } });
    const outcome = await tagAll(ACCOUNT, targetsOf(config), api.call);
    assert.deepEqual(outcome.failed, []);
    assert.equal(outcome.tagged.length, 4);
    assert.deepEqual(
      api.puts.find((p) => p.resource_id === "q-fire"),
      { resource_type: "queue", resource_id: "q-fire", tags: { team: "platform", ...OWN } },
    );
    assert.deepEqual(
      api.puts.map((p) => p.resource_id),
      ["factory-example-app", "q-fire", "q-slack", D1_ID],
    );
  });

  it("見るリポジトリを空にしたら、前の target-repository を外す（ほかの鍵は残す）", async () => {
    const targets = targetsOf({ ...config, vars: { GITHUB_REPOSITORY: "" } });
    const api = fake({ current: { "factory-example-app": { team: "platform", ...OWN } } });
    await tagAll(ACCOUNT, targets, api.call);
    assert.deepEqual(api.puts.find((p) => p.resource_id === "factory-example-app")?.tags, {
      team: "platform",
      "managed-by": "factory-orchestrator",
    });
  });

  it("もう付いている物には書かない", async () => {
    const api = fake({
      current: {
        "factory-example-app": OWN,
        "q-fire": OWN,
        "q-slack": OWN,
        [D1_ID]: { "managed-by": "factory-orchestrator" },
      },
    });
    const outcome = await tagAll(ACCOUNT, targetsOf(config), api.call);
    assert.deepEqual(api.puts, []);
    assert.equal(outcome.tagged.length, 4);
  });

  it("書けないときは、物ごとに理由を返す（投げない）", async () => {
    const outcome = await tagAll(ACCOUNT, targetsOf(config), fake({ putStatus: 403 }).call);
    assert.deepEqual(outcome.tagged, []);
    assert.equal(outcome.failed.length, 4);
    assert.match(outcome.failed[0] ?? "", /HTTP 403.*Tag の編集/u);
  });

  it("キューの一覧を読めないときも、Worker と D1 には付ける", async () => {
    const api = fake({ queues: { status: 403, body: undefined } });
    const outcome = await tagAll(ACCOUNT, targetsOf(config), api.call);
    assert.deepEqual(outcome.tagged, ["factory-example-app", "factory-records"]);
    assert.equal(outcome.failed.length, 2);
  });

  it("アカウントに無いキューは、当てずに理由を返す", async () => {
    const api = fake({
      queues: ok([{ queue_id: "q-fire", queue_name: "factory-example-app-fire" }]),
    });
    const outcome = await tagAll(ACCOUNT, targetsOf(config), api.call);
    assert.deepEqual(outcome.failed, [
      "factory-example-app-slack: その名前のキューがアカウントに無い",
    ]);
  });

  it("キューの一覧が 100 件なら次のページも読み、100 件に満たないページで止める", async () => {
    const api = fake({ queues: [fullPage(FIRE), ok([SLACK]), ok([])] });
    const outcome = await tagAll(ACCOUNT, targetsOf(config), api.call);
    assert.deepEqual(outcome.failed, []);
    assert.deepEqual(
      api.puts.map((p) => p.resource_id),
      ["factory-example-app", "q-fire", "q-slack", D1_ID],
    );
    assert.deepEqual(api.queueReads, [queuesPath(1), queuesPath(2)]);
  });

  it("2 ページ目を読めなければ、見つけたキューには付け、残りのキューにはその理由を返す", async () => {
    const api = fake({ queues: [fullPage(FIRE), { status: 500, body: undefined }] });
    const outcome = await tagAll(ACCOUNT, targetsOf(config), api.call);
    assert.deepEqual(outcome.tagged, [
      "factory-example-app",
      "factory-example-app-fire",
      "factory-records",
    ]);
    assert.deepEqual(outcome.failed, ["factory-example-app-slack: HTTP 500"]);
  });

  it("キューの一覧が配列でなければ、読めないと返す", async () => {
    const api = fake({ queues: ok({ queues: [FIRE, SLACK] }) });
    const outcome = await tagAll(ACCOUNT, targetsOf(config), api.call);
    assert.deepEqual(outcome.failed, [
      "factory-example-app-fire: キューの一覧の答えを読めない",
      "factory-example-app-slack: キューの一覧の答えを読めない",
    ]);
  });

  it("読めない要素は飛ばし、ほかの要素と次のページは読む", async () => {
    const broken = [
      null,
      "factory-example-app-slack",
      [SLACK],
      { queue_id: "q-no-name" },
      { queue_id: "q-empty-name", queue_name: "" },
      { queue_name: SLACK.queue_name },
      { queue_id: "", queue_name: SLACK.queue_name },
    ];
    const first = await tagAll(
      ACCOUNT,
      targetsOf(config),
      fake({ queues: ok([...broken, FIRE]) }).call,
    );
    assert.deepEqual(first.failed, [
      "factory-example-app-slack: その名前のキューがアカウントに無い",
    ]);
    // 次のページを読むかは、飛ばす前の件数で決める
    const api = fake({ queues: [fullPage(...broken, FIRE), ok([SLACK])] });
    const outcome = await tagAll(ACCOUNT, targetsOf(config), api.call);
    assert.deepEqual(outcome.failed, []);
    assert.deepEqual(api.queueReads, [queuesPath(1), queuesPath(2)]);
  });
});

describe("tagSummary", () => {
  it("付けられない物があれば、配りは済んでいると分かる文にする", () => {
    const text = tagSummary({ tagged: ["a"], failed: ["b: HTTP 500"] });
    assert.match(text, /配りは済んでいる/u);
    assert.match(text, /- b: HTTP 500/u);
  });
});

describe("readConfig", () => {
  const file = `// 配りの設定\n${JSON.stringify({ account_id: ACCOUNT })}\n`;

  it("今のディレクトリの中のファイルは、頭の 1 行を除いて読む", () => {
    const dir = mkdtempSync(join(process.cwd(), ".tag-resources-"));
    try {
      writeFileSync(join(dir, "wrangler.deploy.local.jsonc"), file);
      assert.deepEqual(
        readConfig(relative(process.cwd(), join(dir, "wrangler.deploy.local.jsonc"))),
        {
          account_id: ACCOUNT,
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("今のディレクトリの外のファイルは読まない（../ で出るのも、絶対パスも）", () => {
    const dir = mkdtempSync(join(tmpdir(), "tag-resources-"));
    try {
      const outside = join(dir, "wrangler.deploy.local.jsonc");
      writeFileSync(outside, file);
      assert.equal(readConfig(outside), undefined);
      assert.equal(readConfig(relative(process.cwd(), outside)), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("無いファイルは undefined", () => {
    assert.equal(readConfig("wrangler.missing.local.jsonc"), undefined);
  });
});
