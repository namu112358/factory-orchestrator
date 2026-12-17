/**
 * 新しいリポジトリに係を入れるときの一式（キュー・ラベル・Webhook）の、あるべき形と、今あるものとの差分（Issue #349）。
 * 外の API は読まない（今あるものは引数で受ける）。読み書きするのは scripts/provision-repository.ts。
 * 手順は docs/add-repository.md。
 *
 * - キュー: 名前の頭（QUEUE_PREFIX と同じ意味）に、src/core/queues.ts の QUEUE_SUFFIXES の終わりを付けた 4 つ。
 * - ラベル: src/core/labels.ts の LABEL_SPECS（色と説明は flow.json の labels）。
 * - Webhook: README の「GitHub の Webhook を置く」と同じ形（送り先 `<Worker の URL>/github`・json・6 つの出来事）。
 *   今ある Webhook は送り先の URL で見分ける。秘密の値は、この形に入れない（作るときに道具が別に渡す）。
 */
import { LABEL_SPECS, type LabelSpec } from "./labels.ts";
import { QUEUE_SUFFIXES } from "./queues.ts";

/** Webhook で選ぶ出来事（README の「GitHub の Webhook を置く」と同じ） */
export const WEBHOOK_EVENTS: readonly string[] = [
  "issues",
  "pull_request",
  "pull_request_review",
  "issue_comment",
  "check_run",
  "check_suite",
];

export type WebhookSpec = { url: string; contentType: "json"; events: readonly string[] };

/** あるべき一式 */
export type Desired = {
  queues: readonly string[];
  labels: readonly LabelSpec[];
  webhook: WebhookSpec;
};

/** 今あるラベル（GitHub の答えから、名前・色・説明だけ） */
export type CurrentLabel = { name: string; color: string; description: string | null };

/** 今ある Webhook（GitHub の答えから。秘密の値は持たない） */
export type CurrentWebhook = {
  id: number;
  url: string;
  contentType: string;
  events: readonly string[];
  active: boolean;
};

/** 今ある一式 */
export type Current = {
  queues: readonly string[];
  labels: readonly CurrentLabel[];
  webhooks: readonly CurrentWebhook[];
};

/** ずれているラベル（今の値と、あるべき値） */
export type LabelDrift = { spec: LabelSpec; current: CurrentLabel };

export type WebhookDiff =
  | { state: "create"; spec: WebhookSpec }
  | { state: "ok"; id: number }
  | { state: "drift"; id: number; problems: string[] };

/** 差分。create は作る・fix は直す（ラベルの色・説明）・ok は足りている */
export type ProvisionDiff = {
  queues: { create: string[]; ok: string[] };
  labels: { create: LabelSpec[]; fix: LabelDrift[]; ok: string[] };
  webhook: WebhookDiff;
};

/** キューの名前の頭の形（Cloudflare のキューの名前: 英小文字・数字・`-`。終わりを足して 63 字まで） */
const QUEUE_PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const QUEUE_NAME_MAX = 63;

/** 入力（キューの名前の頭・Worker の URL）の誤り。空なら使える */
export const inputErrors = (queuePrefix: string, workerUrl: string): string[] => {
  const errors: string[] = [];
  const longest = Math.max(...QUEUE_SUFFIXES.map((s) => s.length));
  if (!QUEUE_PREFIX_RE.test(queuePrefix))
    errors.push("キューの名前の頭は、英小文字・数字・`-` だけにする（頭と終わりは `-` にしない）");
  else if (queuePrefix.length + longest > QUEUE_NAME_MAX)
    errors.push(`キューの名前の頭が長すぎる（終わりを足して ${QUEUE_NAME_MAX} 字まで）`);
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

/** 送り先の URL を比べる形にする（終わりの / を外す） */
const normalizeUrl = (url: string): string => url.trim().replace(/\/+$/, "");

/** あるべき一式。入力は inputErrors で確かめた後に渡す */
export const desiredSet = (queuePrefix: string, workerUrl: string): Desired => ({
  queues: QUEUE_SUFFIXES.map((suffix) => `${queuePrefix}${suffix}`),
  labels: LABEL_SPECS,
  webhook: {
    url: `${normalizeUrl(workerUrl)}/github`,
    contentType: "json",
    events: WEBHOOK_EVENTS,
  },
});

/** Webhook がずれている所（空なら合っている） */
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

/** あるべき一式と今あるものを比べる */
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

  const target = normalizeUrl(desired.webhook.url);
  const same = current.webhooks.filter((h) => normalizeUrl(h.url) === target);
  let webhook: WebhookDiff;
  if (same.length === 0) webhook = { state: "create", spec: desired.webhook };
  else {
    const fit = same.find((h) => webhookProblems(desired.webhook, h).length === 0);
    if (fit !== undefined) webhook = { state: "ok", id: fit.id };
    else {
      const first = same[0]!;
      webhook = { state: "drift", id: first.id, problems: webhookProblems(desired.webhook, first) };
    }
  }
  return { queues, labels, webhook };
};

/** 作る・直す数（0 なら一式がそろっている。Webhook のずれは人が直すので数えない） */
export const pendingCount = (diff: ProvisionDiff): number =>
  diff.queues.create.length +
  diff.labels.create.length +
  diff.labels.fix.length +
  (diff.webhook.state === "create" ? 1 : 0);

/**
 * 差分を人が読む文にする。秘密の値は受け取らない（出力に入りようがない）。
 * apply が false（dry-run）なら「作る」、true なら「作った」とは書かず、これからすることとして並べる
 * （結果は道具が別に出す）。
 */
export const renderPlan = (repo: string, diff: ProvisionDiff, apply: boolean): string => {
  const verb = apply ? "作る" : "作る（dry-run。作らない）";
  const lines: string[] = [`対象のリポジトリ: ${repo}`, ""];

  lines.push("キュー:");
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

  lines.push("Webhook:");
  const w = diff.webhook;
  if (w.state === "create")
    lines.push(
      `  - ${verb}: ${w.spec.url}（Content type ${w.spec.contentType}・出来事 ${w.spec.events.join("・")}。秘密の値は環境変数 GITHUB_WEBHOOK_SECRET から渡す）`,
    );
  else if (w.state === "ok") lines.push(`  - ある: id ${w.id}`);
  else {
    lines.push(`  - ずれている（直さない。人が GitHub の画面で直す）: id ${w.id}`);
    for (const p of w.problems) lines.push(`    - ${p}`);
  }

  lines.push("");
  const n = pendingCount(diff);
  lines.push(
    n === 0
      ? "作る・直すものはない。"
      : apply
        ? `作る・直すもの: ${n} 件。`
        : `作る・直すもの: ${n} 件。作るときは --apply を付けて流す。`,
  );
  return lines.join("\n");
};
