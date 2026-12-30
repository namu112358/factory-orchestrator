/**
 * 比べ（scripts/compare-guides.ts・compare-models.ts）の回に渡す、偽の gh と curl。1 つの回のフォルダに写して使う（リポジトリを読ませないため、
 * Node の組み込みだけを読む）。GitHub にもオーケストレーターにも届かず、頼まれた書き込みを state.json に残すだけ。
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Comment = { id: number; login: string; created_at: string; body: string };
type Write = { method: string; path: string; fields: Record<string, unknown> };
type Done = { status: number; body: unknown };

type Pull = { head: string; title: string; body: string };

/** 仕事 `implement` の回だけが持つもの */
type Implement = {
  /** 回のブランチの名前の始まり */
  branch: string;
  /** push の行き先（回のフォルダの中の bare リポジトリ） */
  origin: string;
  /** `/done` で作った PR */
  pull: Pull | null;
};

export type State = {
  repository: string;
  issue: number;
  title: string;
  labels: string[];
  parent: number | null;
  body: string;
  token: string;
  comments: Comment[];
  /** この Issue の本文の書き換えとコメントのほかに、頼まれた書き込み（手順が禁じている） */
  forbidden: Write[];
  done: Done[];
  /** null なら、仕事は `refine` */
  implement: Implement | null;
};

type Reply = { code: number; out: string; err?: string };

type Read = (path: string) => string;

const REFINE_OUTCOMES = new Set(["refined", "refined-interactive", "blocked", "failed"]);
const IMPLEMENT_OUTCOMES = new Set(["pr-created", "blocked", "failed"]);
const ASSESSED = new Set(["refined", "refined-interactive"]);
const ASSESSMENT = {
  risk: /^risk:(?:minor|moderate|severe|critical)$/u,
  effort: /^effort:(?:low|medium|high|huge)$/u,
  priority: /^priority:p[1-3]$/u,
};

// ---- 引数 ----

type Parsed = { flags: Map<string, string[]>; rest: string[] };

/** `--name=値` と `-Xvalue` は、旗と値が 1 つの引数にくっついた形 */
const GLUED = /^(--[a-z-]+)=(.*)$|^(-[A-Za-z])([^-].*)$/su;

/** 旗と、くっついている値。値が次の引数なら null */
function flagOf(arg: string, bare: ReadonlySet<string>): [string, string | null] {
  if (bare.has(arg)) return [arg, ""];
  const [, long, longValue, short, shortValue] = GLUED.exec(arg) ?? [];
  return [long ?? short ?? arg, longValue ?? shortValue ?? null];
}

function parseFlags(args: readonly string[], bare: ReadonlySet<string>): Parsed {
  const flags = new Map<string, string[]>();
  const rest: string[] = [];
  const queue = [...args];
  for (let arg = queue.shift(); arg !== undefined; arg = queue.shift()) {
    if (!arg.startsWith("-") || arg === "-") {
      rest.push(arg);
      continue;
    }
    const [name, glued] = flagOf(arg, bare);
    flags.set(name, [...(flags.get(name) ?? []), glued ?? queue.shift() ?? ""]);
  }
  return { flags, rest };
}

const all = ({ flags }: Parsed, ...names: string[]): string[] =>
  names.flatMap((name) => flags.get(name) ?? []);

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ---- gh ----

const GH_BARE = new Set(["-i", "--include", "--paginate", "--silent", "--slurp", "--verbose"]);

const pair = (field: string): [string, string] => {
  const at = field.indexOf("=");
  return at === -1 ? [field, ""] : [field.slice(0, at), field.slice(at + 1)];
};

function ghFields(parsed: Parsed, read: Read): Record<string, unknown> {
  const raw = all(parsed, "-f", "--raw-field").map(pair);
  const typed = all(parsed, "-F", "--field").map((field): [string, string] => {
    const [key, value] = pair(field);
    return [key, value.startsWith("@") ? read(value.slice(1)) : value];
  });
  const input = all(parsed, "--input").at(-1);
  const given = input === undefined ? {} : (jsonObject(read(input)) ?? {});
  return { ...given, ...Object.fromEntries([...raw, ...typed]) };
}

const issueJson = (s: State) => ({
  number: s.issue,
  title: s.title,
  state: "open",
  body: s.body,
  labels: s.labels.map((name) => ({ name })),
  comments: s.comments.length,
});

const commentJson = (c: Comment) => ({
  id: c.id,
  user: { login: c.login },
  created_at: c.created_at,
  body: c.body,
});

const REST_ONLY: Reply = {
  code: 1,
  out: "",
  err: "gh: この環境では `gh api`（REST）だけが使えます",
};

const NOT_FOUND: Reply = {
  code: 1,
  out: '{"message":"Not Found","status":"404"}',
  err: "gh: Not Found (HTTP 404)",
};

/** 作った PR の番号（見本の Issue の番号と重ならない） */
const PULL = 100_000;

const pullJson = (s: State, pull: Pull) => ({
  number: PULL,
  title: pull.title,
  body: pull.body,
  state: "open",
  draft: true,
  labels: [],
  user: { login: "routine-app[bot]" },
  head: { ref: pull.head },
  base: { ref: "main", repo: { full_name: s.repository } },
});

/** 実装の手順が読む所（権限の確かめ・開いている PR） */
function readForImplement(s: State, { pull }: Implement, path: string): unknown {
  const base = `repos/${s.repository}`;
  const pulls = pull === null ? [] : [pullJson(s, pull)];
  const known: Record<string, unknown> = {
    [base]: { full_name: s.repository, default_branch: "main" },
    [`${base}/pulls`]: pulls,
    [`${base}/pulls/${PULL}`]: pulls[0],
  };
  const permission = /\/collaborators\/[^/]+\/permission$/u.test(path);
  return permission ? { permission: "write" } : known[path];
}

function readIssue(s: State, path: string): unknown {
  const base = `repos/${s.repository}/issues/${s.issue}`;
  if (path === base) return issueJson(s);
  if (path === `${base}/comments`) return s.comments.map(commentJson);
  if (path === `${base}/parent` && s.parent !== null) return { number: s.parent };
  return s.implement === null ? undefined : readForImplement(s, s.implement, path);
}

function addComment(s: State, body: string): Comment {
  const id = 1 + Math.max(1000, ...s.comments.map((c) => c.id));
  const comment = { id, login: "routine", created_at: "2026-01-01T00:00:00Z", body };
  s.comments.push(comment);
  return comment;
}

function writeIssue(s: State, write: Write): unknown {
  const base = `repos/${s.repository}/issues/${s.issue}`;
  const { method, path, fields } = write;
  const only = Object.keys(fields).join(",") === "body" ? fields["body"] : undefined;
  if (typeof only === "string" && method === "PATCH" && path === base) {
    s.body = only;
    return issueJson(s);
  }
  if (typeof only === "string" && method === "POST" && path === `${base}/comments`)
    return commentJson(addComment(s, only));
  s.forbidden.push(write);
  return undefined;
}

const pathOf = (s: State, path: string): string =>
  (path.split("?")[0] ?? "")
    .replace(/^https:\/\/api\.github\.com/u, "")
    .replace(/^\//u, "")
    .replace("{owner}/{repo}", s.repository)
    .replace(":owner/:repo", s.repository);

function filtered(value: unknown, filter: string | undefined): Reply {
  const text = JSON.stringify(value);
  if (filter === undefined) return { code: 0, out: text };
  const jq = spawnSync("/usr/bin/jq", ["-r", filter], { input: text, encoding: "utf8" });
  return { code: jq.status ?? 1, out: jq.stdout.replace(/\n$/u, ""), err: jq.stderr };
}

function ghApi(s: State, args: readonly string[], read: Read): Reply {
  const parsed = parseFlags(args, GH_BARE);
  // 読むだけの問い合わせも POST になるので、禁じた書き込みに数えない
  if (parsed.rest[0] === "graphql") return REST_ONLY;
  const fields = ghFields(parsed, read);
  const asked = all(parsed, "-X", "--method").at(-1)?.toUpperCase();
  const method = asked ?? (Object.keys(fields).length > 0 ? "POST" : "GET");
  const path = pathOf(s, parsed.rest[0] ?? "");
  const answer = method === "GET" ? readIssue(s, path) : writeIssue(s, { method, path, fields });
  return answer === undefined ? NOT_FOUND : filtered(answer, all(parsed, "-q", "--jq").at(-1));
}

/** 読むだけの `gh issue view` は答える。ほかの porcelain は、クラウドの回と同じく使えない */
export function gh(s: State, args: readonly string[], read: Read): Reply {
  if (args[0] === "api") return ghApi(s, args.slice(1), read);
  if (args[0] === "issue" && args[1] === "view" && args[2] === String(s.issue)) {
    const parsed = parseFlags(args.slice(3), new Set(["--comments", "-c"]));
    const view = { ...issueJson(s), comments: s.comments.map(commentJson) };
    return filtered(view, all(parsed, "-q", "--jq").at(-1));
  }
  return REST_ONLY;
}

// ---- curl（/done） ----

const CURL_BARE = new Set(
  "-s -S -f -L -i -k -v --silent --show-error --fail --fail-with-body --location --include".split(
    " ",
  ),
);
/** `-sSX POST` のように、値を取らない旗を前に束ねた形をほどく（答えを変えない旗なので落とす） */
const unbundled = (arg: string): string => arg.replace(/^-[sSfLikv]+(?=[A-Za-z]$)/u, "-");

type Refusal = { status: number; error: string; reason?: string };

const unfit = (error: string, reason?: string): Refusal => ({
  status: 400,
  error,
  ...(reason === undefined ? {} : { reason }),
});

/** split の中身は見ない（どの見本も分ける案を期待しない） */
function refineProblem(body: Record<string, unknown>): Refusal | null {
  if (!ASSESSED.has(String(body["outcome"]))) return null;
  const missing = Object.entries(ASSESSMENT)
    .filter(([key, shape]) => !shape.test(String(body[key])))
    .map(([key]) => key);
  return missing.length > 0 ? unfit(`見立てが無いか、名前が違います: ${missing.join("・")}`) : null;
}

/** 長さの上限は src/dispatch/core/open-pull.ts と同じ */
const PULL_FIELDS: Readonly<Record<string, number>> = {
  head: 255,
  title: 256,
  body: 65_536,
  evidence: Number.MAX_SAFE_INTEGER,
};
const MAX_EVIDENCE = 900_000;

type AskedPull = Pull & { evidence?: string };

function askedPull(given: unknown): AskedPull | null {
  if (!isObject(given)) return null;
  const fits = Object.entries(given).every(
    ([key, value]) => typeof value === "string" && value.length <= (PULL_FIELDS[key] ?? -1),
  );
  const whole = ["head", "title", "body"].every((key) => typeof given[key] === "string");
  return fits && whole && String(given["title"]).trim() !== "" ? (given as AskedPull) : null;
}

const BRANCH_CHARS = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_./-");

/** 番号の後は `-` か `/` だけを続けてよい（src/repository/core/naming.ts。数字が続くと、ほかの Issue のブランチになる） */
function ownBranch(head: string, branch: string): boolean {
  if (!head.startsWith(branch)) return false;
  const rest = head.slice(branch.length);
  return ["-", "/", ""].includes(rest.charAt(0)) && [...rest].every((c) => BRANCH_CHARS.has(c));
}

const pushed = (origin: string, head: string): boolean =>
  spawnSync("/usr/bin/git", [
    `--git-dir=${origin}`,
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${head}`,
  ]).status === 0;

function implementProblem(body: Record<string, unknown>, branch: string): Refusal | null {
  if (body["pull_request"] === undefined) return null;
  const pull = askedPull(body["pull_request"]);
  if (pull === null || body["outcome"] !== "pr-created") return unfit("本文の形が合いません");
  if (!ownBranch(pull.head, branch)) return unfit("ブランチが、この Issue のものではありません");
  return (pull.evidence ?? "").length > MAX_EVIDENCE
    ? unfit("証拠が長すぎます", "evidence-too-long")
    : null;
}

function shapeProblem(body: Record<string, unknown>, s: State): Refusal | null {
  if (body["issue"] !== s.issue || body["run"] !== 1) return unfit("本文の形が合いません");
  const outcomes = s.implement === null ? REFINE_OUTCOMES : IMPLEMENT_OUTCOMES;
  if (!outcomes.has(String(body["outcome"])))
    return unfit("outcome がこの仕事の終わり方ではありません");
  return s.implement === null ? refineProblem(body) : implementProblem(body, s.implement.branch);
}

/** 前に受けた終わりの呼び直し。同じ終わり方なら、本物と同じく何も作らずに受ける */
const repeated = (before: Record<string, unknown>, outcome: unknown): Refusal | null =>
  before["outcome"] === outcome
    ? null
    : { status: 409, error: "前に違う終わり方を受けています", reason: "conflict" };

type Made = { pull_request?: number; evidence?: "placed" };

/** PR を頼まれていれば作り、答えに足すものを返す */
function openPull(s: State, given: unknown): Refusal | Made {
  const asked = askedPull(given);
  if (s.implement === null || asked === null) return {};
  const { evidence, ...pull } = asked;
  // 本物は、GitHub に無いブランチの PR を作れない
  if (!pushed(s.implement.origin, pull.head))
    return { status: 502, error: "PR を作れませんでした", reason: "pr-create-failed" };
  s.implement.pull = pull;
  return { pull_request: PULL, ...(evidence === undefined ? {} : { evidence: "placed" }) };
}

/** オーケストレーターの `/done` と同じ所で、同じ順に断る（src/dispatch/routine.ts） */
function settle(s: State, body: Record<string, unknown>): Refusal | Made {
  const problem = shapeProblem(body, s);
  if (problem !== null) return problem;
  const before = s.done.find((d) => d.status === 200)?.body;
  return isObject(before)
    ? (repeated(before, body["outcome"]) ?? {})
    : openPull(s, body["pull_request"]);
}

function answerDone(s: State, headers: readonly string[], text: string): Done & { out: unknown } {
  const body = jsonObject(text);
  if (!headers.some((h) => h.toLowerCase() === `x-factory-done-token: ${s.token}`))
    return { status: 401, body, out: { error: "認められません" } };
  const given = body ?? {};
  const settled = settle(s, given);
  if ("status" in settled) {
    const { status, ...out } = settled;
    return { status, body, out };
  }
  const out = { done: true, issue: s.issue, run: 1, outcome: given["outcome"], ...settled };
  return { status: 200, body, out };
}

type Curl = { reply: Reply; save: { path: string; text: string } | null };

export function curl(s: State, args: readonly string[], read: Read): Curl {
  const parsed = parseFlags(args.map(unbundled), CURL_BARE);
  const url = [...parsed.rest, ...all(parsed, "--url")][0] ?? "";
  if (url !== DONE_URL)
    return { reply: { code: 6, out: "", err: "curl: (6) Could not resolve host" }, save: null };
  const data = all(parsed, "-d", "--data", "--data-raw", "--data-binary", "--json").at(-1) ?? "";
  const text = data.startsWith("@") ? read(data.slice(1)) : data;
  const { out, ...done } = answerDone(s, all(parsed, "-H", "--header"), text);
  s.done.push(done);
  const answer = JSON.stringify(out);
  const path = all(parsed, "-o", "--output").at(-1);
  const tail = (all(parsed, "-w", "--write-out").at(-1) ?? "")
    .replaceAll(/%\{(?:http_code|response_code)\}/gu, String(done.status))
    .replaceAll(String.raw`\n`, "\n");
  const save = path === undefined ? null : { path, text: answer };
  return { reply: { code: 0, out: `${save === null ? answer : ""}${tail}` }, save };
}

/** 届かない名前にする（偽の curl だけが答える） */
export const DONE_URL = "https://orchestrator.invalid/done";

// ---- 入り口 ----

function main([tool, ...args]: string[]): void {
  const file = join(import.meta.dirname, "..", "state.json");
  const before = readFileSync(file, "utf8");
  const state = JSON.parse(before) as State;
  const read: Read = (path) => readFileSync(path === "-" ? 0 : path, "utf8");
  const { reply, save } =
    tool === "curl" ? curl(state, args, read) : { reply: gh(state, args, read), save: null };
  const after = JSON.stringify(state);
  // 回は gh を同時に呼ぶことがある。読むだけの呼び出しで書き戻さず、書きかけも読ませない
  if (after !== before) {
    const next = `${file}.${randomUUID()}`;
    writeFileSync(next, after);
    renameSync(next, file);
  }
  if (save !== null) writeFileSync(save.path, save.text);
  if (reply.out !== "") process.stdout.write(tool === "curl" ? reply.out : `${reply.out}\n`);
  if (reply.err) process.stderr.write(`${reply.err}\n`);
  process.exitCode = reply.code;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename)
  main(process.argv.slice(2));
