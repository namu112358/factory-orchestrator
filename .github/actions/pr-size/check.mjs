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

/** これより前に作られた PR は、根拠が無くても注釈で知らせるだけにする（決まりができる前からの PR を、途中で止めないため） */
export const ENFORCE_FROM = Date.parse("2027-01-04T00:00:00Z");

export const MAX_LINES = 400;
export const HEADING = "これ以上分けられない根拠";
export const NAMES = ["考えた分け方", "分けない理由"];

const PER_PAGE = 100;
/** GitHub が返すのは 3000 ファイルまで */
const MAX_PAGES = 30;
const GUIDE =
  "https://github.com/namu112358/factory-orchestrator/blob/main/docs/jobs/implement.md#pr-の大きさ";

/** 数えないファイル。docs/jobs/implement.md の「PR の大きさ」の git diff の除き方と同じにする */
const GENERATED = [".lock", "-lock.json", "-lock.yaml", ".gen.ts"];

export const isGenerated = (path) => GENERATED.some((end) => path.endsWith(end));

/** 根拠にならない決まり文句の語。これだけでできた文は、無いと数える（「分けられない。移行と…」のように、ほかの語があれば通す）。先に消すので、長い語を前に置く */
const STOCK =
  "これ以上は|これ以上|特には|特に|とくに|該当|同上|不明|分けられ|分割でき|分割|ありません|ません|でした|です|なし|無し|ない|無い|無|不可|ため|ので|から|ー|none|tbd|na".split(
    "|",
  );
/** ひな形の `<どう分けることを考えたか>` のまま */
const PLACEHOLDER = /^<[^<>]*>$/u;

const isReason = (value) => {
  const words = value.replaceAll(/[^\p{L}\p{N}ー]/gu, "").toLowerCase();
  const rest = STOCK.reduce((left, word) => left.replaceAll(word, ""), words);
  return !PLACEHOLDER.test(value.trim()) && rest !== "";
};

const isHeading = (line) => {
  const level = levelOf(line);
  return level > 0 && line.slice(level).trim() === HEADING;
};

/** `名前: 値` の行の値（箇条書き・太字・全角のコロンも読む）。違う行なら空 */
const valueOf = (line, name) => {
  const plain = line.replaceAll("**", "").trim();
  const [label, ...value] = plain.replace(/^[-*]\s+/u, "").split(/[:：]/u);
  return label.trim() === name ? value.join(":") : "";
};

/** 根拠の 2 行のうち、中身の無いものの名前 */
export const missingReasons = (body) => {
  const lines = visibleLines(body);
  const section = lines.flatMap((line, at) => (isHeading(line) ? under(lines, at) : []));
  return NAMES.filter((name) => !section.some((line) => isReason(valueOf(line, name))));
};

/** PR のファイルをすべて。読み切れなければ、少なく数えて通さないように投げる */
const filesOf = async (pull, read) => {
  const number = Number(pull.number);
  const pages = Math.min(Math.ceil(pull.changed_files / PER_PAGE), MAX_PAGES);
  const files = [];
  for (let page = 1; page <= pages; page += 1) {
    const found = await read(`pulls/${number}/files?per_page=${PER_PAGE}&page=${page}`);
    if (found === null) throw new Error("PR のファイルを読めません");
    files.push(...found);
  }
  if (files.length < pull.changed_files) {
    throw new Error(
      `PR のファイルを読み切れません（${pull.changed_files} 件のうち ${files.length} 件）`,
    );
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

const problemText = (lines, missing) => {
  const names = missing.map((name) => `「${name}:」`).join("と");
  return `変更が ${lines} 行あり（lock ファイルと *.gen.ts を除く）、${MAX_LINES} 行を超えていますが、これ以上分けられない根拠の${names}がありません（空・ひな形のまま・「なし」などの決まり文句だけも、無いと数えます）。1 つずつマージできる PR に分けるか、分けられなければ、本文の小見出し \`### ${HEADING}\` の下に、${names}を、行の頭から 1 行ずつ書いてください`;
};

/** 通れば undefined、通らなければ理由 */
export const sizeProblem = async (pull, read) => {
  if (isExempt(pull)) return undefined;
  const missing = missingReasons(pull.body ?? "");
  if (missing.length === 0) return undefined;
  const lines = await countedLines(pull, read);
  return lines <= MAX_LINES ? undefined : problemText(lines, missing);
};

/** 根拠が無いときに落とす PR か。作られた時刻を読めなければ、落とす側にする */
export const isEnforced = (pull) => {
  const isOlder = Date.parse(pull.created_at) < ENFORCE_FROM;
  return !isOlder;
};

export const run = async (env, fetcher) => {
  const read = reader(env, fetcher);
  const pull = await currentPull(env, read);
  return { problem: await sizeProblem(pull, read), enforced: isEnforced(pull) };
};

/** ログに出す行と、終わりの値 */
export const report = ({ problem, enforced }) => {
  if (problem === undefined) {
    return {
      line: `${MAX_LINES} 行以下か、これ以上分けられない根拠があります（または、機械が作る PR です）`,
      exitCode: 0,
    };
  }
  const level = enforced ? "error" : "warning";
  return {
    line: `::${level} title=pr-size::${problem}。直し方: ${GUIDE}`,
    exitCode: enforced ? 1 : 0,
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
