/** マージされた PR が設定のファイルを変えたかの読み方。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { changesConfig, type Read } from "../../src/github/pull-verdict.ts";

type File = { filename: string; previous_filename?: string };

const reading =
  (files: File[]): Read =>
  <T>(_path: string, { per_page, page }: Record<string, string> = {}) => {
    const size = Number(per_page);
    return Promise.resolve(files.slice((Number(page) - 1) * size, Number(page) * size) as T);
  };

const others = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ filename: `${i}.ts` }));

describe("設定を変えた PR", () => {
  it("設定を変えた・改名した PR だけを、変えたとみなす", async () => {
    const config = { filename: ".mergify.yml" };
    const renamed = { filename: "old.yml", previous_filename: ".mergify.yml" };
    assert.equal(await changesConfig(reading([...others(150), config]), 7), true);
    assert.equal(await changesConfig(reading([renamed]), 7), true);
    assert.equal(await changesConfig(reading(others(2999)), 7), false);
  });

  it("一覧が上限で切れていれば、変えたとみなす", async () => {
    assert.equal(await changesConfig(reading(others(3000)), 7), true);
  });
});
