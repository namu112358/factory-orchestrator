/**
 * 版を配る前に人がまとめて見る一覧を、版の PR のコメント 1 つに書く（main への push のたびに同じコメントを書き直す）。
 * 前の版からマージした PR を、本文の `区分:` の行（docs/jobs/classify.md）で分ける。
 *
 *   GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<repo> node --experimental-strip-types scripts/release-review.ts
 *
 * 版の PR の本文に書かないのは、release-please が本文を毎回作り直すため。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { type ChangeKind, classificationOf, passedPolicy } from "../src/flow/core/change-class.ts";

export type Merged = {
  number: number;
  title: string;
  body: string;
  /** 持ち主の Approve を待たせなかった、承認済みの方針の ID */
  policy?: string | undefined;
};

export const MARKER = "<!-- factory:release-review -->";
/** release.yml の GITHUB_TOKEN で書くコメントの作者。印だけでは、ほかの人が同じ印のコメントを置ける */
const AUTHOR = "github-actions[bot]";

/** 依存を入れずに流すので、rules.ts（valibot を読む）の APPROVAL_CHECK_NAME は使えない */
const APPROVAL_CHECK = "merge-approval";

/** squash の commit の題の終わりの `(#<番号>)` */
export const pullNumbers = (messages: readonly string[]): number[] => [
  ...new Set(
    messages.flatMap((message) => {
      const m = /\(#(\d+)\)$/u.exec(message.split("\n", 1)[0]!.trim());
      return m === null ? [] : [Number(m[1])];
    }),
  ),
];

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
    "| PR | 変更 | 何が変わるか | 違ったら |",
    "| -- | -- | -- | -- |",
    ...rows.map((r) => {
      const by = r.policy === undefined ? "" : `**方針 ${plain(r.policy)} で、Approve なし** `;
      return `| #${r.number} | ${plain(r.title)} | ${by}${plain(r.reason)} | ${r.missed} |`;
    }),
  ].join("\n");

const folded = (summary: string, content: string): string =>
  `<details>\n<summary>${summary}</summary>\n\n${content}\n\n</details>`;

/** 節の外側。中身は、収まるなら表、収まらなければ番号だけ */
type Section = { wrap: (content: string) => string; full: string; short: string };

const section = (rows: readonly Row[], wrap: Section["wrap"], full = table(rows)): Section[] => {
  if (rows.length === 0) return [];
  const numbers = rows
    .map((r) => `#${r.number}${r.policy === undefined ? "" : "（方針）"}`)
    .join(" ");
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
  const [cost, small, same] = [of("費用が増える"), of("小さい"), of("変わらない")];
  const unknown = read.filter((p) => p.found === undefined).map((p) => ({ ...p, reason: "" }));
  const head = [
    `${MARKER}\n## 配る前に見る変更`,
    "マージの前に聞いてほしかったものがあれば、右の「止めるべきだった」を押してください（Issue の下書きが開きます）。無ければ、何もしなくて配れます。",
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
    ...section(cost, (content) => `### 費用が増える変更（${cost.length} 件）\n\n${content}`),
    ...section(
      unknown,
      (content) =>
        folded(
          `区分の無い PR（${unknown.length} 件。大きい変更が混ざっていることがある）`,
          content,
        ),
      unknown.map((p) => `- #${p.number} ${plain(p.title)} ${p.missed}`).join("\n"),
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

type Pull = { title: string; body: string | null; head: { sha: string } };
type Checks = {
  check_runs: {
    app: { slug?: string } | null;
    conclusion: string;
    output: { summary: string | null };
  }[];
};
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

/**
 * 方針で待たせなかった PR なら、その ID。本文の `方針:` の行は、方針が効かずに Approve を待った PR にも残るので、本体の Worker の
 * 書いたチェックで見る。同じ名前のチェックはワークフローも書けるので、GitHub Actions のものは数えない
 */
const policyOfMerged = async (call: Api, { body, head }: Pull): Promise<string | undefined> => {
  // 読む回数を増やさないように、方針に触れない PR のチェックは読まない
  if (body?.includes("方針") !== true) return undefined;
  const { check_runs: runs } = await call<Checks>(
    `commits/${encodeURIComponent(head.sha)}/check-runs`,
    { check_name: APPROVAL_CHECK },
  );
  return runs
    .filter((run) => run.app?.slug !== "github-actions" && run.conclusion === "success")
    .map((run) => passedPolicy(run.output.summary ?? ""))
    .find((id) => id !== undefined);
};

/** 版の PR が開いていなければ何もしない（版を出した直後の push など） */
export const writeReview = async (
  repository: string,
  tag: string,
  token: string,
  fetcher: typeof fetch,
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
    const found = await call<{ commits: { sha: string; commit: { message: string } }[] }>(
      `compare/${encodeURIComponent(tag)}...main`,
      paging,
    );
    return found.commits;
  });
  const pulls: Merged[] = [];
  const messages = commits.map((c) => c.commit.message);
  for (const number of pullNumbers(messages)) {
    const pull = await call<Pull>(`pulls/${number}`);
    const policy = await policyOfMerged(call, pull);
    pulls.push({ number, title: pull.title, body: pull.body ?? "", policy });
  }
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
    console.log(await writeReview(repository, lastTag(), token, fetch));
  } catch (error) {
    // 改行を残すと、GitHub の答えの値で、ログに別の行（Actions のコマンド）を作れる
    console.error(String(error).replaceAll(/[\r\n]/gu, " "));
    process.exitCode = 1;
  }
}
