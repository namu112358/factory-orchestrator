import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ownerPortOrderOf, portOrderFor } from "../../src/dispatch/core/owner-port-orders.ts";

describe("人が自分で選んだ、起動用 API の使い方", () => {
  it("口の持ち主が選んでいれば、その使い方。選んでいない人・既定の口・口が無いときは、リポジトリの使い方", () => {
    const own = [
      { login: "dev-a", order: "rotate" as const },
      { login: "dev-c", order: "first" as const },
    ];
    const orderOf = (...ports: string[]) => portOrderFor(ports, own, "most-room");
    assert.equal(orderOf("login:dev-a/implement", "login:dev-a#2"), "rotate");
    assert.equal(orderOf("login:dev-c"), "first");
    assert.equal(orderOf("login:dev-b"), "most-room");
    assert.equal(orderOf("default", "default#2"), "most-room");
    assert.equal(orderOf(), "most-room");
  });

  it("形の合わない行と、選べない使い方は使わない", () => {
    const row = { login: "dev-a", port_order: "rotate" };
    assert.deepEqual(ownerPortOrderOf(row), [{ login: "dev-a", order: "rotate" }]);
    const first = ownerPortOrderOf({ ...row, port_order: "first" });
    assert.deepEqual(first, [{ login: "dev-a", order: "first" }]);
    assert.deepEqual(ownerPortOrderOf({ ...row, port_order: "most-room" }), []);
    assert.deepEqual(ownerPortOrderOf({ port_order: "rotate" }), []);
  });
});
