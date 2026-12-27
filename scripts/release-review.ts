/**
 * 版を配る前に人がまとめて見る一覧を、版の PR のコメント 1 つに書く（main への push のたびに同じコメントを書き直す）。
 * 前の版からマージした PR を、本文の `区分:` の行（docs/jobs/classify.md）で分ける。
 *
 *   GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<repo> node --experimental-strip-types scripts/release-review.ts
 *
 * 版の PR の本文に書かないのは、release-please が本文を毎回作り直すため。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { type ChangeKind, classificationOf } from "../src/flow/core/change-class.ts";

export type Merged = {
  number: number;
  title: string;
  body: string;
};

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

/** PR の題と理由は誰かの書いた文なので、書式・HTML・人への知らせ（@）として働かせない */
const plain = (s: string): string =>
  s
    .replaceAll(/[\\`*_[\]<>|~]/gu, String.raw`\$&`)
    .replaceAll("&", "&amp;")
    .replaceAll("@", "@\u200B")
    .replaceAll("://", ":\u200B//")
    .replaceAll(/www(?=\.)/giu, "$&\u200B");

type Row = Merged & { reason: string };

const table = (rows: readonly Row[]): string =>
  [
    "| PR | 変更 | 何が変わるか |",
    "| -- | -- | -- |",
    ...rows.map((r) => `| #${r.number} | ${plain(r.title)} | ${plain(r.reason)} |`),
  ].join("\n");

const folded = (summary: string, content: string): string =>
  `<details>\n<summary>${summary}</summary>\n\n${content}\n\n</details>`;

const bigPart = (rows: readonly Row[]): string =>
  rows.length === 0
    ? "区分が「大きい」の PR はありません（下のほかの区分に、使う人に見える変更が混ざっていることがあります）。"
    : `使う人にとって大きい変更が ${rows.length} 件あります。変更前後の証拠は、それぞれの PR にあります。\n\n${table(rows)}`;

const guardPart = (rows: readonly Row[]): string =>
  `### 守りを弱める・権限や払うお金を増やす変更（${rows.length} 件）\n\n${table(rows)}`;

const riskyPart = (rows: readonly Row[]): string =>
  `### リスクが高い変更（${rows.length} 件）\n\n${table(rows)}`;

const unknownPart = (pulls: readonly Merged[]): string =>
  folded(
    `区分の無い PR（${pulls.length} 件。大きい変更が混ざっていることがある）`,
    pulls.map((p) => `- #${p.number} ${plain(p.title)}`).join("\n"),
  );

/** 1 件も無い節は出さない */
const ifAny = <T>(rows: readonly T[], part: (rows: readonly T[]) => string): string[] =>
  rows.length === 0 ? [] : [part(rows)];

/** 版ごとに、持ち主のレビューが無い PR から選んで聞く数 */
const SAMPLES = 3;

/** main への push のたびに書き直しても、選んだものが入れ替わりにくいよう、乱数でなく版と番号で並べる */
const shuffled = (pulls: readonly Merged[], tag: string): Merged[] => {
  const key = (p: Merged) => createHash("sha256").update(`${tag}#${p.number}`).digest("hex");
  return pulls
    .map((p) => ({ p, key: key(p) }))
    .toSorted((a, b) => (a.key < b.key ? -1 : 1))
    .map(({ p }) => p);
};

/** GitHub の読み取りの上限を release-please などと分け合うので、足りたらレビューを読むのをやめる */
export const pickSamples = async (
  pulls: readonly Merged[],
  tag: string,
  answered: (number: number) => Promise<boolean>,
): Promise<Merged[]> => {
  const picked: Merged[] = [];
  for (const pull of shuffled(pulls, tag)) {
    if (picked.length === SAMPLES) break;
    if (!(await answered(pull.number))) picked.push(pull);
  }
  return picked;
};

/** 押すと、目的と受入条件の入った Issue の下書きが開く（docs/jobs/record.md の形） */
const missedUrl = (repository: string, number: number): string => {
  const query = new URLSearchParams({
    title: `#${number} を、マージの前に止めるべきだった`,
    body: `## 目的\n\n#${number} は、持ち主のレビューが無いままマージされた。同じ種類の変更を、次は見逃さないようにする。\n\n止めるべきだった理由: \n\n## 受入条件\n\n- 同じ種類の変更を、検査・AI のレビューの基準・人への問いのどれかで止める。\n`,
  });
  return `https://github.com/${repository}/issues/new?${query.toString()}`;
};

const samplePart = (samples: readonly Merged[], repository: string): string => {
  const rows = samples.map(
    (p) =>
      `| #${p.number} | ${plain(p.title)} | [止めるべきだった](${missedUrl(repository, p.number)}) |`,
  );
  return [
    `### 持ち主のレビューが無い PR の抜き取り（${rows.length} 件）`,
    "持ち主のレビューが残らないままマージされたものから選びました。マージの前に聞いてほしかったものだけ、右を押してください。答えなくても配れます。",
    ["| PR | 変更 | 違ったら |", "| -- | -- | -- |", ...rows].join("\n"),
  ].join("\n\n");
};

export type Source = { repository: string; samples: readonly Merged[] };

/** direct は、題に PR の番号が無い commit の数（一覧から黙って落とさない） */
export const reviewComment = (pulls: readonly Merged[], source: Source, direct = 0): string => {
  const read = pulls.map((p) => ({ ...p, found: classificationOf(p.body) }));
  const of = (kind: ChangeKind): Row[] =>
    read.filter((p) => p.found?.kind === kind).map((p) => ({ ...p, reason: p.found!.reason }));
  const unknown = read.filter((p) => p.found === undefined);
  return `${[
    `${MARKER}\n## 配る前に見る変更`,
    bigPart(of("大きい")),
    ...ifAny(of("守りを弱める"), guardPart),
    ...ifAny(of("リスクが高い"), riskyPart),
    ...ifAny(unknown, unknownPart),
    ...ifAny(source.samples, (rows) => samplePart(rows, source.repository)),
    `ほかに、小さい変更が ${of("小さい").length} 件、動きの変わらない変更が ${of("変わらない").length} 件あります。`,
    ...(direct === 0
      ? []
      : [`PR の番号が無い commit が ${direct} 件あり、この一覧には入っていません。`]),
  ].join("\n\n")}\n`;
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

type Pull = { title: string; body: string | null };
type Review = { state: string; user: { login: string } | null };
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
  const owner = repository.split("/")[0];
  const pulls: Merged[] = [];
  const messages = commits.map((c) => c.commit.message);
  for (const number of pullNumbers(messages)) {
    const { title, body } = await call<Pull>(`pulls/${number}`);
    pulls.push({ number, title, body: body ?? "" });
  }
  const samples = await pickSamples(pulls, tag, async (number) => {
    const reviews = await allPages((paging) => call<Review[]>(`pulls/${number}/reviews`, paging));
    return reviews.some(
      (r) => r.user?.login === owner && ["APPROVED", "CHANGES_REQUESTED"].includes(r.state),
    );
  });

  const thread = `issues/${Number(version.number)}/comments`;
  const comments = await allPages((paging) => call<Comment[]>(thread, paging));
  const mine = comments.find((c) => c.user?.login === AUTHOR && c.body?.startsWith(MARKER));
  const direct = messages.filter((m) => pullNumbers([m]).length === 0).length;
  // 書き直しが落ちて前の一覧が残ったときに、古いと分かるようにする
  const upTo = commits.at(-1)?.sha.slice(0, 7);
  const range = upTo === undefined ? "前の版からの変更はありません。" : `${upTo} までの一覧です。`;
  const body = { body: `${reviewComment(pulls, { repository, samples }, direct)}\n${range}\n` };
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
