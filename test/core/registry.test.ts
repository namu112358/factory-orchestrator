/**
 * 対象のリポジトリの台帳の読み方（src/repository/core/registry.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ENV_NAMES } from "../../src/repository/core/env-names.ts";
import {
  findWatched,
  namesRepository,
  OWN_DIRECTOR,
  parseSettings,
  repositoryEnv,
  repositoryMode,
  routePrefix,
  scopedRoute,
  watchedRepositories,
} from "../../src/repository/core/registry.ts";
import { chosenApprovalMode, chosenReviewScope } from "../../src/repository/repository.ts";

const row = (repository: string, mode = "live", settings = "{}") => ({
  repository,
  mode,
  settings,
});

describe("repositoryMode（動かし方）", () => {
  it("live と paused だけをそのまま読み、ほかの値・無い値は影にする", () => {
    assert.equal(repositoryMode("live"), "live");
    assert.equal(repositoryMode("paused"), "paused");
    assert.equal(repositoryMode("shadow"), "shadow");
    assert.equal(repositoryMode("Live"), "shadow");
    assert.equal(repositoryMode(""), "shadow");
    assert.equal(repositoryMode(undefined), "shadow");
  });
});

describe("parseSettings（行の設定の JSON）", () => {
  it("リポジトリごとに変えられる名前の文字列だけを読む", () => {
    assert.deepEqual(
      parseSettings(JSON.stringify({ BASE_BRANCH: "develop", CI_CHECK_NAMES: "build,test" })),
      {
        settings: { BASE_BRANCH: "develop", CI_CHECK_NAMES: "build,test" },
        ignored: [],
        malformed: false,
      },
    );
  });

  it("Worker で 1 つの名前・秘密の値の名前・表に無い名前は読まず、名前の順で並べる", () => {
    const parsed = parseSettings(
      JSON.stringify({
        WIP_LIMIT_TOTAL: "9",
        GITHUB_WRITE_TOKEN: "x",
        NOT_A_NAME: "x",
        BASE_BRANCH: "develop",
      }),
    );
    assert.deepEqual(parsed.settings, { BASE_BRANCH: "develop" });
    assert.deepEqual(parsed.ignored, ["GITHUB_WRITE_TOKEN", "NOT_A_NAME", "WIP_LIMIT_TOTAL"]);
  });

  it("動かし方は列で決めるので、設定に書いても読まない", () => {
    const parsed = parseSettings(JSON.stringify({ DIRECTOR_MODE: "live" }));
    assert.deepEqual(parsed.settings, {});
    assert.deepEqual(parsed.ignored, ["DIRECTOR_MODE"]);
  });

  it("文字列でない値と、入・切の名前の true・false でない値は読まない", () => {
    const parsed = parseSettings(
      JSON.stringify({ BASE_BRANCH: 1, PLAN_AUTO_REFINE: "yes", PLAN_OVERLAP_GATE: "false" }),
    );
    assert.deepEqual(parsed.settings, { PLAN_OVERLAP_GATE: "false" });
    assert.deepEqual(parsed.ignored, ["BASE_BRANCH", "PLAN_AUTO_REFINE"]);
  });

  it("JSON でない・オブジェクトでないなら、設定は空で malformed", () => {
    for (const text of ["", "{", "[]", "null", '"x"']) {
      assert.deepEqual(parseSettings(text), { settings: {}, ignored: [], malformed: true }, text);
    }
  });
});

describe("watchedRepositories（対象のリポジトリ）", () => {
  it("台帳が空なら、環境変数のリポジトリ 1 つを環境変数の動かし方で返す", () => {
    assert.deepEqual(
      watchedRepositories([], { GITHUB_REPOSITORY: "owner/one", DIRECTOR_MODE: "live" }),
      [
        {
          repository: "owner/one",
          mode: "live",
          source: "env",
          settings: {},
          ignored: [],
          malformed: false,
        },
      ],
    );
  });

  it("台帳も環境変数も空なら、何も無い", () => {
    assert.deepEqual(watchedRepositories([], {}), []);
    assert.deepEqual(watchedRepositories([], { GITHUB_REPOSITORY: " " }), []);
  });

  it("台帳に別のリポジトリを足しても、環境変数のリポジトリは環境変数のまま残る（名前の順）", () => {
    const watched = watchedRepositories([row("owner/two", "shadow")], {
      GITHUB_REPOSITORY: "owner/one",
      DIRECTOR_MODE: "live",
    });
    assert.deepEqual(
      watched.map((w) => [w.repository, w.mode, w.source]),
      [
        ["owner/one", "live", "env"],
        ["owner/two", "shadow", "registry"],
      ],
    );
  });

  it("環境変数のリポジトリに行があれば、行が勝つ（環境変数の動かし方は読まない）", () => {
    const watched = watchedRepositories(
      [row("owner/one", "paused", JSON.stringify({ BASE_BRANCH: "develop" }))],
      { GITHUB_REPOSITORY: "owner/one", DIRECTOR_MODE: "live" },
    );
    assert.equal(watched.length, 1);
    assert.equal(watched[0]?.mode, "paused");
    assert.equal(watched[0]?.source, "registry");
    assert.deepEqual(watched[0]?.settings, { BASE_BRANCH: "develop" });
  });

  it("行の綴りが環境変数と大文字・小文字・前後の空白だけ違っても、同じリポジトリとして 1 つにし、綴りは環境変数のものにする", () => {
    const watched = watchedRepositories([row(" Owner/One ", "paused")], {
      GITHUB_REPOSITORY: "owner/one",
      DIRECTOR_MODE: "live",
    });
    assert.deepEqual(
      watched.map((w) => [w.repository, w.mode, w.source]),
      [["owner/one", "paused", "registry"]],
    );
  });

  it("行の動かし方の書き損じは影にする", () => {
    assert.equal(watchedRepositories([row("owner/one", "LIVE")], {})[0]?.mode, "shadow");
  });
});

describe("repositoryEnv（そのリポジトリの仕事で読む環境変数）", () => {
  it("台帳の設定・リポジトリ・動かし方を重ね、ほかの値は Worker のまま", () => {
    const env = {
      GITHUB_REPOSITORY: "owner/one",
      DIRECTOR_MODE: "live",
      BASE_BRANCH: "main",
      WIP_LIMIT_TOTAL: "3",
    };
    const [two] = watchedRepositories(
      [row("owner/two", "shadow", JSON.stringify({ BASE_BRANCH: "develop" }))],
      {},
    );
    assert.ok(two);
    assert.deepEqual(repositoryEnv(env, two), {
      GITHUB_REPOSITORY: "owner/two",
      DIRECTOR_MODE: "shadow",
      BASE_BRANCH: "develop",
      WIP_LIMIT_TOTAL: "3",
      MERGE_MODE: undefined,
      COSTS_CAPPED: undefined,
      AUTO_START_PER_DAY: undefined,
      LOCAL_CI_MODE: undefined,
      HANDOVER_MODE: undefined,
      SELF_REVIEW_LIMIT: undefined,
      PROTECTED_PATHS: undefined,
      TRUNK_MERGE_PROTECTION: undefined,
      TRUNK_AUTO_MERGE: undefined,
      directorName: "owner/two",
    });
    assert.equal(env.GITHUB_REPOSITORY, "owner/one", "もとの env は変えない");
  });
});

describe("repositoryEnv の MERGE_MODE", () => {
  const env = { GITHUB_REPOSITORY: "owner/one", MERGE_MODE: "hotl" };
  const modeIn = (rows: Parameters<typeof watchedRepositories>[0], repository: string) =>
    repositoryEnv(env, findWatched(watchedRepositories(rows, env), repository)!).MERGE_MODE;
  const modeOf = (repository: string, settings: object) =>
    modeIn([row(repository, "live", JSON.stringify(settings))], repository);

  it("Worker の値は、行の無い環境変数のリポジトリだけに効き、行があれば行で決める", () => {
    assert.equal(modeIn([], "owner/one"), "hotl");
    assert.equal(modeOf("owner/one", {}), undefined);
    assert.equal(modeOf("owner/two", {}), undefined);
    assert.equal(modeOf("owner/two", { MERGE_MODE: "hitl" }), "hitl");
  });
});

it("支払い先の上限の印は、行の true だけを読み、Worker の値を継がない", () => {
  const env = { GITHUB_REPOSITORY: "owner/one", MERGE_MODE: "hotl", COSTS_CAPPED: "true" };
  const modeIn = (settings: string, given: object = env) => {
    const rows = [row("owner/one", "live", settings)];
    return chosenApprovalMode(repositoryEnv(given, watchedRepositories(rows, env)[0]!));
  };
  const capped = (value: unknown, mode = "hotl") =>
    modeIn(JSON.stringify({ MERGE_MODE: mode, COSTS_CAPPED: value }));
  assert.equal(capped("true"), "high-risk");
  for (const value of ["false", "True", "", true, undefined])
    assert.equal(capped(value), "hotl", JSON.stringify(value));
  assert.equal(capped("true", "hitl"), "behavior");
  assert.equal(modeIn('{"COSTS_CAPPED":"true"}'), undefined, "Merge Mode を選んでいない");
  assert.equal(modeIn("{"), undefined, "settings が壊れている");
});

it("今の段は、行の値から返す。支払い先の上限を確かめていない自律型は behavior、選んでいなければ undefined", () => {
  const env = { GITHUB_REPOSITORY: "owner/one", MERGE_MODE: "irreversible" };
  const scopeIn = (settings: object) => {
    const rows = [row("owner/one", "live", JSON.stringify(settings))];
    return chosenReviewScope(repositoryEnv(env, watchedRepositories(rows, env)[0]!));
  };
  for (const value of ["all", "behavior", "high-risk", "irreversible"])
    assert.equal(scopeIn({ MERGE_MODE: value }), value);
  assert.equal(scopeIn({ MERGE_MODE: "hotl" }), "behavior");
  assert.equal(scopeIn({ MERGE_MODE: "hotl", COSTS_CAPPED: "true" }), "high-risk");
  assert.equal(scopeIn({ MERGE_MODE: "?" }), "behavior");
  assert.equal(scopeIn({}), undefined);
});

it("repositoryEnv は、Worker の LOCAL_CI_MODE・HANDOVER_MODE・SELF_REVIEW_LIMIT を、台帳に行のあるリポジトリに継がない", () => {
  const values = { LOCAL_CI_MODE: "observe", HANDOVER_MODE: "off", SELF_REVIEW_LIMIT: "10" };
  const env = { GITHUB_REPOSITORY: "owner/one", ...values };
  const valuesIn = (...rows: Parameters<typeof watchedRepositories>[0]) => {
    const watched = findWatched(watchedRepositories(rows, env), "owner/one")!;
    const { LOCAL_CI_MODE, HANDOVER_MODE, SELF_REVIEW_LIMIT } = repositoryEnv(env, watched);
    return { LOCAL_CI_MODE, HANDOVER_MODE, SELF_REVIEW_LIMIT };
  };
  const none = { LOCAL_CI_MODE: undefined, HANDOVER_MODE: undefined, SELF_REVIEW_LIMIT: undefined };
  assert.deepEqual(valuesIn(), values);
  assert.deepEqual(valuesIn(row("owner/one", "live", "{}")), none);
});

describe("repositoryEnv の PROTECTED_PATHS", () => {
  const env = { GITHUB_REPOSITORY: "owner/one", PROTECTED_PATHS: "AGENTS.md" };
  const envIn = (rows: Parameters<typeof watchedRepositories>[0]) => {
    const watched = findWatched(watchedRepositories(rows, env), "owner/one");
    assert.ok(watched);
    const { PROTECTED_PATHS, unreadSettings } = repositoryEnv(env, watched);
    return [PROTECTED_PATHS, unreadSettings];
  };
  const withRow = (settings: string) => envIn([row("owner/one", "live", settings)]);

  it("Worker の値は、行のあるリポジトリに継がない", () => {
    assert.deepEqual(envIn([]), ["AGENTS.md", undefined]);
    assert.deepEqual(withRow("{}"), [undefined, undefined]);
    assert.deepEqual(withRow(JSON.stringify({ PROTECTED_PATHS: ".claude/" })), [
      ".claude/",
      undefined,
    ]);
  });

  it("文字列でない値と、JSON の壊れた settings は、設定なしと見分けられる", () => {
    assert.deepEqual(withRow(JSON.stringify({ PROTECTED_PATHS: [".claude/"] })), [
      undefined,
      "not-string",
    ]);
    assert.deepEqual(withRow("{"), [undefined, "malformed"]);
    assert.deepEqual(withRow(JSON.stringify({ BASE_BRANCH: 1 })), [undefined, undefined]);
  });
});

describe("リポジトリごとに変えられる名前（env-names の perRepository）", () => {
  it("秘密の値・前置きの規則・必ず要る名前には付けない（D1 に秘密の値を置かない）", () => {
    for (const r of ENV_NAMES.filter((e) => e.perRepository === true)) {
      assert.equal(r.kind, "var", r.name);
      assert.equal(r.need, "optional", r.name);
      assert.equal(r.prefix, undefined, r.name);
    }
  });
});

describe("オーケストレーターの名前（repositoryEnv の directorName・namesRepository・findWatched）", () => {
  const watchedOf = (repository: string) => {
    const watched = watchedRepositories([row(repository, "live")], {
      GITHUB_REPOSITORY: "owner/one",
    }).find((w) => w.source === "registry");
    assert.ok(watched);
    return watched;
  };

  it("環境変数のリポジトリのオーケストレーターは OWN_DIRECTOR のまま（綴りが違っても）、ほかはリポジトリの名前", () => {
    const env = { GITHUB_REPOSITORY: "owner/one" };
    assert.equal(repositoryEnv(env, watchedOf("Owner/One")).directorName, OWN_DIRECTOR);
    assert.equal(repositoryEnv(env, watchedOf("owner/two")).directorName, "owner/two");
    assert.equal(repositoryEnv({}, watchedOf("owner/two")).directorName, "owner/two");
  });

  it("リポジトリの名前の形（owner/name）のオーケストレーターだけが、台帳を読む", () => {
    assert.equal(namesRepository("owner/two"), true);
    assert.equal(namesRepository(OWN_DIRECTOR), false);
    assert.equal(namesRepository("chaos-1"), false);
  });

  it("findWatched は、大文字・小文字と前後の空白を区別せずに探す", () => {
    const watched = watchedRepositories([row("owner/two")], {});
    assert.equal(findWatched(watched, " Owner/Two ")?.repository, "owner/two");
    assert.equal(findWatched(watched, "owner/three"), undefined);
  });
});

describe("リポジトリの頭の付いた受け口のパス（scopedRoute・routePrefix）", () => {
  it("頭（/r/<owner>/<name>）があれば、リポジトリと残りのパスに分ける", () => {
    assert.deepEqual(scopedRoute("/r/owner/two/claim"), {
      repository: "owner/two",
      path: "/claim",
    });
    assert.deepEqual(scopedRoute("/r/owner/two/otlp/v1/logs"), {
      repository: "owner/two",
      path: "/otlp/v1/logs",
    });
  });

  it("頭が無い・形が足りないパスは、そのまま", () => {
    for (const path of ["/claim", "/r/owner/claim", "/r/owner/two", "/x/r/owner/two/claim"]) {
      assert.deepEqual(scopedRoute(path), { repository: null, path });
    }
  });

  it("頭を付けるのは、環境変数のリポジトリでない台帳のリポジトリだけ", () => {
    assert.equal(routePrefix({ GITHUB_REPOSITORY: "owner/one" }), "");
    assert.equal(routePrefix({ GITHUB_REPOSITORY: "owner/one", directorName: OWN_DIRECTOR }), "");
    assert.equal(
      routePrefix({ GITHUB_REPOSITORY: "owner/two", directorName: "owner/two" }),
      "/r/owner/two",
    );
    assert.deepEqual(
      scopedRoute(`${routePrefix({ GITHUB_REPOSITORY: "o/n", directorName: "o/n" })}/claim`),
      {
        repository: "o/n",
        path: "/claim",
      },
    );
  });
});
