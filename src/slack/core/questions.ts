/**
 * 問いのコメントの形（docs/runbooks/slack.md の「問いのコメントの形」）を読む。先頭の隠しの印・`### <番号>. <問いの文>` の見出し・
 * その下の箇条書きの選択肢。読めなければ null（Slack では自由記述の欄 1 つだけを出す）
 */

export type Question = { number: number; text: string; choices: string[] };

/** DM に出すための読み取り。preface: 最初の見出しの前の文（印の行を含む）・notes: 問いの下の、選択肢でない行（markdown のまま） */
export type QuestionDoc = { preface: string; questions: (Question & { notes: string })[] };

const MARK = /^<!--\s*routines-metrics:questions\s+run=\d+\s*-->/u;
const HEADING = /^###\s+(\d{1,4})\.\s+(\S.*?)\s*$/u;
/** 字下げした箇条書きは、選択肢の補足として読み飛ばす */
const CHOICE = /^[-*]\s+(\S.*?)\s*$/u;
const FENCE = /^\s*(```|~~~)/u;

export function questionMark(run: number): string {
  return `<!-- routines-metrics:questions run=${run} -->`;
}

/** 同じ番号の見出しが 2 つあれば、どちらに答えたか決められないので読めないとする */
export function parseQuestionDoc(body: string): QuestionDoc | null {
  const text = body.replaceAll("\r\n", "\n").trimStart();
  if (!MARK.test(text)) return null;
  const preface: string[] = [];
  const questions: (Question & { notes: string[] })[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    const current = questions.at(-1);
    const fence = FENCE.test(line);
    if (fence) fenced = !fenced;
    const heading = fence || fenced ? null : HEADING.exec(line);
    const choice = fence || fenced ? null : CHOICE.exec(line);
    if (heading) {
      questions.push({
        number: Number(heading[1]),
        text: heading[2] ?? "",
        choices: [],
        notes: [],
      });
    } else if (!current) preface.push(line);
    else if (choice) current.choices.push(choice[1] ?? "");
    else current.notes.push(line);
  }
  if (questions.length === 0) return null;
  const numbers = new Set(questions.map((q) => q.number));
  if (numbers.size !== questions.length) return null;
  return {
    preface: preface.join("\n"),
    questions: questions.map((q) => ({ ...q, notes: q.notes.join("\n") })),
  };
}

export function parseQuestions(body: string): Question[] | null {
  return (
    parseQuestionDoc(body)?.questions.map(({ number, text, choices }) => ({
      number,
      text,
      choices,
    })) ?? null
  );
}
