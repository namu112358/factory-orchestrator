/**
 * 新しいリポジトリにオーケストレーターを入れるときの一式（キュー・ラベル・Webhook）の、あるべき形と、今あるものとの差分。外の API は読まない
 * （読み書きするのは scripts/provision-repository.ts）。手順は docs/runbooks/add-repository.md。
 * キューの名前の頭は QUEUE_PREFIX と同じ意味。Webhook は `docs/runbooks/setup.md` の「GitHub の Webhook を置く」と同じ形にし、今ある Webhook は
 * 送り先の URL で見分ける。秘密の値は、この形に入れない（作るときに道具が別に渡す）。
 */
import { LABEL_SPECS, type LabelSpec } from "../../flow/core/labels.ts";
import { QUEUE_SUFFIXES } from "./queues.ts";

/** `docs/runbooks/setup.md` の「GitHub の Webhook を置く」と同じにする */
export const WEBHOOK_EVENTS: readonly string[] = [
  "issues",
  "pull_request",
  "pull_request_review",
  "issue_comment",
  "check_run",
  "check_suite",
  "sub_issues",
  "issue_dependencies",
  "status",
];

export type WebhookSpec = { url: string; contentType: "json"; events: readonly string[] };

type Desired = {
  queues: readonly string[];
  labels: readonly LabelSpec[];
  /** null: リポジトリの Webhook を作らない（GitHub App の Webhook で受ける Worker） */
  webhook: WebhookSpec | null;
};

export type CurrentLabel = { name: string; color: string; description: string | null };

/** 秘密の値は持たない */
export type CurrentWebhook = {
  id: number;
  url: string;
  contentType: string;
  events: readonly string[];
  active: boolean;
};

export type Current = {
  queues: readonly string[];
  labels: readonly CurrentLabel[];
  webhooks: readonly CurrentWebhook[];
};

type LabelDrift = { spec: LabelSpec; current: CurrentLabel };

type WebhookDiff =
  | { state: "skip" }
  | { state: "create"; spec: WebhookSpec }
  | { state: "ok"; id: number }
  | { state: "drift"; id: number; problems: string[] };

export type ProvisionDiff = {
  queues: { create: string[]; ok: string[] };
  labels: { create: LabelSpec[]; fix: LabelDrift[]; ok: string[] };
  webhook: WebhookDiff;
};

/** Cloudflare のキューの名前の決まり（英小文字・数字・`-`。終わりを足して 63 字まで） */
const QUEUE_PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const QUEUE_NAME_MAX = 63;

const prefixErrors = (queuePrefix: string): string[] => {
  const longest = Math.max(...QUEUE_SUFFIXES.map((s) => s.length));
  if (!QUEUE_PREFIX_RE.test(queuePrefix))
    return ["キューの名前の頭は、英小文字・数字・`-` だけにする（頭と終わりは `-` にしない）"];
  if (queuePrefix.length + longest > QUEUE_NAME_MAX)
    return [`キューの名前の頭が長すぎる（終わりを足して ${QUEUE_NAME_MAX} 字まで）`];
  return [];
};

/** queuePrefix が null なら、キューは作らない（もう配ってある Worker の台帳に足すリポジトリ） */
export const inputErrors = (queuePrefix: string | null, workerUrl: string): string[] => {
  const errors = queuePrefix === null ? [] : prefixErrors(queuePrefix);
  let url: URL | null = null;
  try {
    url = new URL(workerUrl);
  } catch {
    url = null;
  }
  if (url === null || url.protocol !== "https:" || url.search !== "" || url.hash !== "")
    errors.push("Worker の URL は https:// で始まる URL にする（? と # を付けない）");
  return errors;
};

const normalizeUrl = (url: string): string => url.trim().replace(/(?<!\/)\/+$/u, "");

/** 入力は inputErrors で確かめた後に渡す */
export const desiredSet = (
  queuePrefix: string | null,
  workerUrl: string,
  webhook = true,
): Desired => ({
  queues: queuePrefix === null ? [] : QUEUE_SUFFIXES.map((suffix) => `${queuePrefix}${suffix}`),
  labels: LABEL_SPECS,
  webhook: webhook
    ? { url: `${normalizeUrl(workerUrl)}/github`, contentType: "json", events: WEBHOOK_EVENTS }
    : null,
});

const webhookProblems = (spec: WebhookSpec, hook: CurrentWebhook): string[] => {
  const problems: string[] = [];
  if (!hook.active) problems.push("止まっている（active が false）");
  if (hook.contentType !== spec.contentType)
    problems.push(`Content type が ${hook.contentType}（${spec.contentType} にする）`);
  const have = new Set(hook.events);
  const want = new Set(spec.events);
  const missing = spec.events.filter((e) => !have.has(e));
  const extra = hook.events.filter((e) => !want.has(e));
  if (missing.length > 0) problems.push(`足りない出来事: ${missing.join("・")}`);
  if (extra.length > 0) problems.push(`余分な出来事: ${extra.join("・")}`);
  return problems;
};

export const diffProvision = (desired: Desired, current: Current): ProvisionDiff => {
  const queueSet = new Set(current.queues);
  const queues = {
    create: desired.queues.filter((q) => !queueSet.has(q)),
    ok: desired.queues.filter((q) => queueSet.has(q)),
  };

  const labelByName = new Map(current.labels.map((l) => [l.name, l]));
  const labels: ProvisionDiff["labels"] = { create: [], fix: [], ok: [] };
  for (const spec of desired.labels) {
    const cur = labelByName.get(spec.name);
    if (cur === undefined) labels.create.push(spec);
    else if (
      cur.color.toLowerCase() !== spec.color.toLowerCase() ||
      (cur.description ?? "") !== spec.description
    )
      labels.fix.push({ spec, current: cur });
    else labels.ok.push(spec.name);
  }

  return { queues, labels, webhook: webhookDiff(desired.webhook, current.webhooks) };
};

const webhookDiff = (spec: WebhookSpec | null, hooks: readonly CurrentWebhook[]): WebhookDiff => {
  if (spec === null) return { state: "skip" };
  const target = normalizeUrl(spec.url);
  const same = hooks.filter((h) => normalizeUrl(h.url) === target);
  const [first] = same;
  if (first === undefined) return { state: "create", spec };
  const fit = same.find((h) => webhookProblems(spec, h).length === 0);
  if (fit !== undefined) return { state: "ok", id: fit.id };
  return { state: "drift", id: first.id, problems: webhookProblems(spec, first) };
};

/** Webhook のずれは人が直すので数えない */
export const pendingCount = (diff: ProvisionDiff): number =>
  diff.queues.create.length +
  diff.labels.create.length +
  diff.labels.fix.length +
  (diff.webhook.state === "create" ? 1 : 0);

const webhookLines = (w: WebhookDiff, verb: string): string[] => {
  if (w.state === "skip") return ["  - 作らない（--no-webhook。GitHub App の Webhook で受ける）"];
  if (w.state === "create")
    return [
      `  - ${verb}: ${w.spec.url}（Content type ${w.spec.contentType}・出来事 ${w.spec.events.join("・")}。秘密の値は環境変数 GITHUB_WEBHOOK_SECRET から渡す）`,
    ];
  if (w.state === "ok") return [`  - ある: id ${w.id}`];
  return [
    `  - ずれている（直さない。人が GitHub の画面で直す）: id ${w.id}`,
    ...w.problems.map((p) => `    - ${p}`),
  ];
};

const countLine = (n: number, apply: boolean): string => {
  if (n === 0) return "作る・直すものはない。";
  return apply
    ? `作る・直すもの: ${n} 件。`
    : `作る・直すもの: ${n} 件。作るときは --apply を付けて流す。`;
};

/** 秘密の値は受け取らない（出力に入りようがない）。apply でも「作った」とは書かない（結果は道具が別に出す） */
export const renderPlan = (repo: string, diff: ProvisionDiff, apply: boolean): string => {
  const verb = apply ? "作る" : "作る（dry-run。作らない）";
  const lines: string[] = [`対象のリポジトリ: ${repo}`, "", "キュー:"];
  for (const q of diff.queues.create) lines.push(`  - ${verb}: ${q}`);
  for (const q of diff.queues.ok) lines.push(`  - ある: ${q}`);

  lines.push("ラベル:");
  for (const l of diff.labels.create)
    lines.push(`  - ${verb}: ${l.name}（色 ${l.color}・説明「${l.description}」）`);
  for (const { spec, current } of diff.labels.fix) {
    const fixVerb = apply ? "直す" : "直す（dry-run。直さない）";
    lines.push(
      `  - ${fixVerb}: ${spec.name}（色 ${current.color} → ${spec.color}・説明「${current.description ?? ""}」→「${spec.description}」）`,
    );
  }
  for (const name of diff.labels.ok) lines.push(`  - ある: ${name}`);

  lines.push(
    "Webhook:",
    ...webhookLines(diff.webhook, verb),
    "",
    countLine(pendingCount(diff), apply),
  );
  return lines.join("\n");
};
