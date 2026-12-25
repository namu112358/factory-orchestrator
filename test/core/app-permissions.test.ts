import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { APP_PERMISSIONS, missingAppPermissions } from "../../src/dispatch/core/app-permissions.ts";
import { WRITE_PERMISSIONS } from "../../src/dispatch/core/write-permissions.ts";

describe("係の App に要る権限", () => {
  it("要る段より上の権限は足りている。無い・下の段・読めない値は、足りない", () => {
    const enough = { checks: "write", contents: "read", issues: "admin", pull_requests: "write" };
    assert.deepEqual(missingAppPermissions(enough), []);
    assert.deepEqual(missingAppPermissions({ ...enough, issues: "read", checks: undefined }), [
      "checks:read",
      "issues:write",
    ]);
    assert.deepEqual(missingAppPermissions({ contents: 1, pull_requests: "none" }), [
      "checks:read",
      "contents:read",
      "issues:write",
      "pull_requests:write",
    ]);
  });

  it("Issue と PR に書くトークンに頼む権限は、要る権限に入っている", () => {
    for (const use of ["issue", "pull"] as const) {
      for (const [name, level] of Object.entries(WRITE_PERMISSIONS[use])) {
        assert.equal(APP_PERMISSIONS[name], level);
      }
    }
  });
});
