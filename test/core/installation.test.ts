/**
 * GitHub App のインストールの出来事から、リポジトリの足し外しを読む（src/repository/core/installation.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  installationChange,
  isInstallationEvent,
  modeOnInstall,
  SHADOW_ADD_MAX,
} from "../../src/repository/core/installation.ts";

const repos = (...names: string[]) => names.map((full_name) => ({ full_name }));
const installation = { id: 1, app_id: 42 };

describe("installationChange", () => {
  it("installation の created・unsuspend は足す、deleted・suspend は外す", () => {
    const payload = { installation, repositories: repos("owner/a", "owner/b") };
    for (const action of ["created", "unsuspend"]) {
      assert.deepEqual(installationChange("installation", { ...payload, action }), {
        appId: 42,
        person: null,
        add: ["owner/a", "owner/b"],
        remove: [],
      });
    }
    for (const action of ["deleted", "suspend"]) {
      assert.deepEqual(installationChange("installation", { ...payload, action }), {
        appId: 42,
        person: null,
        add: [],
        remove: ["owner/a", "owner/b"],
      });
    }
  });

  it("installation_repositories は、足したものと外したものを読む", () => {
    assert.deepEqual(
      installationChange("installation_repositories", {
        action: "added",
        installation,
        repositories_added: repos("owner/a"),
        repositories_removed: [],
      }),
      { appId: 42, person: null, add: ["owner/a"], remove: [] },
    );
    assert.deepEqual(
      installationChange("installation_repositories", {
        action: "removed",
        installation,
        repositories_added: [],
        repositories_removed: repos("owner/b"),
      }),
      { appId: 42, person: null, add: [], remove: ["owner/b"] },
    );
  });

  it("入れた先が個人のアカウントのときだけ、そのログイン名を小文字で読む", () => {
    const person = (account: unknown) =>
      installationChange("installation", {
        action: "created",
        installation: { ...installation, account },
        repositories: [],
      })?.person;
    assert.equal(person({ login: "Owner", type: "User" }), "owner");
    assert.equal(person({ login: "Owner", type: "Organization" }), null);
    assert.equal(person({ login: 7, type: "User" }), null);
  });

  it("足し外しの無い出来事・ほかの出来事・読めない本文は null", () => {
    const payload = { installation, repositories: repos("owner/a") };
    assert.equal(
      installationChange("installation", { ...payload, action: "new_permissions_accepted" }),
      null,
    );
    assert.equal(installationChange("issues", { ...payload, action: "created" }), null);
    assert.equal(installationChange("installation", null), null);
    assert.equal(installationChange("installation_repositories", { action: "other" }), null);
  });

  it("形の合わない名前は飛ばし、App の ID が無ければ null にする", () => {
    assert.deepEqual(
      installationChange("installation", {
        action: "created",
        repositories: [{ full_name: "no-slash" }, { name: "x" }, 7, { full_name: "owner/ok" }],
      }),
      { appId: null, person: null, add: ["owner/ok"], remove: [] },
    );
  });
});

describe("isInstallationEvent・modeOnInstall", () => {
  it("インストールの 2 つの出来事だけを見分ける", () => {
    assert.equal(isInstallationEvent("installation"), true);
    assert.equal(isInstallationEvent("installation_repositories"), true);
    assert.equal(isInstallationEvent("installation_target"), false);
  });

  it("一度に足す数が上限までなら影、超えたら止め札", () => {
    assert.equal(modeOnInstall(SHADOW_ADD_MAX), "shadow");
    assert.equal(modeOnInstall(SHADOW_ADD_MAX + 1), "paused");
    assert.equal(modeOnInstall(1, true), "paused", "Worker の全体が止め札");
  });
});
