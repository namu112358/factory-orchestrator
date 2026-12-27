import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { usesTrunkAutoMerge } from "../../src/repository/repository.ts";

describe("Trunk Auto Merge を使うか", () => {
  const on = { TRUNK_AUTO_MERGE: "true", TRUNK_MERGE_PROTECTION: "true" };

  it("2 つの設定を入れ、列のチェックを Mergify のものでなくしたときだけ使う", () => {
    assert.equal(usesTrunkAutoMerge({ ...on, MERGE_QUEUE_CHECK: "none" }), true);
    assert.equal(usesTrunkAutoMerge({ ...on, MERGE_QUEUE_CHECK: "Other Queue" }), true);
  });

  it("Mergify の列（既定）のリポジトリと、合否のチェックを書かないリポジトリでは使わない", () => {
    const none = { MERGE_QUEUE_CHECK: "none" };
    for (const env of [
      on,
      { ...on, MERGE_QUEUE_CHECK: "Mergify Merge Queue" },
      { ...none, TRUNK_AUTO_MERGE: "true" },
      { ...none, TRUNK_MERGE_PROTECTION: "true" },
      {},
    ])
      assert.equal(usesTrunkAutoMerge(env), false);
  });
});
