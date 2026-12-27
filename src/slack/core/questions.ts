/**
 * 問いのコメントの形（docs/runbooks/slack.md の「問いのコメントの形」）を読む。先頭の隠しの印・`### <番号>. <問いの文>` の見出し・
 * その下の箇条書きの選択肢。読めなければ null
 */

import { readMarkdown } from "./fences.ts";

type Question = { number: number; text: string; choices: string[] };

/** DM に出すための読み取り。preface: 最初の見出しの前の文（印の行を含む）・notes: 問いの下の、選択肢でない行（markdown のまま） */
export type QuestionDoc = { preface: string; questions: (Question & { notes: string })[] };

const MARK = /^<!--\s*routines-metrics:questions\s+run=\d+\s*-->/u;
const HEADING = /^###\s+(\d{1,4})\.\s(.*)$/u;
/** 字下げした箇条書きは、選択肢の補足として読み飛ばす */
const CHOICE = /^[-*]\s(.*)$/u;

/** 問いの文・選択肢の文は、前後の空白を除いて空でないときだけ読む */
function headingOf(line: string): { number: number; text: string } | null {
  const m = HEADING.exec(line.trimEnd());
  const text = m?.[2]?.trim();
  return m && text ? { number: Number(m[1]), text } : null;
}

function choiceOf(line: string): string | null {
  return CHOICE.exec(line.trimEnd())?.[1]?.trim() || null;
}

/** 同じ番号の見出しが 2 つあれば、どちらに答えたか決められないので読めないとする */
export function parseQuestionDoc(body: string): QuestionDoc | null {
  const text = body.trimStart();
  if (!MARK.test(text)) return null;
  const preface: string[] = [];
  const questions: (Question & { notes: string[] })[] = [];
  for (const { kind, raw, shown } of readMarkdown(text)) {
    const current = questions.at(-1);
    const heading = kind === "text" ? headingOf(shown) : null;
    const choice = kind === "text" ? choiceOf(shown) : null;
    if (heading) {
      questions.push({ ...heading, choices: [], notes: [] });
    } else if (!current) preface.push(raw);
    else if (choice) current.choices.push(choice);
    else current.notes.push(raw);
  }
  if (questions.length === 0) return null;
  const numbers = new Set(questions.map((q) => q.number));
  if (numbers.size !== questions.length) return null;
  return {
    preface: preface.join("\n"),
    questions: questions.map((q) => ({ ...q, notes: q.notes.join("\n") })),
  };
}
