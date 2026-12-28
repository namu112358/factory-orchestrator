/**
 * 問いのコメントの形（docs/runbooks/slack.md の「問いのコメントの形」）を読む。先頭の隠しの印・`### <番号>. <問いの文>` の見出し・
 * その下の箇条書きの選択肢。読めなければ null
 */

import { type MarkdownLine, readMarkdown } from "./fences.ts";

type Question = { number: number; text: string; choices: string[] };

/** DM に出すための読み取り。preface: 最初の見出しの前の行・notes: 問いの下の、選択肢でない行 */
export type QuestionDoc = {
  preface: MarkdownLine[];
  questions: (Question & { notes: MarkdownLine[] })[];
};

const MARK = /^<!--\s*routines-metrics:questions\s+run=\d+\s*-->/u;
const HEADING = /^###\s+(\d{1,4})\.\s(.*)$/u;
/** 字下げした箇条書きは、選択肢の補足として読み飛ばす */
const CHOICE = /^[-*]\s(.*)$/u;

/** 問いの文・選択肢の文は、前後の空白を除いて空でないときだけ読む */
function headingOf(line: MarkdownLine): { number: number; text: string } | null {
  if (line.kind !== "text") return null;
  const m = HEADING.exec(line.shown.trimEnd());
  const text = m?.[2]?.trim();
  return m && text ? { number: Number(m[1]), text } : null;
}

function choiceOf(line: MarkdownLine): string | null {
  if (line.kind !== "text") return null;
  return CHOICE.exec(line.shown.trimEnd())?.[1]?.trim() || null;
}

/** 同じ番号の見出しが 2 つあれば、どちらに答えたか決められないので読めないとする */
export function parseQuestionDoc(body: string): QuestionDoc | null {
  const text = body.trimStart();
  if (!MARK.test(text)) return null;
  const { preface, questions }: QuestionDoc = { preface: [], questions: [] };
  for (const line of readMarkdown(text)) {
    const current = questions.at(-1);
    const heading = headingOf(line);
    const choice = choiceOf(line);
    if (heading) {
      questions.push({ ...heading, choices: [], notes: [] });
    } else if (!current) preface.push(line);
    else if (choice) current.choices.push(choice);
    else current.notes.push(line);
  }
  if (questions.length === 0) return null;
  const numbers = new Set(questions.map((q) => q.number));
  if (numbers.size !== questions.length) return null;
  return { preface, questions };
}
