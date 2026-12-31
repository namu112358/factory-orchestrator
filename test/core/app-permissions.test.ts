import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MANIFEST_PERMISSIONS } from "../../src/console/core/manifest.ts";
import { APP_PERMISSIONS, missingAppPermissions } from "../../src/dispatch/core/app-permissions.ts";
import { WRITE_PERMISSIONS } from "../../src/dispatch/core/write-permissions.ts";

describe("本体の Worker の App に要る権限", () => {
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
    for (const use of ["issue", "labels", "pull"] as const) {
      for (const [name, level] of Object.entries(WRITE_PERMISSIONS[use])) {
        assert.equal(APP_PERMISSIONS[name], level);
      }
    }
  });

  it("書くトークンに頼む権限は、使い道ごとに要るものだけにする", () => {
    assert.deepEqual(WRITE_PERMISSIONS, {
      issue: { issues: "write" },
      labels: { issues: "write", pull_requests: "write" },
      session: { issues: "write", pull_requests: "read" },
      ready: { pull_requests: "write", contents: "write" },
      pull: { pull_requests: "write" },
      assignee: { pull_requests: "write", contents: "read", issues: "read" },
      evidence: { pull_requests: "write", contents: "read" },
      "approval-recall": { pull_requests: "write", contents: "read" },
      approval: { checks: "write", contents: "read", issues: "read", pull_requests: "read" },
      branch: { contents: "write", pull_requests: "write" },
      "thread-close": { contents: "write", pull_requests: "write" },
    });
  });

  it("App に求める Contents は、読むだけにする", () => {
    assert.equal(APP_PERMISSIONS["contents"], "read");
  });

  it("管理画面から作る App（App Manifest）の権限は、要る権限を満たす", () => {
    assert.deepEqual(missingAppPermissions(MANIFEST_PERMISSIONS), []);
  });
});
