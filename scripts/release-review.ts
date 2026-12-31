/**
 * 版を配る前に人がまとめて見る一覧を、版の PR のコメント 1 つに書く（main への push のたびに同じコメントを書き直す）。
 * 前の版からマージした PR を、本文の `区分:` の行（docs/jobs/classify.md）で分ける。
 *
 *   GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<repo> node --experimental-strip-types scripts/release-review.ts
 *
 * 版の PR の本文に書かないのは、release-please が本文を毎回作り直すため。
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  type ChangeKind,
  classificationOf,
  type PassedPolicy,
  passedPolicy,
} from "../src/flow/core/change-class.ts";

export type Merged = {
  number: number;
  title: string;
  body: string;
  undo: Undo;
  policy: PassedPolicy;
};

/** 取り消したら D1 は戻らない印は、マイグレーションを含むかを確かめられたときだけ付ける */
export type Undo = { result: "戻せる" | "衝突する" | "不明"; migration: boolean };

export const MARKER = "<!-- factory:release-review -->";
/** release.yml の GITHUB_TOKEN で書くコメントの作者。印だけでは、ほかの人が同じ印のコメントを置ける */
const AUTHOR = "github-actions[bot]";

/** squash の commit の題の終わりの `(#<番号>)` */
export const pullNumbers = (messages: readonly string[]): number[] => [
  ...new Set(
    messages.flatMap((message) => {
      const m = /\(#(\d+)\)$/u.exec(message.split("\n", 1)[0]!.trim());
      return m === null ? [] : [Number(m[1])];
    }),
  ),
];

const ROOT = resolve(import.meta.dirname, "..");

type Ran = { status: number | null; out: string };

const gitIn =
  (cwd: string) =>
  (...args: string[]): Ran => {
    const ran = spawnSync("/usr/bin/git", args, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 10_000,
    });
    // 起動できなかったときは、stdout が null になる
    return { status: ran.status, out: (ran.stdout ?? "").trim() };
  };

/** 1 本だけ取り消してみた結果。終わりの番号が 0 と 1 のほかは、試せていない */
const attempt = (git: ReturnType<typeof gitIn>, sha: string, head: string): Undo["result"] => {
  const merged = git("merge-tree", "--write-tree", `--merge-base=${sha}`, head, `${sha}^`);
  if (merged.status === 1) return "衝突する";
  if (merged.status !== 0) return "不明";
  // もう取り消してある PR などは、衝突しなくても、取り消しで戻るものが無い
  return git("diff", "--quiet", head, merged.out).status === 1 ? "戻せる" : "不明";
};

/** その commit だけを head から取り消したときに衝突するかを、作業の木を変えずに試す */
export const undoOf = (sha: string, head: string, cwd = ROOT): Undo => {
  const git = gitIn(cwd);
  const parent = `${sha}^`;
  const known =
    [sha, head].every((s) => /^[0-9a-f]{40}$/u.test(s)) &&
    // 浅い clone で親が無いときも、merge-tree は衝突と同じ 1 で終わるので、先に確かめる
    [sha, parent, head].every((rev) => git("cat-file", "-e", `${rev}^{commit}`).status === 0);
  if (!known) return { result: "不明", migration: false };
  const changed = git("diff", "--quiet", parent, sha, "--", "migrations/*.sql").status;
  if (changed === 1) return { result: attempt(git, sha, head), migration: true };
  // マイグレーションを確かめられないまま「戻せる」と出すと、D1 も戻るように読める
  return { result: changed === 0 ? attempt(git, sha, head) : "不明", migration: false };
};

const mark = ({ result, migration }: Undo): string =>
  migration ? `${result}・D1 は戻らない` : result;

const policyMark = (policy: PassedPolicy): string => {
  if (policy === "なし") return "";
  return policy === "不明" ? "方針は不明" : `方針 ${policy.id}`;
};

/** 表の外で、番号の後に付ける印 */
const marks = ({ undo, policy }: Merged): string =>
  [mark(undo), policyMark(policy)].filter((s) => s !== "").join("・");

/** PR の題と理由は誰かの書いた文なので、書式・HTML・人への知らせ（@）として働かせない */
const plain = (s: string): string =>
  s
    .replaceAll(/[\\`*_[\]<>|~]/gu, String.raw`\$&`)
    .replaceAll("&", "&amp;")
    .replaceAll("@", "@\u200B")
    .replaceAll("://", ":\u200B//")
    .replaceAll(/www(?=\.)/giu, "$&\u200B");

/** 押すと、Issue の下書きが開く。コメントの字数の上限があるので、本文は URL に入れず雛形に任せる */
const missed = (repository: string, number: number): string => {
  const query = new URLSearchParams({
    template: "task.md",
    title: `#${number} を止めるべきだった`,
  });
  return `[止めるべきだった](https://github.com/${repository}/issues/new?${query.toString()})`;
};

type Row = Merged & { reason: string; missed: string };

const table = (rows: readonly Row[]): string =>
  [
    "| PR | 変更 | 何が変わるか | 取り消し | 方針 | 違ったら |",
    "| -- | -- | -- | -- | -- | -- |",
    ...rows.map(
      (r) =>
        `| #${r.number} | ${plain(r.title)} | ${plain(r.reason)} | ${mark(r.undo)} | ${policyMark(r.policy)} | ${r.missed} |`,
    ),
  ].join("\n");

const folded = (summary: string, content: string): string =>
  `<details>\n<summary>${summary}</summary>\n\n${content}\n\n</details>`;

/** 節の外側。中身は、収まるなら表、収まらなければ番号だけ */
type Section = { wrap: (content: string) => string; full: string; short: string };

const section = (rows: readonly Row[], wrap: Section["wrap"], full = table(rows)): Section[] => {
  if (rows.length === 0) return [];
  const numbers = rows.map((r) => `#${r.number}（${marks(r)}）`).join(" ");
  return [{ wrap, full, short: `（長いので番号だけ）${numbers}` }];
};

/** GitHub のコメントは 65,536 字まで。超えると書き込みごと断られるので、後から足す行の分も空けておく */
const LIMIT = 65_000;

/** 上限に収まるまで、後ろ（軽い区分）の節から順に番号だけにする。どの PR も番号は落とさない */
const fitted = (sections: readonly Section[], room: number): string[] => {
  const full = sections.map((s) => s.wrap(s.full));
  const short = sections.map((s) => s.wrap(s.short));
  for (let kept = sections.length; kept > 0; kept -= 1) {
    const out = [...full.slice(0, kept), ...short.slice(kept)];
    if (out.join("\n\n").length <= room) return out;
  }
  return short;
};

/** direct は、題に PR の番号が無い commit の数（一覧から黙って落とさない） */
export const reviewComment = (pulls: readonly Merged[], repository: string, direct = 0): string => {
  const read = pulls.map((p) => ({
    ...p,
    found: classificationOf(p.body),
    missed: missed(repository, p.number),
  }));
  const of = (kind: ChangeKind): Row[] =>
    read.filter((p) => p.found?.kind === kind).map((p) => ({ ...p, reason: p.found!.reason }));
  const [big, guard, risky] = [of("大きい"), of("守りを弱める"), of("リスクが高い")];
  const [heavy, cost] = [of("重いが取り消せる"), of("費用が増える")];
  const [small, same] = [of("小さい"), of("変わらない")];
  const unknown = read.filter((p) => p.found === undefined).map((p) => ({ ...p, reason: "" }));
  const head = [
    `${MARKER}\n## 配る前に見る変更`,
    "マージの前に聞いてほしかったものがあれば、右の「止めるべきだった」を押してください（Issue の下書きが開きます）。無ければ、何もしなくて配れます。",
    "「取り消し」は、その PR を 1 本だけ、この一覧の末尾の main から取り消してみた結果です。「戻せる」は衝突しないという意味だけで、取り消した後に検査が通ることも、ほかの PR と続けて取り消せることも示しません。「D1 は戻らない」は、マイグレーションを含むので、取り消してもデータベースは元に戻らないという意味です。「不明」は、試せなかったものか、取り消しても main が変わらないもの（もう取り消してある PR など）で、「D1 は戻らない」が無くても、マイグレーションを含むことがあります。",
    "「方針」と ID の印は、区分だけなら Approve を待つはずの PR を、承認済みの方針の範囲内と AI が判定して待たせなかった、という意味です。判定の誤りは機械では止まらないので、範囲に収まっているかを見てください。番人のパス（CODEOWNERS）に触る PR は、この印があっても Approve を待っています。「方針は不明」は、判定のチェックを読めなかったものです。",
    ...(direct === 0
      ? []
      : [`PR の番号が無い commit が ${direct} 件あり、この一覧には入っていません。`]),
    big.length === 0
      ? "区分が「大きい」の PR はありません（下のほかの区分に、使う人に見える変更が混ざっていることがあります）。"
      : `使う人にとって大きい変更が ${big.length} 件あります。変更前後の証拠は、それぞれの PR にあります。`,
  ].join("\n\n");
  const sections = [
    ...section(big, (content) => content),
    ...section(
      guard,
      (content) =>
        `### 守りを弱める・権限や払うお金の上限を広げる変更（${guard.length} 件）\n\n${content}`,
    ),
    ...section(risky, (content) => `### リスクが高い変更（${risky.length} 件）\n\n${content}`),
    ...section(heavy, (content) => `### 重いが取り消せる変更（${heavy.length} 件）\n\n${content}`),
    ...section(cost, (content) => `### 費用が増える変更（${cost.length} 件）\n\n${content}`),
    ...section(
      unknown,
      (content) =>
        folded(
          `区分の無い PR（${unknown.length} 件。大きい変更が混ざっていることがある）`,
          content,
        ),
      unknown.map((p) => `- #${p.number}（${marks(p)}） ${plain(p.title)} ${p.missed}`).join("\n"),
    ),
    // AI が軽い区分に付け間違えた PR を、人が見つけられるように、数だけにせず全部並べる
    ...section(small, (content) => folded(`小さい変更（${small.length} 件）`, content)),
    ...section(same, (content) => folded(`動きの変わらない変更（${same.length} 件）`, content)),
  ];
  return `${[head, ...fitted(sections, LIMIT - head.length)].join("\n\n")}\n`;
};

type Query = Record<string, string>;
export type Api = <T>(
  path: string,
  query?: Query,
  init?: { method: string; body: unknown },
) => Promise<T>;

/** path に入れる GitHub の答えの値は、送り先の道を変えないよう、呼ぶ側で Number か encodeURIComponent に通す */
export const api = (repository: string, token: string, fetcher: typeof fetch): Api => {
  if (!/^(?!\.)[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/u.test(repository)) {
    throw new Error("GITHUB_REPOSITORY は owner/repo の形にする");
  }
  const [owner = "", name = ""] = repository.split("/");
  const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  return async <T>(
    path: string,
    query: Query = {},
    init?: { method: string; body: unknown },
  ): Promise<T> => {
    const url = new URL(`${base}/${path}`);
    url.search = new URLSearchParams(query).toString();
    const response = await fetcher(url.href, {
      method: init?.method ?? "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...(init === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${path}: HTTP ${response.status}`);
    return (await response.json()) as T;
  };
};

const PAGE = 100;

const allPages = async <T>(read: (query: Query) => Promise<T[]>): Promise<T[]> => {
  const out: T[] = [];
  for (let page = 1; ; page += 1) {
    const items = await read({ per_page: String(PAGE), page: String(page) });
    out.push(...items);
    if (items.length < PAGE) return out;
  }
};

type Commit = { sha: string; commit: { message: string } };
type Pull = { title: string; body: string | null; head: { sha: string } };
type Checks = {
  check_runs: { name: string; conclusion: unknown; app: { slug: string }; output: Output }[];
};
type Output = { summary: unknown };
type VersionPull = { number: number; head: { ref: string }; user: { login: string } };
type Comment = { id: number; body?: string; user: { login: string } | null };

/** 前の版のタグ。release-please が、版の PR で書き換える */
export const lastTag = (): string => {
  const manifest = readFileSync(
    new URL("../.release-please-manifest.json", import.meta.url),
    "utf8",
  );
  return `v${(JSON.parse(manifest) as { ".": string })["."]}`;
};

/** src/flow/core/rules.ts の値と同じ（テストが確かめる）。読み込むと、依存を入れていない一覧のジョブで動かない */
const APPROVAL_CHECK_NAME = "merge-approval";
const APP_SLUG = "n-factory-orchestrator";

/** 本文の `方針:` の行は、待たなかった PR にも書けるので、App のチェックで見る。読めなくても、一覧は作る */
const policyFor = async (call: Api, { head }: Pull): Promise<PassedPolicy> => {
  try {
    const { check_runs: runs } = await call<Checks>(
      `commits/${encodeURIComponent(head.sha)}/check-runs`,
      { check_name: APPROVAL_CHECK_NAME, filter: "latest", per_page: String(PAGE) },
    );
    // 同じ名前のチェックは、ほかの App やワークフローも付けられる
    const own = runs.find((r) => r.name === APPROVAL_CHECK_NAME && r.app.slug === APP_SLUG);
    return passedPolicy(own?.conclusion, own?.output.summary);
  } catch {
    return "不明";
  }
};

/** 一覧に出す PR。取り消しは、一覧の末尾の commit から試す */
const mergedPulls = async (
  call: Api,
  commits: readonly Commit[],
  cwd: string,
): Promise<Merged[]> => {
  const head = commits.at(-1)?.sha ?? "";
  const pulls: Merged[] = [];
  for (const number of pullNumbers(commits.map((c) => c.commit.message))) {
    const pull = await call<Pull>(`pulls/${number}`);
    const own = commits.filter((c) => pullNumbers([c.commit.message])[0] === number);
    // 同じ番号の commit が 2 つ以上あると、1 つだけ試しても PR を取り消した結果にならない
    const undo = undoOf(own.length === 1 ? own[0]!.sha : "", head, cwd);
    const policy = await policyFor(call, pull);
    pulls.push({ number, title: pull.title, body: pull.body ?? "", undo, policy });
  }
  return pulls;
};

/** 版の PR が開いていなければ何もしない（版を出した直後の push など） */
export const writeReview = async (
  repository: string,
  tag: string,
  token: string,
  { fetcher, cwd = ROOT }: { fetcher: typeof fetch; cwd?: string },
): Promise<string> => {
  const call = api(repository, token, fetcher);
  const open = await allPages((paging) =>
    call<VersionPull[]>("pulls", { state: "open", base: "main", ...paging }),
  );
  const version = open.find(
    (p) => p.head.ref.startsWith("release-please--") && p.user.login === AUTHOR,
  );
  if (version === undefined) return "版の PR が無い";

  const commits = await allPages(async (paging) => {
    const found = await call<{ commits: Commit[] }>(
      `compare/${encodeURIComponent(tag)}...main`,
      paging,
    );
    return found.commits;
  });
  const messages = commits.map((c) => c.commit.message);
  const pulls = await mergedPulls(call, commits, cwd);
  const thread = `issues/${Number(version.number)}/comments`;
  const comments = await allPages((paging) => call<Comment[]>(thread, paging));
  const mine = comments.find((c) => c.user?.login === AUTHOR && c.body?.startsWith(MARKER));
  const direct = messages.filter((m) => pullNumbers([m]).length === 0).length;
  // 書き直しが落ちて前の一覧が残ったときに、古いと分かるようにする
  const upTo = commits.at(-1)?.sha.slice(0, 7);
  const range = upTo === undefined ? "前の版からの変更はありません。" : `${upTo} までの一覧です。`;
  const body = { body: `${reviewComment(pulls, repository, direct)}\n${range}\n` };
  await (mine === undefined
    ? call(thread, {}, { method: "POST", body })
    : call(`issues/comments/${Number(mine.id)}`, {}, { method: "PATCH", body }));
  return `#${version.number} に ${pulls.length} 件の PR から書いた`;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const { GITHUB_REPOSITORY: repository, GH_TOKEN: token } = process.env;
    if (!repository || !token) throw new Error("GITHUB_REPOSITORY と GH_TOKEN が要る");
    console.log(await writeReview(repository, lastTag(), token, { fetcher: fetch }));
  } catch (error) {
    // 改行を残すと、GitHub の答えの値で、ログに別の行（Actions のコマンド）を作れる
    console.error(String(error).replaceAll(/[\r\n]/gu, " "));
    process.exitCode = 1;
  }
}
