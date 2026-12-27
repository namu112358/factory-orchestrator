/** node:test の落ちたテストを、GitHub Actions の注釈で出す（`--test-reporter`）。Vitest は同じことを自分でする */
import { relative } from "node:path";
import type { TestEvent } from "node:test/reporters";

import { annotationOf } from "./annotations.ts";

type Failure = Extract<TestEvent, { type: "test:fail" }>["data"];

/** 中のテストが落ちた組（落ちたテストと二重になる）と、落ちても合否に響かない todo を除く */
const isCause = ({ details, todo }: Failure): boolean =>
  (todo === undefined || todo === false) &&
  Reflect.get(details.error, "failureType") !== "subtestsFailed";

const lineOf = ({ name, file, line }: Failure): string => {
  const place = file !== undefined && { path: relative(process.cwd(), file), line: line ?? 1 };
  // GitHub は行の頭の :: だけを読む。同じ stdout に出す dot の reporter は改行しないので、前にも改行を置く
  return `\n${annotationOf({ title: "node:test", message: name, ...place })}\n`;
};

export default async function* nodeTestAnnotations(
  source: AsyncIterable<TestEvent>,
): AsyncGenerator<string> {
  const inActions = process.env.GITHUB_ACTIONS === "true";
  // 手元でも最後まで読む（読まずに終わると、テストが通っても node が失敗で終わる）
  for await (const event of source) {
    if (inActions && event.type === "test:fail" && isCause(event.data)) yield lineOf(event.data);
  }
}
