import { record } from "../../flow/core/schema.ts";
import { present, read, text } from "../../github/core/schema.ts";

const CommentShape = record({ body: text, user: record({ login: text }) });

/** 1 行めに marker がある（前後の文や、ほかの回の番号は合わない） */
const marked = (body: string | null, marker: string): boolean =>
  body?.split("\n", 1)[0]?.trimEnd() === marker;

/**
 * 1 行めに、その回の調査の答えの印（docs/jobs/research.md）があるコメントを書いた人（重なりは除く）。印はだれでも書けるので、
 * 書き込みの権限は、呼ぶ側が確かめる
 */
export function answerAuthors(comments: readonly unknown[], run: number): string[] {
  const marker = `<!-- routines-metrics:research run=${run} -->`;
  const authors = comments.map((json) => {
    const comment = read(CommentShape, json);
    return comment !== null && marked(comment.body, marker) ? comment.user.login : null;
  });
  return [...new Set(authors.filter(present))];
}
