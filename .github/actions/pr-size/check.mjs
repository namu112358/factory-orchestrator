// 400 行を超えた PR の本文に、これ以上分けられない根拠が書いてあるかを確かめる。根拠がもっともかは、レビューが見る。
// 本文を直した後に同じ実行を流し直すだけで通るように、出来事の中身でなく今の PR を読む。

import { realpathSync } from "node:fs";

import {
  currentPull,
  isExempt,
  levelOf,
  reader,
  under,
  visibleLines,
} from "../issue-link/check.mjs";

/** 根拠の無い PR を落とすか。false の間は、注釈で知らせるだけで成功にする */
const ENFORCE = false;

export const MAX_LINES = 400;
export const HEADING = "これ以上分けられない根拠";
export const NAMES = ["考えた分け方", "分けない理由"];

const PER_PAGE = 100;
const GUIDE =
  "https://github.com/namu112358/factory-orchestrator/blob/main/docs/jobs/implement.md#pr-の大きさ";

/** 数えないファイル。docs/jobs/implement.md の「PR の大きさ」の git diff の除き方と同じにする */
const GENERATED = [".lock", "-lock.json", "-lock.yaml", ".gen.ts"];

export const isGenerated = (path) => GENERATED.some((end) => path.endsWith(end));

/** それだけでは根拠にならない文（plain の形で、全体が一致するときだけ。「分けられない。移行と…」のような続きのある文は通す） */
const STOCK = new Set([
  "",
  "なし",
  "無し",
  "ない",
  "無い",
  "ありません",
  "特になし",
  "特に無し",
  "特にない",
  "特に無い",
  "特にありません",
  "分けられない",
  "分けられません",
  "これ以上分けられない",
  "これ以上分けられません",
  "分割できない",
  "分割できません",
  "不可",
  "na",
  "none",
  "tbd",
]);
/** ひな形の `<どう分けることを考えたか>` のまま */
const PLACEHOLDER = /^<[^<>]*>$/u;

/** 記号・空白と、文末の「です」「ため」の違いで、決まり文句を見落とさないための形 */
const plain = (text) =>
  text
    .replaceAll(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase()
    .replace(/^とくに/u, "特に")
    .replace(/(?:です|ため)$/u, "");

const isReason = (value) => !PLACEHOLDER.test(value.trim()) && !STOCK.has(plain(value));

const isHeading = (line) => {
  const level = levelOf(line);
  return level > 0 && line.slice(level).trim() === HEADING;
};

/** `名前: 値` の行の値（箇条書き・太字・全角のコロンも読む）。違う行なら空 */
const valueOf = (line, name) => {
  const text = line
    .replaceAll("**", "")
    .trim()
    .replace(/^[-*]\s+/u, "");
  return text.startsWith(name) && /^\s*[:：]/u.test(text.slice(name.length))
    ? text.slice(name.length).replace(/^\s*[:：]/u, "")
    : "";
};

/** 根拠の 2 行のうち、中身の無いものの名前 */
export const missingReasons = (body) => {
  const lines = visibleLines(body);
  const section = lines.flatMap((line, at) => (isHeading(line) ? under(lines, at) : []));
  return NAMES.filter((name) => !section.some((line) => isReason(valueOf(line, name))));
};

/** PR のファイルをすべて。読み切れなければ、少なく数えて通さないように投げる */
const filesOf = async (pull, read) => {
  const files = [];
  for (let page = 1; files.length < pull.changed_files; page += 1) {
    const found = await read(`pulls/${pull.number}/files?per_page=${PER_PAGE}&page=${page}`);
    if (found === null) throw new Error("PR のファイルを読めません");
    if (found.length === 0) {
      throw new Error(
        `PR のファイルを読み切れません（${pull.changed_files} 件のうち ${files.length} 件）`,
      );
    }
    files.push(...found);
  }
  return files;
};

/** 追加と削除の合計から、機械が作るファイルの分を除いた行数 */
const countedLines = async (pull, read) => {
  const total = pull.additions + pull.deletions;
  // 除くと減るだけなので、合計で収まっていれば、ファイルを読まなくてよい
  if (total <= MAX_LINES) return total;
  const files = await filesOf(pull, read);
  return files
    .filter(({ filename }) => !isGenerated(filename))
    .reduce((sum, { additions, deletions }) => sum + additions + deletions, 0);
};

/** 通れば undefined、通らなければ理由 */
export const sizeProblem = async (pull, read) => {
  if (isExempt(pull)) return undefined;
  const missing = missingReasons(pull.body ?? "");
  if (missing.length === 0) return undefined;
  const lines = await countedLines(pull, read);
  if (lines <= MAX_LINES) return undefined;
  const names = missing.map((name) => `「${name}:」`).join("と");
  return `変更が ${lines} 行あり（lock ファイルと *.gen.ts を除く）、${MAX_LINES} 行を超えていますが、これ以上分けられない根拠の${names}がありません（空・ひな形のまま・「なし」などの決まり文句だけも、無いと数えます）。1 つずつマージできる PR に分けるか、分けられなければ、本文の小見出し \`### ${HEADING}\` の下に、${names}を、行の頭から 1 行ずつ書いてください`;
};

export const run = async (env, fetcher) => {
  const read = reader(env, fetcher);
  return sizeProblem(await currentPull(env, read), read);
};

/** ログに出す行と、終わりの値 */
export const report = (problem, enforce = ENFORCE) => {
  if (problem === undefined) {
    return {
      line: `${MAX_LINES} 行以下か、これ以上分けられない根拠があります（または、機械が作る PR です）`,
      exitCode: 0,
    };
  }
  const level = enforce ? "error" : "warning";
  return {
    line: `::${level} title=pr-size::${problem}。直し方: ${GUIDE}`,
    exitCode: enforce ? 1 : 0,
  };
};

// シンボリックリンク越しに呼ばれても、確かめずに成功で終わらないように、実の場所で比べる
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const { line, exitCode } = report(await run(process.env, fetch));
    console.log(line);
    process.exitCode = exitCode;
  } catch (error) {
    // 改行を残すと、ログに別の行（Actions のコマンド）を作れる
    console.error(String(error).replaceAll(/[\r\n]/gu, " "));
    process.exitCode = 1;
  }
}
