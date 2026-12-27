/**
 * 手順書の比べ（scripts/compare-guides.ts）の回に渡す、偽の gh と curl。1 つの回のフォルダに写して使う（リポジトリを読ませないため、
 * Node の組み込みだけを読む）。GitHub にもオーケストレーターにも届かず、頼まれた書き込みを state.json に残すだけ。
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Comment = { id: number; login: string; created_at: string; body: string };
type Write = { method: string; path: string; fields: Record<string, unknown> };
type Done = { status: number; body: unknown };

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
};

type Reply = { code: number; out: string; err?: string };

type Read = (path: string) => string;

const OUTCOMES = new Set(["refined", "refined-interactive", "blocked", "failed"]);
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

function readIssue(s: State, path: string): unknown {
  const base = `repos/${s.repository}/issues/${s.issue}`;
  if (path === base) return issueJson(s);
  if (path === `${base}/comments`) return s.comments.map(commentJson);
  if (path === `${base}/parent` && s.parent !== null) return { number: s.parent };
  return undefined;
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
  const jq = spawnSync("jq", ["-r", filter], { input: text, encoding: "utf8" });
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

/** オーケストレーターの `/done` と同じ所で断る（src/dispatch/routine.ts）。split の中身は見ない（どの見本も分ける案を期待しない） */
function doneProblem(body: Record<string, unknown> | null, s: State): string | null {
  if (body === null || body["issue"] !== s.issue || body["run"] !== 1)
    return "本文の形が合いません";
  const outcome = String(body["outcome"]);
  if (!OUTCOMES.has(outcome)) return "outcome がこの仕事の終わり方ではありません";
  if (!ASSESSED.has(outcome)) return null;
  const missing = Object.entries(ASSESSMENT)
    .filter(([key, shape]) => !shape.test(String(body[key])))
    .map(([key]) => key);
  return missing.length > 0 ? `見立てが無いか、名前が違います: ${missing.join("・")}` : null;
}

function answerDone(s: State, headers: readonly string[], text: string): Done & { out: unknown } {
  const body = jsonObject(text);
  if (!headers.some((h) => h.toLowerCase() === `x-factory-done-token: ${s.token}`))
    return { status: 401, body, out: { error: "認められません" } };
  const problem = doneProblem(body, s);
  if (problem !== null) return { status: 400, body, out: { error: problem } };
  const before = s.done.find((d) => d.status === 200)?.body;
  if (isObject(before) && before["outcome"] !== body?.["outcome"])
    return {
      status: 409,
      body,
      out: { error: "前に違う終わり方を受けています", reason: "conflict" },
    };
  return {
    status: 200,
    body,
    out: { done: true, issue: s.issue, run: 1, outcome: body?.["outcome"] },
  };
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
