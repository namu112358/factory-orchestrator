/**
 * 新しいリポジトリの一式を作る道具。外の呼び出しは差し替えて数える。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  commandOps,
  type Ops,
  type Options,
  type Output,
  parseArgs,
  parseQueueTable,
  provision,
  type Runner,
  webhookRequest,
} from "../../scripts/provision-repository.ts";
import { LABEL_SPECS } from "../../src/flow/core/labels.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import { type Current, desiredSet, WEBHOOK_EVENTS } from "../../src/repository/core/provision.ts";

const REPO = "example-owner/example-repo";
const PREFIX = "example-worker";
const WORKER_URL = "https://example-worker.example.test";
const WEBHOOK_KEY = "fake-webhook-secret-0123456789";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const OPTS: Options = {
  repo: REPO,
  queuePrefix: PREFIX,
  workerUrl: WORKER_URL,
  accountId: ACCOUNT,
  webhook: true,
  apply: false,
};
const ALL_ARGS = [
  "--repo",
  REPO,
  "--queue-prefix",
  PREFIX,
  "--worker-url",
  WORKER_URL,
  "--account-id",
  ACCOUNT,
];
const desired = desiredSet(PREFIX, WORKER_URL);
const HOOK = desired.webhook ?? assert.fail("Webhook の一式がある");

const EMPTY: Current = { queues: [], labels: [], webhooks: [] };

/** 呼び出しを数える偽の Ops */
const fakeOps = (current: Current) => {
  const calls: { op: string; args: unknown[] }[] = [];
  const rec =
    <T>(op: string, value: T) =>
    (...args: unknown[]): Promise<T> =>
      promiseOf(() => {
        calls.push({ op, args });
        return value;
      });
  const ops: Ops = {
    listQueues: rec("listQueues", [...current.queues]),
    createQueue: rec("createQueue", undefined),
    listLabels: rec("listLabels", [...current.labels]),
    createLabel: rec("createLabel", undefined),
    updateLabel: rec("updateLabel", undefined),
    listWebhooks: rec("listWebhooks", [...current.webhooks]),
    createWebhook: rec("createWebhook", undefined),
  };
  const writes = () => calls.filter((c) => !c.op.startsWith("list"));
  return { ops, calls, writes };
};

const captured = () => {
  const lines: string[] = [];
  const out: Output = { log: (t) => lines.push(t), error: (t) => lines.push(t) };
  return { out, text: () => lines.join("\n") };
};

describe("parseArgs", () => {
  it("引数で受ける・環境変数で受ける。既定は dry-run", () => {
    assert.deepEqual(parseArgs(ALL_ARGS, {}), OPTS);
    assert.deepEqual(
      parseArgs(["--apply"], {
        PROVISION_REPOSITORY: REPO,
        QUEUE_PREFIX: PREFIX,
        WORKER_PUBLIC_URL: WORKER_URL,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      }),
      { ...OPTS, apply: true },
    );
  });

  it("--registry は、キューの名前の頭と Cloudflare のアカウントを求めない（渡されても読まない）", () => {
    const registry = { ...OPTS, queuePrefix: null, accountId: "" };
    assert.deepEqual(
      parseArgs(["--repo", REPO, "--worker-url", WORKER_URL, "--registry"], {}),
      registry,
    );
    assert.deepEqual(parseArgs([...ALL_ARGS, "--registry"], {}), registry);
    assert.throws(() => parseArgs(["--repo", REPO, "--registry"], {}), /URL が無い/u);
  });

  it("入力が欠けたら止まる", () => {
    assert.throws(
      () => parseArgs([], {}),
      /リポジトリが無い[\s\S]*頭が無い[\s\S]*URL が無い[\s\S]*アカウントが無い/u,
    );
    assert.throws(
      () => parseArgs(["--repo", REPO, "--queue-prefix", PREFIX], {}),
      /Worker の URL が無い/u,
    );
    assert.throws(() =>
      parseArgs(["--repo", REPO, "--queue-prefix", PREFIX, "--worker-url", " "], {}),
    );
  });

  it("Cloudflare のアカウントが無い・形が違う・作り物の値なら止まる（wrangler.jsonc の値に向けない）", () => {
    const base = ["--repo", REPO, "--queue-prefix", PREFIX, "--worker-url", WORKER_URL];
    assert.throws(() => parseArgs(base, {}), /アカウントが無い/u);
    assert.throws(() => parseArgs([...base, "--account-id", "abc"], {}), /16 進の 32 文字/u);
    assert.throws(
      () => parseArgs([...base], { CLOUDFLARE_ACCOUNT_ID: "0".repeat(32) }),
      /作り物の値/u,
    );
  });

  it("形が違う・知らない引数なら止まる", () => {
    const base = ["--queue-prefix", PREFIX, "--worker-url", WORKER_URL];
    assert.throws(() => parseArgs(["--repo", "no-slash", ...base], {}), /owner\/name/u);
    assert.throws(() =>
      parseArgs(["--repo", REPO, "--queue-prefix", "Bad", "--worker-url", WORKER_URL], {}),
    );
    assert.throws(() => parseArgs(["--repo", REPO, ...base, "--force"], {}), /知らない引数/u);
    assert.throws(() => parseArgs(["--repo"], {}), /知らない引数/u);
  });
});

describe("provision", () => {
  it("dry-run では、作る・直す呼び出しが 0 回。読む呼び出しだけがある", async () => {
    const labels = LABEL_SPECS.map((l) => ({ ...l, color: "ffffff" }));
    const f = fakeOps({ ...EMPTY, labels });
    const c = captured();
    const code = await provision(OPTS, f.ops, { GITHUB_WEBHOOK_SECRET: WEBHOOK_KEY }, c.out);
    assert.equal(code, 0);
    assert.deepEqual(f.writes(), []);
    assert.deepEqual(
      f.calls.map((x) => x.op),
      ["listQueues", "listLabels", "listWebhooks"],
    );
    assert.match(c.text(), /dry-run/u);
  });

  it("--apply では、無いものだけを作り、あるものは作らない。ずれたラベルは直す", async () => {
    const labels = LABEL_SPECS.map((l) => ({ ...l }));
    labels.splice(0, 2); // 2 つ無い
    labels[0] = { ...labels[0]!, description: "古い説明" }; // 1 つずれ
    const f = fakeOps({
      queues: [...desired.queues.filter((_, i) => i !== 1), "other-worker-fire"],
      labels,
      webhooks: [],
    });
    const c = captured();
    const code = await provision(
      { ...OPTS, apply: true },
      f.ops,
      { GITHUB_WEBHOOK_SECRET: WEBHOOK_KEY },
      c.out,
    );
    assert.equal(code, 0);
    const of = (op: string) => f.calls.filter((x) => x.op === op).map((x) => x.args);
    assert.deepEqual(of("createQueue"), [[desired.queues[1]]]);
    assert.deepEqual(
      of("createLabel").map(([, spec]) => (spec as { name: string }).name),
      [LABEL_SPECS[0]!.name, LABEL_SPECS[1]!.name],
    );
    assert.deepEqual(
      of("updateLabel").map(([, spec]) => (spec as { name: string }).name),
      [LABEL_SPECS[2]!.name],
    );
    assert.equal(of("createWebhook").length, 1);
    assert.equal(of("createWebhook")[0]![2], WEBHOOK_KEY);
  });

  it("--apply で全部あるなら、何も作らない", async () => {
    const f = fakeOps({
      queues: desired.queues,
      labels: LABEL_SPECS.map((l) => ({ ...l })),
      webhooks: [
        {
          id: 3,
          url: HOOK.url,
          contentType: "json",
          events: WEBHOOK_EVENTS,
          active: true,
        },
      ],
    });
    const code = await provision({ ...OPTS, apply: true }, f.ops, {}, captured().out);
    assert.equal(code, 0);
    assert.deepEqual(f.writes(), []);
  });

  it("--apply で Webhook がずれていれば、直さずに 2 で終える", async () => {
    const f = fakeOps({
      queues: desired.queues,
      labels: LABEL_SPECS.map((l) => ({ ...l })),
      webhooks: [{ id: 3, url: HOOK.url, contentType: "json", events: ["issues"], active: true }],
    });
    const c = captured();
    const code = await provision(
      { ...OPTS, apply: true },
      f.ops,
      { GITHUB_WEBHOOK_SECRET: WEBHOOK_KEY },
      c.out,
    );
    assert.equal(code, 2);
    assert.deepEqual(f.writes(), []);
    assert.match(c.text(), /人が直す/u);
  });

  it("--apply で Webhook を作るのに秘密の値が無ければ、Webhook だけ作らずに理由を出す", async () => {
    const f = fakeOps(EMPTY);
    const c = captured();
    const code = await provision({ ...OPTS, apply: true }, f.ops, {}, c.out);
    assert.equal(code, 1);
    assert.equal(f.calls.filter((x) => x.op === "createWebhook").length, 0);
    assert.equal(f.calls.filter((x) => x.op === "createQueue").length, 4);
    assert.equal(f.calls.filter((x) => x.op === "createLabel").length, LABEL_SPECS.length);
    assert.match(c.text(), /Webhook は作らなかった: 環境変数 GITHUB_WEBHOOK_SECRET が無い/u);
  });

  it("作り物の秘密の値を渡しても、出力にその値が入らない", async () => {
    for (const apply of [false, true]) {
      const c = captured();
      await provision(
        { ...OPTS, apply },
        fakeOps(EMPTY).ops,
        { GITHUB_WEBHOOK_SECRET: WEBHOOK_KEY },
        c.out,
      );
      assert.ok(c.text().length > 0);
      assert.ok(!c.text().includes(WEBHOOK_KEY), `apply=${apply}`);
    }
  });
});

describe("commandOps", () => {
  /** 流したコマンドを覚える偽の runner */
  const fakeRunner = (
    reply: (cmd: string, args: readonly string[]) => Partial<ReturnType<Runner>>,
  ) => {
    const runs: {
      cmd: string;
      args: readonly string[];
      input?: string | undefined;
      env?: Readonly<Record<string, string>> | undefined;
    }[] = [];
    const run: Runner = (cmd, args, input, env) => {
      runs.push({ cmd, args, input, env });
      return { status: 0, stdout: "", stderr: "", ...reply(cmd, args) };
    };
    return { run, runs };
  };

  it("dry-run の読みは wrangler queues list と gh api の GET だけ", async () => {
    const r = fakeRunner(() => ({}));
    const f = commandOps(ACCOUNT, r.run);
    const c = captured();
    await provision(OPTS, f, {}, c.out);
    for (const x of r.runs) {
      if (x.cmd === "npx") {
        assert.deepEqual(x.args.slice(0, 3), ["wrangler", "queues", "list"]);
        assert.deepEqual(x.env, { CLOUDFLARE_ACCOUNT_ID: ACCOUNT });
      } else {
        assert.equal(x.cmd, "gh");
        assert.ok(!x.args.includes("-X"), x.args.join(" "));
      }
    }
    assert.equal(r.runs.length, 3);
    assert.match(c.text(), new RegExp(`Cloudflare のアカウント: ${ACCOUNT}`, "u"));
  });

  it("キューを作る wrangler にも、アカウントを環境変数で渡す", async () => {
    const r = fakeRunner(() => ({}));
    await commandOps(ACCOUNT, r.run).createQueue(`${PREFIX}-fire`);
    assert.deepEqual(r.runs[0]!.args, ["wrangler", "queues", "create", `${PREFIX}-fire`]);
    assert.deepEqual(r.runs[0]!.env, { CLOUDFLARE_ACCOUNT_ID: ACCOUNT });
  });

  it("Webhook を作るとき、秘密の値は標準入力にだけ入り、引数に入らない", async () => {
    const r = fakeRunner(() => ({}));
    await commandOps(ACCOUNT, r.run).createWebhook(REPO, HOOK, WEBHOOK_KEY);
    assert.equal(r.runs.length, 1);
    const x = r.runs[0]!;
    assert.deepEqual(x.args, ["api", "-X", "POST", `repos/${REPO}/hooks`, "--input", "-"]);
    assert.ok(!x.args.join(" ").includes(WEBHOOK_KEY));
    const body = JSON.parse(x.input ?? "{}");
    assert.equal(body.config.secret, WEBHOOK_KEY);
    assert.equal(body.config.url, HOOK.url);
    assert.equal(body.config.content_type, "json");
    assert.deepEqual(body.events, WEBHOOK_EVENTS);
    assert.deepEqual(webhookRequest(REPO, HOOK, WEBHOOK_KEY).args, x.args);
  });

  it("形の違うリポジトリ・キューの名前は、コマンドを流す前に断る", async () => {
    const r = fakeRunner(() => ({}));
    const ops = commandOps(ACCOUNT, r.run);
    for (const repo of ["no-slash", "a/b --paginate", "a/b/c"]) {
      await assert.rejects(ops.listLabels(repo), /owner\/name/u, repo);
      await assert.rejects(ops.createLabel(repo, LABEL_SPECS[0]!), /owner\/name/u, repo);
      await assert.rejects(ops.updateLabel(repo, LABEL_SPECS[0]!), /owner\/name/u, repo);
      await assert.rejects(ops.listWebhooks(repo), /owner\/name/u, repo);
      await assert.rejects(ops.createWebhook(repo, HOOK, WEBHOOK_KEY), /owner\/name/u, repo);
    }
    for (const name of ["--help", "Bad", "x-", ""])
      await assert.rejects(ops.createQueue(name), /キューの名前の形/u, name);
    assert.equal(r.runs.length, 0);
  });

  it("Webhook の作成が落ちても、誤りの文に秘密の値を出さない", async () => {
    const r = fakeRunner(() => ({ status: 1, stderr: `bad request: ${WEBHOOK_KEY}` }));
    await assert.rejects(
      commandOps(ACCOUNT, r.run).createWebhook(REPO, HOOK, WEBHOOK_KEY),
      (e: Error) => {
        assert.ok(!e.message.includes(WEBHOOK_KEY));
        assert.match(e.message, /\*\*\*/u);
        return true;
      },
    );
  });

  it("ラベルは 1 行 1 つの JSON を読み、名前の : はパスで %3A にして直す", async () => {
    const r = fakeRunner((_cmd, args) =>
      args.some((a) => a.includes("/labels?"))
        ? {
            stdout:
              '{"name":"next:implement","color":"0e8a16","description":"x"}\n{"name":"bug","color":"d73a4a","description":null}\n',
          }
        : {},
    );
    const ops = commandOps(ACCOUNT, r.run);
    assert.deepEqual(await ops.listLabels(REPO), [
      { name: "next:implement", color: "0e8a16", description: "x" },
      { name: "bug", color: "d73a4a", description: null },
    ]);
    await ops.updateLabel(
      REPO,
      LABEL_SPECS.find((l) => l.name === "next:implement")!,
    );
    assert.ok(r.runs[1]!.args.includes(`repos/${REPO}/labels/next%3Aimplement`));
    assert.ok(r.runs[1]!.args.includes("PATCH"));
  });

  it("Webhook の一覧は送り先・Content type・出来事を読む", async () => {
    const r = fakeRunner(() => ({
      stdout: `{"id":7,"active":true,"events":["issues"],"url":"${HOOK.url}","contentType":"json"}\n`,
    }));
    assert.deepEqual(await commandOps(ACCOUNT, r.run).listWebhooks(REPO), [
      { id: 7, url: HOOK.url, contentType: "json", events: ["issues"], active: true },
    ]);
  });

  it("キューの一覧は、ページを進め、新しい名前が無くなったら止まる", async () => {
    const table = (names: string[]) =>
      [
        "┌────┬──────┐",
        "│ id │ name │",
        "├────┼──────┤",
        ...names.map((n) => `│ x  │ ${n} │`),
        "└────┴──────┘",
      ].join("\n");
    const pages: Record<string, string[]> = {
      "1": ["a-fire", "a-slack"],
      "2": ["b-fire"],
      "3": [],
    };
    const r = fakeRunner((_cmd, args) => ({ stdout: table(pages[String(args[4])] ?? []) }));
    assert.deepEqual(await commandOps(ACCOUNT, r.run).listQueues(), [
      "a-fire",
      "a-slack",
      "b-fire",
    ]);
    assert.equal(r.runs.length, 3);
  });
});

describe("parseQueueTable", () => {
  it("name の列を読む。表が無ければ空。name の見出しが無ければ投げる", () => {
    const text = [
      "┌──────────┬──────────────────┬────────────┐",
      "│ id       │ name             │ created_on │",
      "├──────────┼──────────────────┼────────────┤",
      "│ 0000aaaa │ example-fire     │ 2026-01-01 │",
      "│ 0000bbbb │ example-slack    │ 2026-01-01 │",
      "└──────────┴──────────────────┴────────────┘",
    ].join("\n");
    assert.deepEqual(parseQueueTable(text), ["example-fire", "example-slack"]);
    assert.deepEqual(parseQueueTable(""), []);
    assert.throws(() => parseQueueTable("│ id │ label │\n│ 1 │ x │"), /name の列が無い/u);
  });
});

describe("provision（--registry。キューを作らない）", () => {
  it("キューを読まず・作らず、ラベルと Webhook だけを作る", async () => {
    const f = fakeOps({ queues: [], labels: [], webhooks: [] });
    const c = captured();
    const code = await provision(
      { ...OPTS, queuePrefix: null, accountId: "", apply: true },
      f.ops,
      { GITHUB_WEBHOOK_SECRET: WEBHOOK_KEY },
      c.out,
    );
    assert.equal(code, 0);
    const ops = new Set(f.calls.map((call) => call.op));
    assert.equal(ops.has("listQueues"), false);
    assert.equal(ops.has("createQueue"), false);
    assert.equal(ops.has("createLabel"), true);
    assert.equal(ops.has("createWebhook"), true);
    assert.doesNotMatch(c.text(), /Cloudflare のアカウント/u);
    assert.match(c.text(), /キューは作らない/u);
    assert.doesNotMatch(c.text(), new RegExp(WEBHOOK_KEY, "u"));
  });
});

describe("provision（--no-webhook。GitHub App の Webhook で受ける）", () => {
  it("引数で受ける", () => {
    assert.equal(parseArgs([...ALL_ARGS, "--no-webhook"], {}).webhook, false);
    assert.equal(parseArgs(ALL_ARGS, {}).webhook, true);
  });

  it("リポジトリの Webhook を読まず・作らず、秘密の値が無くても 0 で終える", async () => {
    const f = fakeOps(EMPTY);
    const c = captured();
    const code = await provision({ ...OPTS, webhook: false, apply: true }, f.ops, {}, c.out);
    assert.equal(code, 0);
    const ops = new Set(f.calls.map((call) => call.op));
    assert.equal(ops.has("listWebhooks"), false);
    assert.equal(ops.has("createWebhook"), false);
    assert.equal(ops.has("createLabel"), true);
    assert.match(c.text(), /Webhook:\n {2}- 作らない/u);
  });
});
