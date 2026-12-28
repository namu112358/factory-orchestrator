/**
 * node:test の結果を、CI が Mergify Test Engine に送る JUnit の形で出す（`--test-reporter`）。
 * 組み込みの junit の題には、ファイルと組が入らない（別の属性に出るかは Node の版で違う）。別の所にある同じ題のテストが
 * Mergify で 1 つに混ざらないように、題を Vitest の分と同じ「ファイル > 組 > 題」にする。
 */
import { relative } from "node:path";
import { junit, type TestEvent } from "node:test/reporters";

async function* withPlace(source: AsyncIterable<TestEvent>): AsyncGenerator<TestEvent> {
  // 今いる所の題（深さの順）
  const names: string[] = [];
  for await (const event of source) {
    const { type } = event;
    if (type !== "test:start" && type !== "test:pass" && type !== "test:fail") {
      yield event;
      continue;
    }
    const { file, name, nesting } = event.data;
    names.splice(nesting, Infinity, name);
    const place = file === undefined ? [] : [relative(process.cwd(), file)];
    yield {
      ...event,
      data: { ...event.data, name: [...place, ...names].join(" > ") },
    } as TestEvent;
  }
}

// ふつうの関数にすると、Node が reporter を new で呼び、source が渡らない
const nodeTestJunit = (source: AsyncIterable<TestEvent>): AsyncIterable<string> =>
  junit(withPlace(source));

export default nodeTestJunit;
