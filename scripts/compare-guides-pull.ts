/**
 * docs/jobs/refine.md を変えた PR で、手順書の新旧を見本で 1 回ずつ流して比べ、表を PR のコメントに残す。
 *
 *   node --experimental-strip-types --no-warnings scripts/compare-guides-pull.ts --pull <PR の番号>
 *
 * 人と進めるセッションが、レビューの通った後に 1 回流す（AGENTS.md）。結果が悪くても流せなくても、終了コードは 0 で、チェックも付けない
 * （PR を止めない）。PR は公開されるので、モデルの返事と標準エラーは載せず、決まった文だけを出す。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { positive, readArgs } from "./args.ts";
import { jobsOf, readSamples, runAll } from "./compare-guides.ts";
import { commitOf, guidesAt } from "./guide-trial/guides.ts";
import { type Cut, type RefineSample, report, type Run } from "./guide-trial/judge.ts";
import { git } from "./guide-trial/place.ts";
import { Purse } from "./guide-trial/purse.ts";

const ROOT = resolve(import.meta.dirname, "..");
const GUIDE = "docs/jobs/refine.md";
const REPO = "repos/{owner}/{repo}";
const MODEL = "claude-sonnet-5-6";
/** 1 つの PR で使う額の上限（$）。前の版の組で使った額も足して数える */
const LIMIT = 4;
/** 1 回の上限（$）。平均（約 $0.19）の倍を超えても途中で切らない額 */
const BUDGET = 0.5;
/**
 * PR の残り（$）がこれより少なければ、片方の版しか流せず、比べにならないので始めない。1 回めの平均（約 $0.19）を払っても、
 * 2 回めを始められる額（guide-trial/purse.ts の LEAST と SLACK の合計の $0.35）が残るようにする
 */
const ENOUGH = 0.55;

/** オーケストレーターは `routines-metrics:` の印のあるコメントを、人の答えと数えない（src/github/core/schema.ts） */
const MARK =
  /^<!-- routines-metrics:compare-guides (before=[0-9a-f]{40} after=[0-9a-f]{40}) spent=(\d+\.\d\d) result=(yes|no) -->/u;

const WRITERS = new Set(["admin", "maintain", "write"]);

const REASONS: Record<Cut, string> = {
  total: "合計の上限に届いたので始めなかった",
  rest: "合計の上限の残りが足りず、途中で止まった",
  timeout: "時間切れ",
  claude: "Claude Code が誤りで終わった",
  place: "用意か採点で落ちた",
};

export type Ports = {
  /** `gh api` の引数と標準入力を渡し、標準出力を受ける。落ちたら投げる */
  gh: (args: readonly string[], input?: string) => string;
  /** commit が手元に無ければ取る。取れなければ投げる */
  fetchCommit: (sha: string) => void;
  samples: readonly RefineSample[];
};

type Past = { pair: string; spent: number; result: boolean };
type Comment = { body: string | null; user: { login: string; type: string } | null };
type Pull = {
  head: { sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
};

/** だれでも印を書けるので、書き込みの権限がある人か、入れた App の bot のものだけを読む */
function trusted({ user }: Comment, gh: Ports["gh"]): boolean {
  if (user === null) return false;
  if (user.type === "Bot") return true;
  const path = `${REPO}/collaborators/${encodeURIComponent(user.login)}/permission`;
  return WRITERS.has(gh([path, "--jq", ".permission"]).trim());
}

function commentsOf(pull: number, gh: Ports["gh"]): Comment[] {
  const all: Comment[] = [];
  for (let page = 1; ; page += 1) {
    const path = `${REPO}/issues/${pull}/comments?per_page=100&page=${page}`;
    const some = JSON.parse(gh([path])) as Comment[];
    all.push(...some);
    if (some.length < 100) return all;
  }
}

const pastOf = (pull: number, gh: Ports["gh"]): Past[] =>
  commentsOf(pull, gh).flatMap((comment) => {
    const [, pair = "", spent, result] = MARK.exec(comment.body ?? "") ?? [];
    if (spent === undefined || !trusted(comment, gh)) return [];
    return [{ pair, spent: Number(spent), result: result === "yes" }];
  });

const sum = (past: readonly Past[]): number => past.reduce((total, one) => total + one.spent, 0);

/** bubblewrap は、あっても、ユーザー名前空間を使えない所では動かないので、実際に隔離させてみる */
const TOOLS: readonly [string, string, string[]][] = [
  ["bubblewrap", "bwrap", ["--ro-bind", "/", "/", "--unshare-all", "true"]],
  ["socat", "socat", ["-V"]],
  ["Claude Code", "claude", ["--version"]],
];

function unready({ fetchCommit, samples }: Ports, commits: readonly string[]): string | null {
  const needed = process.platform === "darwin" ? TOOLS.slice(2) : TOOLS;
  // PATH から探す道具なので、GitHub の認証を渡さない
  const env = { PATH: process.env["PATH"] };
  const broken = needed.filter(
    ([, command, args]) => spawnSync(command, args, { env }).status !== 0,
  );
  if (broken.length > 0) return `${broken.map(([name]) => name).join("・")} を起こせない`;
  try {
    for (const commit of new Set([...commits, ...samples.map((s) => s.commit)]))
      fetchCommit(commit);
    return null;
  } catch (error) {
    console.error(error);
    return "手順書か見本の commit を origin から取れない";
  }
}

type Target = { before: string; after: string; pair: string; past: readonly Past[] };

/** 流さない PR なら、理由の文 */
function targetOf(pull: number, gh: Ports["gh"]): Target | string {
  const { head, base } = JSON.parse(gh([`${REPO}/pulls/${pull}`])) as Pull;
  if (head.repo?.full_name !== base.repo.full_name) return "fork の PR なので、流しません";
  const range = `${encodeURIComponent(base.ref)}...${head.sha}`;
  const before = gh([`${REPO}/compare/${range}`, "--jq", ".merge_base_commit.sha"]).trim();
  const blob = (ref: string) => gh([`${REPO}/contents/${GUIDE}?ref=${ref}`, "--jq", ".sha"]).trim();
  const [old, now] = [blob(before), blob(head.sha)];
  if (old === now) return `${GUIDE} の中身が変わっていないので、流しません`;
  const pair = `before=${old} after=${now}`;
  const past = pastOf(pull, gh);
  return past.some((one) => one.pair === pair && one.result)
    ? "同じ版の組の結果がもうあるので、流しません"
    : { before, after: head.sha, pair, past };
}

/** この回のコメントに書く口。2 回めからは書き替える。used: この回で使った額 */
function writerOf(pull: number, { pair, past }: Target, gh: Ports["gh"]) {
  let id: number | undefined;
  return ({ used, result, text }: { used: number; result: boolean; text: string }): string => {
    const spent = (Math.ceil(used * 100 - 1e-6) / 100).toFixed(2);
    const body = [
      `<!-- routines-metrics:compare-guides ${pair} spent=${spent} result=${result ? "yes" : "no"} -->`,
      `### \`${GUIDE}\` の新旧の比べ`,
      text,
      `この PR で使った額（分からない回は、その回の上限で数える）: $${(sum(past) + used).toFixed(2)}（上限 $${LIMIT}）。結果が悪くても、流せなくても、マージは止めません。`,
    ].join("\n\n");
    const [method, path] =
      id === undefined ? ["POST", `issues/${pull}/comments`] : ["PATCH", `issues/comments/${id}`];
    const args = ["-X", method, `${REPO}/${path}`, "--input", "-", "--jq", ".id"];
    id = Number(gh(args, JSON.stringify({ body })));
    return text;
  };
}

/** 落ちた理由は、決まった文に替える */
const plain = (run: Run): Run =>
  run.cut === undefined ? run : { ...run, error: REASONS[run.cut] };

/** 比べを流すか決めて流し、結果か流せなかった理由を PR のコメントに残す。返すのは、手元に出す文 */
export async function comparePull(pull: number, ports: Ports): Promise<string> {
  const target = targetOf(pull, ports.gh);
  if (typeof target === "string") return target;
  const { before, after, past } = target;
  const write = writerOf(pull, target, ports.gh);
  // セントに丸める。小数の誤差で、残りがちょうど $0.55 でも足りないと数えないため
  const left = Math.round((LIMIT - sum(past)) * 100) / 100;
  const reason =
    left >= ENOUGH ? unready(ports, [before, after]) : "この PR で使える額の残りが足りない";
  if (reason !== null)
    return write({ used: 0, result: false, text: `流せませんでした: ${reason}。` });
  const guides = { before: guidesAt(before), after: guidesAt(after) };
  // 途中でセッションが終わっても、払った額を忘れて上限を超えないように、先に残りを全部使ったことにしておく
  write({
    used: left,
    result: false,
    text: "見本を流しています。終わると表に替わります。",
  });
  const purse = new Purse(left);
  const options = { model: MODEL, jobs: 3, budget: BUDGET };
  const runs = await runAll(jobsOf(ports.samples, 1), guides, options, purse).catch(
    (error: unknown) => console.error(error),
  );
  if (!runs) {
    // 回を始めた後なら、まだ動いている回の額が分からないので、取り置いたままにする
    const used = purse.started ? left : 0;
    return write({ used, result: false, text: "流せませんでした: 回の用意か控えで落ちた。" });
  }
  // 片方の版しか流せていなければ比べになっていないので、残りの額で流し直せるように、結果があるとは数えない
  const ran = new Set(runs.filter((run) => run.error === undefined).map((run) => run.version));
  const result = ran.size === 2;
  const text = report(runs.map(plain));
  // コメントを書けなくても、払った結果を手元に残す
  console.log(text);
  write({ used: purse.spent, result, text });
  return "結果を PR のコメントに残しました";
}

/** PATH から探さない（PATH に置かれた別の gh に、GitHub の認証を渡さないため） */
const GH_PLACES = ["/usr/bin/gh", "/usr/local/bin/gh", "/opt/homebrew/bin/gh"];

/** gh は `{owner}/{repo}` を埋めるのに、PATH の git を動かし、認証の入った環境を渡す。元からある場所の git だけを使わせる */
const GH_PATH = "/usr/bin:/bin";

function ghApi(args: readonly string[], input = ""): string {
  const gh = GH_PLACES.find((path) => existsSync(path));
  if (gh === undefined) throw new Error(`gh が無い（探した場所: ${GH_PLACES.join("・")}）`);
  const { status, stdout, stderr } = spawnSync(gh, ["api", ...args], {
    cwd: ROOT,
    env: { ...process.env, PATH: GH_PATH },
    input,
    encoding: "utf8",
    maxBuffer: 2 ** 28,
  });
  if (status !== 0) throw new Error(`gh api ${args.join(" ")} が落ちた: ${stderr}`);
  return stdout;
}

function fetchMissing(sha: string): void {
  if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error(`commit の SHA でない: ${sha}`);
  try {
    commitOf(sha);
  } catch {
    // 全部の履歴がある clone で深さを絞ると、そこが浅くなる
    const shallow = git(ROOT, "rev-parse", "--is-shallow-repository").trim() === "true";
    git(ROOT, "fetch", "--no-tags", ...(shallow ? ["--depth=1"] : []), "origin", sha);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const usage = "compare-guides-pull.ts --pull <PR の番号>";
    const { values } = readArgs({ options: { pull: { type: "string" } } }, usage);
    const pull = positive("pull", values.pull ?? "");
    const ports = { gh: ghApi, fetchCommit: fetchMissing, samples: readSamples() };
    console.log(await comparePull(pull, ports));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
  }
}
