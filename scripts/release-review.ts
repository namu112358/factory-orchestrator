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

/** 重い順。docs/jobs/classify.md の表と同じ（一致は test/scripts/release-review.test.ts が確かめる） */
export const KINDS = [
  "守りを弱める",
  "大きい",
  "見えないがリスクが高い",
  "小さい",
  "変わらない",
] as const;
type Kind = (typeof KINDS)[number];

export type Merged = { number: number; title: string; body: string };
type Classified = { kind: Kind; reason: string };

export const MARKER = "<!-- factory:release-review -->";
/** release.yml の GITHUB_TOKEN で書くコメントの作者。印だけでは、ほかの人が同じ印のコメントを置ける */
const AUTHOR = "github-actions[bot]";

/** ひな形の説明（HTML のコメント）と、囲みの中の例は読まない */
const visibleLines = (body: string): string[] => {
  const [head, ...rest] = body.replaceAll("\r\n", "\n").split("<!--");
  const text = [head, ...rest.map((part) => part.split("-->").slice(1).join("-->"))].join("");
  let fence = "";
  return text.split("\n").filter((line) => {
    const mark = /^(?:`{3,}|~{3,})/u.exec(line)?.[0];
    if (mark === undefined) return fence === "";
    if (fence === "") fence = mark;
    else if (mark.startsWith(fence)) fence = "";
    return false;
  });
};

/** 行が 2 つ以上あれば重いほう */
export const classificationOf = (body: string): Classified | undefined => {
  const found = visibleLines(body).flatMap((line) => {
    const [name, ...reason] = (/^区分[:：](.*)$/u.exec(line)?.[1] ?? "").split("—");
    const kind = KINDS.find((k) => k === name!.trim());
    return kind === undefined ? [] : [{ kind, reason: reason.join("—").trim() }];
  });
  return found.toSorted((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind))[0];
};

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

const hiddenPart = (rows: readonly Row[]): string =>
  folded(`見えないがリスクが高い変更（${rows.length} 件）`, table(rows));

const unknownPart = (pulls: readonly Merged[]): string =>
  folded(
    `区分の無い PR（${pulls.length} 件。大きい変更が混ざっていることがある）`,
    pulls.map((p) => `- #${p.number} ${plain(p.title)}`).join("\n"),
  );

/** 1 件も無い節は出さない */
const ifAny = <T>(rows: readonly T[], part: (rows: readonly T[]) => string): string[] =>
  rows.length === 0 ? [] : [part(rows)];

/** direct は、題に PR の番号が無い commit の数（一覧から黙って落とさない） */
export const reviewComment = (pulls: readonly Merged[], direct = 0): string => {
  const read = pulls.map((p) => ({ ...p, found: classificationOf(p.body) }));
  const of = (kind: Kind): Row[] =>
    read.filter((p) => p.found?.kind === kind).map((p) => ({ ...p, reason: p.found!.reason }));
  const unknown = read.filter((p) => p.found === undefined);
  return `${[
    `${MARKER}\n## 配る前に見る変更`,
    bigPart(of("大きい")),
    ...ifAny(of("守りを弱める"), guardPart),
    ...ifAny(of("見えないがリスクが高い"), hiddenPart),
    ...ifAny(unknown, unknownPart),
    `ほかに、小さい変更が ${of("小さい").length} 件、動きの変わらない変更が ${of("変わらない").length} 件あります。`,
    ...(direct === 0
      ? []
      : [`PR の番号が無い commit が ${direct} 件あり、この一覧には入っていません。`]),
  ].join("\n\n")}\n`;
};

type Query = Record<string, string>;
type Api = <T>(path: string, query?: Query, init?: { method: string; body: unknown }) => Promise<T>;

/** path に入れる GitHub の答えの値は、送り先の道を変えないよう、呼ぶ側で Number か encodeURIComponent に通す */
const api = (repository: string, token: string, fetcher: typeof fetch): Api => {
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

type Pull = Omit<Merged, "body"> & { body: string | null };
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
  const pulls: Merged[] = [];
  const messages = commits.map((c) => c.commit.message);
  for (const number of pullNumbers(messages)) {
    const { title, body } = await call<Pull>(`pulls/${number}`);
    pulls.push({ number, title, body: body ?? "" });
  }

  const thread = `issues/${Number(version.number)}/comments`;
  const comments = await allPages((paging) => call<Comment[]>(thread, paging));
  const mine = comments.find((c) => c.user?.login === AUTHOR && c.body?.startsWith(MARKER));
  const direct = messages.filter((m) => pullNumbers([m]).length === 0).length;
  // 書き直しが落ちて前の一覧が残ったときに、古いと分かるようにする
  const upTo = commits.at(-1)?.sha.slice(0, 7);
  const range = upTo === undefined ? "前の版からの変更はありません。" : `${upTo} までの一覧です。`;
  const body = { body: `${reviewComment(pulls, direct)}\n${range}\n` };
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
