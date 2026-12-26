/**
 * 新しいリポジトリにオーケストレーターを入れるときの一式（キュー 4 つ・ラベル 7 つ・Webhook 1 つ）を作る道具。
 * 手順は docs/runbooks/add-repository.md。
 *
 *   node --experimental-strip-types scripts/provision-repository.ts \
 *     --repo <owner/name> --queue-prefix <キューの名前の頭> --worker-url <https://Worker の URL> \
 *     --account-id <Cloudflare のアカウントの ID> [--apply]
 *
 * もう配ってある Worker の台帳に足すリポジトリ（docs/runbooks/add-repository.md の「台帳に足す」）は、`--queue-prefix` と
 * `--account-id` の代わりに `--registry` を付ける。キューは作らず（Worker のキューを共有する）、Cloudflare も呼ばない。
 * GitHub App の Webhook で受ける Worker（docs/runbooks/app-webhook.md）は、`--no-webhook` を付ける（リポジトリの Webhook を
 * 作ると、同じ出来事が 2 回届く）。
 *
 * 値は引数か環境変数（PROVISION_REPOSITORY・QUEUE_PREFIX・WORKER_PUBLIC_URL・CLOUDFLARE_ACCOUNT_ID）で渡す。
 * リポジトリに書かない。欠けたら止まる。
 *
 * Cloudflare のアカウントは必須にする。リポジトリの直下で流すと、wrangler は wrangler.jsonc の作り物の account_id を
 * 拾うため（wrangler は CLOUDFLARE_ACCOUNT_ID を設定のファイルより先に読む）。wrangler には、この値を
 * CLOUDFLARE_ACCOUNT_ID として環境変数で渡す。どのアカウントに作るかは、dry-run の出力にも出す。
 *
 * - 既定は dry-run: 今あるものを読み（`npx wrangler queues list`・`gh api` でラベルと Webhook）、作るもの・ずれているものを出す。
 *   何も作らない・直さない。
 * - `--apply`: 無いものだけを作る（`npx wrangler queues create`・`gh api` で POST）。ラベルの色・説明がずれていれば `PATCH` で直す。
 *   Webhook がずれていれば、出すだけで直さない（人が直す）。今ある Webhook・ラベルは消さない。
 * - Webhook を作るときだけ、秘密の値を環境変数 GITHUB_WEBHOOK_SECRET（人が入れた値）から読み、`gh api --input -` の標準入力で渡す。
 *   引数・出力・ログには出さない。値が無ければ、Webhook だけ作らずに理由を出す。
 * - `gh` は流す人のログインを使う。新しいトークンは作らない。
 *
 * 差分の判定は src/repository/core/provision.ts（純な関数）。ここは入出力だけ。
 *
 * 終わりの値: 0 はそろった（dry-run は差分を出せた）。1 は誤り（入力が欠けた・外の呼び出しが落ちた・Webhook の秘密の値が無い）。
 * 2 は Webhook がずれていて、人が直す必要がある（--apply のとき）。
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import type { LabelSpec } from "../src/flow/core/labels.ts";
import { promiseOf } from "../src/flow/core/promise.ts";
import {
  type Current,
  type CurrentLabel,
  type CurrentWebhook,
  type ProvisionDiff,
  desiredSet,
  diffProvision,
  inputErrors,
  renderPlan,
  type WebhookSpec,
} from "../src/repository/core/provision.ts";
import { readArgs } from "./args.ts";

// ---- 引数 ----

export type Options = {
  repo: string;
  /** null: キューを作らない（--registry。もう配ってある Worker の台帳に足すリポジトリ） */
  queuePrefix: string | null;
  workerUrl: string;
  /** キューを作らないときは空 */
  accountId: string;
  /** false: リポジトリの Webhook を読まない・作らない（--no-webhook。GitHub App の Webhook で受ける Worker） */
  webhook: boolean;
  apply: boolean;
};

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const QUEUE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/u;
/** wrangler.jsonc にある作り物の account_id。これに向けて流さない */
const PLACEHOLDER_ACCOUNT_ID = "0".repeat(32);

const accountErrors = (accountId: string): string[] => {
  if (accountId === "")
    return ["Cloudflare のアカウントが無い（--account-id か CLOUDFLARE_ACCOUNT_ID）"];
  if (!ACCOUNT_ID_RE.test(accountId))
    return ["Cloudflare のアカウントの ID は 16 進の 32 文字（英小文字）にする"];
  if (accountId === PLACEHOLDER_ACCOUNT_ID)
    return [
      "Cloudflare のアカウントが wrangler.jsonc の作り物の値になっている（本物の ID を渡す）",
    ];
  return [];
};

const problemsOf = (o: Omit<Options, "apply" | "webhook">): string[] => {
  const errors: string[] = [];
  if (o.repo === "") errors.push("リポジトリが無い（--repo か PROVISION_REPOSITORY）");
  else if (!REPO_RE.test(o.repo)) errors.push("リポジトリは owner/name の形にする");
  if (o.queuePrefix === "") errors.push("キューの名前の頭が無い（--queue-prefix か QUEUE_PREFIX）");
  if (o.workerUrl === "") errors.push("Worker の URL が無い（--worker-url か WORKER_PUBLIC_URL）");
  if (o.queuePrefix !== "" && o.workerUrl !== "")
    errors.push(...inputErrors(o.queuePrefix, o.workerUrl));
  if (o.queuePrefix !== null) errors.push(...accountErrors(o.accountId));
  return errors;
};

/** 欠けた・形が違うときは投げる（何も呼ばずに止まる） */
export const parseArgs = (
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Options => {
  const { values } = readArgs(
    {
      args: [...argv],
      options: {
        repo: { type: "string" },
        "queue-prefix": { type: "string" },
        "worker-url": { type: "string" },
        "account-id": { type: "string" },
        registry: { type: "boolean", default: false },
        "no-webhook": { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
      },
    },
    "--repo <owner/name> (--queue-prefix <頭> --account-id <ID> | --registry) --worker-url <URL> [--no-webhook] [--apply]",
  );
  const { apply, registry } = values;
  const given = {
    repo: values.repo,
    queuePrefix: values["queue-prefix"],
    workerUrl: values["worker-url"],
    accountId: values["account-id"],
  };
  const pick = (v: string | undefined, name: string): string => (v ?? env[name] ?? "").trim();
  const repo = pick(given.repo, "PROVISION_REPOSITORY");
  const queuePrefix = registry ? null : pick(given.queuePrefix, "QUEUE_PREFIX");
  const workerUrl = pick(given.workerUrl, "WORKER_PUBLIC_URL");
  const accountId = registry ? "" : pick(given.accountId, "CLOUDFLARE_ACCOUNT_ID");

  const errors = problemsOf({ repo, queuePrefix, workerUrl, accountId });
  if (errors.length > 0) throw new Error(`入力が足りない・形が違う:\n- ${errors.join("\n- ")}`);
  return { repo, queuePrefix, workerUrl, accountId, webhook: !values["no-webhook"], apply };
};

// ---- 外の呼び出し（差し替えられる） ----

// コマンドの引数に入れる名前は、入れる直前に形を確かめる（`-` で始まる値などで、別の指定を紛れ込ませない。Sonar S8705）

/** gh api の道の頭（`repos/<owner>/<name>`） */
const repoPath = (repo: string): string => {
  if (!REPO_RE.test(repo)) throw new Error(`リポジトリは owner/name の形にする: ${repo}`);
  return `repos/${repo}`;
};

const queueName = (name: string): string => {
  if (!QUEUE_NAME_RE.test(name)) throw new Error(`キューの名前の形が違う: ${name}`);
  return name;
};

/** テストで差し替えて数える */
export type Ops = {
  listQueues(): Promise<string[]>;
  createQueue(name: string): Promise<void>;
  listLabels(repo: string): Promise<CurrentLabel[]>;
  createLabel(repo: string, spec: LabelSpec): Promise<void>;
  updateLabel(repo: string, spec: LabelSpec): Promise<void>;
  listWebhooks(repo: string): Promise<CurrentWebhook[]>;
  createWebhook(repo: string, spec: WebhookSpec, secret: string): Promise<void>;
};

export type RunResult = { status: number | null; stdout: string; stderr: string };
/** input は標準入力に渡す。env は今の環境変数に足して渡す */
export type Runner = (
  cmd: string,
  args: readonly string[],
  input?: string,
  env?: Readonly<Record<string, string>>,
) => RunResult;

const spawnRunner: Runner = (cmd, args, input, env) => {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    input,
    env: env === undefined ? process.env : { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (r.error !== undefined) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

/** 秘密の値を伏せる（落ちたときの文に、万一入っていても出さない） */
const redact = (text: string, secret: string | undefined): string =>
  secret === undefined || secret === "" ? text : text.split(secret).join("***");

/**
 * `npx wrangler queues list` の表から、name の列を読む。表が無い（キューが 0）なら空。
 * 罫線の表に name の見出しが無ければ投げる（形が変わったのに「無い」と読まない）
 */
export const parseQueueTable = (text: string): string[] => {
  const rows = text
    .split("\n")
    .filter((line) => line.includes("│"))
    .map((line) =>
      line
        .split("│")
        .slice(1, -1)
        .map((c) => c.trim()),
    );
  if (rows.length === 0) return [];
  const col = rows[0]!.indexOf("name");
  if (col === -1)
    throw new Error("wrangler queues list の表に name の列が無い（出力の形が変わった）");
  return rows
    .slice(1)
    .map((r) => r[col] ?? "")
    .filter((n) => n !== "");
};

/** 1 行に 1 つの JSON（`gh api --jq '.[] | {…}'` の出力）を読む */
const jsonLines = (text: string): unknown[] =>
  text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as unknown);

/** Webhook を作る `gh api` の引数と標準入力。秘密の値は標準入力にだけ入る */
export const webhookRequest = (
  repo: string,
  spec: WebhookSpec,
  secret: string,
): { args: string[]; input: string } => ({
  args: ["api", "-X", "POST", `${repoPath(repo)}/hooks`, "--input", "-"],
  input: JSON.stringify({
    name: "web",
    active: true,
    events: spec.events,
    config: { url: spec.url, content_type: spec.contentType, secret, insecure_ssl: "0" },
  }),
});

const PAGE_LIMIT = 50;

const webhookOf = (h: Partial<CurrentWebhook>): CurrentWebhook => ({
  id: h.id ?? 0,
  url: h.url ?? "",
  contentType: h.contentType ?? "",
  events: h.events ?? [],
  active: h.active ?? false,
});

/**
 * runner を差し替えると、流すコマンドを確かめられる。
 * wrangler には accountId を CLOUDFLARE_ACCOUNT_ID で渡す（wrangler.jsonc の account_id より先に読まれる）
 */
export const commandOps = (accountId: string, run: Runner = spawnRunner): Ops => {
  const call = (
    cmd: string,
    args: readonly string[],
    input?: string,
    secret?: string,
    env?: Readonly<Record<string, string>>,
  ): string => {
    const r = run(cmd, args, input, env);
    if (r.status !== 0)
      throw new Error(
        `${cmd} ${args.join(" ")} が落ちた（終わりの値 ${r.status}）: ${redact(r.stderr.trim(), secret)}`,
      );
    return r.stdout;
  };
  const wrangler = (args: readonly string[]): string =>
    call("npx", ["wrangler", ...args], undefined, undefined, { CLOUDFLARE_ACCOUNT_ID: accountId });
  return {
    listQueues: () =>
      promiseOf(() => {
        const names: string[] = [];
        for (let page = 1; page <= PAGE_LIMIT; page++) {
          const got = parseQueueTable(wrangler(["queues", "list", "--page", String(page)]));
          const fresh = got.filter((n) => !names.includes(n));
          if (fresh.length === 0) break;
          names.push(...fresh);
        }
        return names;
      }),
    createQueue: (name) =>
      promiseOf(() => {
        wrangler(["queues", "create", queueName(name)]);
      }),
    listLabels: (repo) =>
      promiseOf(() => {
        const out = call("gh", [
          "api",
          `${repoPath(repo)}/labels?per_page=100`,
          "--paginate",
          "--jq",
          ".[] | {name, color, description}",
        ]);
        return jsonLines(out) as CurrentLabel[];
      }),
    createLabel: (repo, spec) =>
      promiseOf(() => {
        call("gh", [
          "api",
          "-X",
          "POST",
          `${repoPath(repo)}/labels`,
          "-f",
          `name=${spec.name}`,
          "-f",
          `color=${spec.color}`,
          "-f",
          `description=${spec.description}`,
        ]);
      }),
    updateLabel: (repo, spec) =>
      promiseOf(() => {
        call("gh", [
          "api",
          "-X",
          "PATCH",
          `${repoPath(repo)}/labels/${encodeURIComponent(spec.name)}`,
          "-f",
          `color=${spec.color}`,
          "-f",
          `description=${spec.description}`,
        ]);
      }),
    listWebhooks: (repo) =>
      promiseOf(() => {
        const out = call("gh", [
          "api",
          `${repoPath(repo)}/hooks?per_page=100`,
          "--paginate",
          "--jq",
          ".[] | {id, active, events, url: .config.url, contentType: .config.content_type}",
        ]);
        return (jsonLines(out) as Partial<CurrentWebhook>[]).map(webhookOf);
      }),
    createWebhook: (repo, spec, secret) =>
      promiseOf(() => {
        const req = webhookRequest(repo, spec, secret);
        // 答え（config を含む）は出さない
        call("gh", req.args, req.input, secret);
      }),
  };
};

// ---- 流れ ----

/** テストで差し替えて、秘密の値が入らないことを確かめる */
export type Output = { log(text: string): void; error(text: string): void };

/** 0: そろった・1: 秘密の値が無くて作らなかった・2: ずれていて、人が直す */
const applyWebhook = async (
  repo: string,
  w: ProvisionDiff["webhook"],
  ops: Ops,
  env: Readonly<Record<string, string | undefined>>,
  out: Output,
): Promise<number> => {
  if (w.state === "drift") {
    out.error(`Webhook がずれている（id ${w.id}）。GitHub の画面で人が直す（この道具は直さない）`);
    return 2;
  }
  if (w.state !== "create") return 0;
  const secret = env["GITHUB_WEBHOOK_SECRET"] ?? "";
  if (secret === "") {
    out.error(
      "Webhook は作らなかった: 環境変数 GITHUB_WEBHOOK_SECRET が無い（Worker の GITHUB_WEBHOOK_SECRET と同じ値を入れて、もう一度流す）",
    );
    return 1;
  }
  await ops.createWebhook(repo, w.spec, secret);
  out.log(`作った: Webhook ${w.spec.url}`);
  return 0;
};

export const provision = async (
  opts: Options,
  ops: Ops,
  env: Readonly<Record<string, string | undefined>>,
  out: Output,
): Promise<number> => {
  const desired = desiredSet(opts.queuePrefix, opts.workerUrl, opts.webhook);
  const queues = opts.queuePrefix === null ? null : await ops.listQueues();
  const current: Current = {
    queues: queues ?? [],
    labels: await ops.listLabels(opts.repo),
    webhooks: opts.webhook ? await ops.listWebhooks(opts.repo) : [],
  };
  const diff = diffProvision(desired, current);
  out.log(
    queues === null
      ? "キューは作らない（--registry）"
      : `Cloudflare のアカウント: ${opts.accountId}`,
  );
  out.log(renderPlan(opts.repo, diff, opts.apply));
  if (!opts.apply) return 0;

  for (const q of diff.queues.create) {
    await ops.createQueue(q);
    out.log(`作った: キュー ${q}`);
  }
  for (const l of diff.labels.create) {
    await ops.createLabel(opts.repo, l);
    out.log(`作った: ラベル ${l.name}`);
  }
  for (const { spec } of diff.labels.fix) {
    await ops.updateLabel(opts.repo, spec);
    out.log(`直した: ラベル ${spec.name}`);
  }
  return await applyWebhook(opts.repo, diff.webhook, ops, env, out);
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const opts = parseArgs(process.argv.slice(2), process.env);
    process.exitCode = await provision(opts, commandOps(opts.accountId), process.env, {
      log: (t) => console.log(t),
      error: (t) => console.error(t),
    });
  } catch (error) {
    const secret = process.env["GITHUB_WEBHOOK_SECRET"];
    console.error(redact(error instanceof Error ? error.message : String(error), secret));
    process.exitCode = 1;
  }
}
