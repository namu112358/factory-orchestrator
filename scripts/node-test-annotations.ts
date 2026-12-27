/** node:test の落ちたテストを、GitHub Actions の注釈で出す（`--test-reporter`）。Vitest は同じことを自分でする */
import { relative } from "node:path";
import type { TestEvent } from "node:test/reporters";

import { annotationOf } from "./annotations.ts";

type Failure = Extract<TestEvent, { type: "test:fail" }>["data"];

/** 中のテストが落ちた組は、落ちたテストと二重になる */
const isGroup = ({ details }: Failure): boolean =>
  Reflect.get(details.error, "failureType") === "subtestsFailed";

const lineOf = ({ name, file, line }: Failure): string => {
  const place = file !== undefined && { path: relative(process.cwd(), file), line: line ?? 1 };
  return `${annotationOf({ title: "node:test", message: name, ...place })}\n`;
};

export default async function* nodeTestAnnotations(
  source: AsyncIterable<TestEvent>,
): AsyncGenerator<string> {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  for await (const event of source) {
    if (event.type === "test:fail" && !isGroup(event.data)) yield lineOf(event.data);
  }
}
