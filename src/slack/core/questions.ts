/**
 * 問いのコメントの形（docs/runbooks/slack.md の「問いのコメントの形」）を読む。先頭の隠しの印・`### <番号>. <問いの文>` の見出し・
 * その下の箇条書きの選択肢。補足の段落は読み飛ばす。読めなければ null（Slack では自由記述の欄 1 つだけを出す）
 */

export type Question = { number: number; text: string; choices: string[] };

const MARK = /^<!--\s*routines-metrics:questions\s+run=\d+\s*-->/u;
const HEADING = /^###\s+(\d{1,4})\.\s+(\S.*?)\s*$/u;
/** 字下げした箇条書きは、選択肢の補足として読み飛ばす */
const CHOICE = /^[-*]\s+(\S.*?)\s*$/u;
const FENCE = /^\s*(```|~~~)/u;

export function questionMark(run: number): string {
  return `<!-- routines-metrics:questions run=${run} -->`;
}

/** 同じ番号の見出しが 2 つあれば、どちらに答えたか決められないので読めないとする */
export function parseQuestions(body: string): Question[] | null {
  const text = body.replaceAll("\r\n", "\n").trimStart();
  if (!MARK.test(text)) return null;
  const questions: Question[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced) continue;
    const heading = HEADING.exec(line);
    if (heading) {
      questions.push({ number: Number(heading[1]), text: heading[2] ?? "", choices: [] });
      continue;
    }
    const choice = CHOICE.exec(line);
    const current = questions.at(-1);
    if (choice && current) current.choices.push(choice[1] ?? "");
  }
  if (questions.length === 0) return null;
  const numbers = new Set(questions.map((q) => q.number));
  return numbers.size === questions.length ? questions : null;
}
