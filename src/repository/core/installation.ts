import * as v from "valibot";

/**
 * GitHub App のインストールの出来事（`installation`・`installation_repositories`）から、対象のリポジトリの足し外しを読む。
 * App を入れたリポジトリを台帳に足し、外したリポジトリを止める（docs/design/repositories.md の「App のインストール」）
 */
export type InstallationChange = {
  /** 出来事を送った App。Worker の App と違えば、呼び手が捨てる */
  appId: number | null;
  /** App を入れた先が個人のアカウントなら、そのログイン名（小文字）。組織・読めないときは null */
  person: string | null;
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

const person = v.fallback(
  v.nullable(
    v.pipe(
      v.looseObject({ type: v.literal("User"), login: v.string() }),
      v.transform(({ login }) => login.toLowerCase()),
    ),
  ),
  null,
);

const PayloadSchema = v.looseObject({
  action: v.string(),
  installation: v.fallback(
    v.looseObject({
      app_id: v.fallback(v.nullable(v.number()), null),
      account: v.optional(person, null),
    }),
    { app_id: null, account: null },
  ),
  repositories: names,
  repositories_added: names,
  repositories_removed: names,
});

/** 一時停止（suspend）は、App が GitHub を呼べなくなるので、外したのと同じに止める */
const ADDS = new Set(["created", "unsuspend"]);
const REMOVES = new Set(["deleted", "suspend"]);

type Lists = Pick<InstallationChange, "add" | "remove">;

type Payload = v.InferOutput<typeof PayloadSchema>;

/** `installation`: 入れた・外したときの、インストールの全部のリポジトリ */
function wholeOf(p: Payload): Lists | null {
  if (ADDS.has(p.action)) return { add: p.repositories, remove: [] };
  return REMOVES.has(p.action) ? { add: [], remove: p.repositories } : null;
}

/** `installation_repositories`: 入れてある App の、選んだリポジトリの足し外し */
function movedOf(p: Payload): Lists | null {
  const moved = p.action === "added" || p.action === "removed";
  return moved ? { add: p.repositories_added, remove: p.repositories_removed } : null;
}

const READERS: Record<string, (p: Payload) => Lists | null> = {
  installation: wholeOf,
  installation_repositories: movedOf,
};

export const isInstallationEvent = (event: string): boolean => Object.hasOwn(READERS, event);

/** 足し外しの無い出来事（権限の承認など）・読めない本文は null */
export function installationChange(event: string, payload: unknown): InstallationChange | null {
  const read = v.safeParse(PayloadSchema, payload);
  const lists = read.success ? (READERS[event]?.(read.output) ?? null) : null;
  if (!read.success || lists === null) return null;
  const { app_id: appId, account } = read.output.installation;
  return { appId, person: account, ...lists };
}

/**
 * 1 回の出来事で足すリポジトリが、この数までなら影で足す。超えたら止め札で足す
 * （アカウントの全部のリポジトリに入れたときに、毎時の突き合わせと D1 の書き込みを一度に増やさない。人が要るものを影に替える）
 */
export const SHADOW_ADD_MAX = 10;

/** stopped: Worker の全体が止め札（止めている間に入れたリポジトリは、止めたまま足す。ラベルも作らない） */
export const modeOnInstall = (count: number, stopped = false): "shadow" | "paused" =>
  !stopped && count <= SHADOW_ADD_MAX ? "shadow" : "paused";

/**
 * 足したリポジトリに流れのラベルを作る頼み（GitHub への写しのキューに積む。受け手は src/dispatch/label-setup.ts）。
 * repository は、キューの受け手がリポジトリの環境変数を決めるのに読む（src/repository/scope.ts の repositoryOfMessage）
 */
type LabelSetupRequest = { kind: "label-setup"; repository: string };

export const labelSetupRequest = (repository: string): LabelSetupRequest => ({
  kind: "label-setup",
  repository,
});

export const isLabelSetupRequest = (x: unknown): x is LabelSetupRequest =>
  v.is(v.looseObject({ kind: v.literal("label-setup"), repository: v.string() }), x);
