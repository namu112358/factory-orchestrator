import * as v from "valibot";

/**
 * GitHub App のインストールの出来事（`installation`・`installation_repositories`）から、係が見るリポジトリの足し外しを読む。
 * App を入れたリポジトリを台帳に足し、外したリポジトリを止める（docs/design/repositories.md の「App のインストール」）
 */
export type InstallationChange = {
  /** 出来事を送った App。Worker の App と違えば、呼び手が捨てる */
  appId: number | null;
  add: string[];
  remove: string[];
};

const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

const names = v.fallback(
  v.pipe(
    v.array(v.unknown()),
    v.transform((items) =>
      items.flatMap((item) => {
        const read = v.safeParse(
          v.looseObject({ full_name: v.pipe(v.string(), v.regex(REPOSITORY_NAME)) }),
          item,
        );
        return read.success ? [read.output.full_name] : [];
      }),
    ),
  ),
  [],
);

const PayloadSchema = v.looseObject({
  action: v.string(),
  installation: v.fallback(v.looseObject({ app_id: v.fallback(v.nullable(v.number()), null) }), {
    app_id: null,
  }),
  repositories: names,
  repositories_added: names,
  repositories_removed: names,
});

/** 一時停止（suspend）は、App が GitHub を呼べなくなるので、外したのと同じに止める */
const ADDS = new Set(["created", "unsuspend"]);
const REMOVES = new Set(["deleted", "suspend"]);

export const isInstallationEvent = (event: string): boolean =>
  event === "installation" || event === "installation_repositories";

type Lists = Pick<InstallationChange, "add" | "remove">;

function listsOf(event: string, p: v.InferOutput<typeof PayloadSchema>): Lists | null {
  if (event === "installation_repositories") {
    const moved = p.action === "added" || p.action === "removed";
    return moved ? { add: p.repositories_added, remove: p.repositories_removed } : null;
  }
  const adds = event === "installation" && ADDS.has(p.action);
  const removes = event === "installation" && REMOVES.has(p.action);
  if (!adds && !removes) return null;
  return { add: adds ? p.repositories : [], remove: removes ? p.repositories : [] };
}

/** 足し外しの無い出来事（権限の承認など）・読めない本文は null */
export function installationChange(event: string, payload: unknown): InstallationChange | null {
  const read = v.safeParse(PayloadSchema, payload);
  const lists = read.success ? listsOf(event, read.output) : null;
  return read.success && lists !== null
    ? { appId: read.output.installation.app_id, ...lists }
    : null;
}

/**
 * 1 回の出来事で足すリポジトリが、この数までなら影で足す。超えたら止め札で足す
 * （アカウントの全部のリポジトリに入れたときに、毎時の突き合わせと D1 の書き込みを一度に増やさない。人が要るものを影に替える）
 */
export const SHADOW_ADD_MAX = 10;

export const modeOnInstall = (count: number): "shadow" | "paused" =>
  count <= SHADOW_ADD_MAX ? "shadow" : "paused";
