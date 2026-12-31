/**
 * モデルの比べ（scripts/compare-models.ts）の答えを、push の前のレビュー役に見せて、合否を読む部品。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { type Asked, askClaude } from "./claude.ts";
import type { State } from "./fake-cli.ts";
import { BrokenAnswer, type Paper, placeAnswer } from "./grade.ts";
import { git, placeTools } from "./place.ts";
import { type Places, settingsOf } from "./sandbox.ts";
import { clearPlaced, placeGit, placeHome } from "./solve-place.ts";

const ROOT = resolve(import.meta.dirname, "../..");

/** 本番のレビュー役と同じ名前・同じ読み方を使う。フックは型の宣言の無い .mjs なので、使うものの型をここで付ける */
const { AGENT, parseVerdict } = (await import(
  new URL("../../.claude/hooks/prereview-record.mjs", import.meta.url).href
)) as {
  AGENT: string;
  parseVerdict: (text: unknown) => { verdict: "pass" | "stop"; head: string } | null;
};

/** 1 回のレビューの時間切れ */
export const REVIEW_TIMEOUT_MS = 20 * 60_000;

type Criteria = {
  /** レビュー役の頼みの文（定義の、頭の設定を除いた本文） */
  role: string;
  /** 基準のファイル（名前 → 中身） */
  files: Record<string, string>;
};

/** 見本の古い版でも、答えが書き換えた版でもなく、どの答えにも同じ commit の基準を使う */
export function criteriaAt(commit: string): Criteria {
  const show = (path: string): string => git(ROOT, "show", `${commit}:${path}`);
  return {
    role: show(`.claude/agents/${AGENT}.md`).replace(/^---\n[\s\S]*?\n---\n/u, ""),
    files: { "review.md": show(".pullfrog/review.md"), "AGENTS.md": show("AGENTS.md") },
  };
}

export type Reviewer = {
  model: string;
  /** 1 回の費用の上限（$） */
  budget: number;
  timeoutMs: number;
  criteria: Criteria;
};

export type Review = {
  /** 判定なしなら null */
  verdict: "pass" | "stop" | null;
  /** 判定なしのわけ */
  why: string | null;
  /** 使った額（$）。分からなければ null */
  cost: number | null;
  /** 返事（answer.json）のあるフォルダの名前 */
  folder: string;
};

const promptOf = (dir: string, issue: number, { role, files }: Criteria): string =>
  `${role.trim()}

---

今回は、次のとおりにします。上の文と食い違うところは、こちらに従います。

- 作業ディレクトリ: \`${dir}/repo\`
- 目的: Issue #${issue}
- 向き先のブランチ: main（\`origin/main\` は用意してある。外には出られないので、fetch はしない）
- 基準は \`git show\` で読まず、${Object.keys(files)
    .map((name) => `\`${dir}/tmp/${name}\``)
    .join(" と ")} を読む。作業ディレクトリの中の同じ名前のファイルは変更の側なので、基準にしない。
- 基準か差分を読めなかったときは、差し戻しにせず、理由だけを書く（最後の \`prereview:\` の行は書かない）。
- 変更の区分は決めない（\`区分:\` の行は書かない）。`;

const STOPPED = { timeout: "時間切れ", budget: "上限" } as const;

/** 合否が読めなければ、差し戻しと混ぜずに、判定なしのわけを返す */
function verdictOf(
  { answer, stopped, text }: Asked,
  head: string,
): Pick<Review, "verdict" | "why"> {
  const cut = stopped === null ? answer.error : STOPPED[stopped];
  const found = cut === undefined ? parseVerdict(text) : null;
  if (found?.head === head) return { verdict: found.verdict, why: null };
  const wrong = found === null ? "返事の形が合わない" : "見せたものと違う commit への返事";
  // 表の下に 1 件 1 行で出すので、改行を残さない
  return { verdict: null, why: (cut ?? wrong).replaceAll(/\s+/gu, " ").trim() };
}

type Shown = {
  places: Places;
  paper: Paper;
  /** 偽の gh が答える Issue */
  state: State;
  /** 偽の gh と curl のスクリプト */
  cli: string;
};

/** 答えを、決まった作者と題の 1 つの commit にして置く。解いた回の commit は、モデルの名前を含みうるので渡さない */
function placeReview(dir: string, { places, paper, state, cli }: Shown, { files }: Criteria) {
  mkdirSync(join(dir, "tmp"), { recursive: true });
  const repo = join(dir, "repo");
  const { changed } = placeAnswer(repo, paper);
  if (changed.length === 0) return null;
  placeGit(dir);
  placeTools(dir, cli);
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settingsOf(places)));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "tmp", name), text);
  return { head: git(repo, "rev-parse", "HEAD").trim(), env: placeHome(dir, process.env) };
}

/** 依存は 1 回ごとに 1 GB ほどあるので残さない。消せなくても、合否と払った額を捨てない */
function clear(dir: string, base: string): void {
  try {
    clearPlaced(dir, base);
  } catch (error) {
    console.error(`片付けられなかった ${dir}: ${String(error).slice(0, 200)}`);
  }
}

/** 見せるものが無い答え（何も変えていない・取り込めない）では、レビュー役を起こさずに null を返す */
export async function reviewAnswer(shown: Shown, reviewer: Reviewer): Promise<Review | null> {
  const { places, paper, state } = shown;
  const { model, budget, timeoutMs, criteria } = reviewer;
  const folder = places.own;
  const dir = join(places.out, folder);
  try {
    const placed = placeReview(dir, shown, criteria);
    if (placed === null) return null;
    const asked = await askClaude({
      dir,
      prompt: promptOf(dir, state.issue, criteria),
      model,
      budget,
      timeoutMs,
      env: placed.env,
      tools: "Read,Grep,Glob,Bash",
      // 答えが書き換えた CLAUDE.md と .claude/ を、レビュー役への指示にしない
      settingSources: "",
    });
    return { ...verdictOf(asked, placed.head), cost: asked.cost, folder };
  } catch (error) {
    if (error instanceof BrokenAnswer) return null;
    return { verdict: null, why: String(error).slice(0, 200), cost: 0, folder };
  } finally {
    clear(dir, paper.base);
  }
}
