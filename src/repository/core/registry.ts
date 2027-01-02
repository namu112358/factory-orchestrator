/**
 * 対象のリポジトリの台帳（D1 の `repositories`）の読み方。
 * 台帳に行のあるリポジトリは、行の動かし方と設定で動く。行の無いリポジトリは、Worker の環境変数（`GITHUB_REPOSITORY`）の
 * 1 つだけで、設定も環境変数のまま（台帳が空なら、リポジトリごとに配る今までの形と同じ）。
 */

import { byCodeUnit } from "../../flow/core/order.ts";
import { ENV_NAMES } from "./env-names.ts";

export type RegistryRow = { repository: string; mode: string; settings: string };

type RepositoryMode = "live" | "shadow" | "paused";

export type WatchedRepository = {
  repository: string;
  mode: RepositoryMode;
  /** 台帳の行で決まったか、Worker の環境変数で決まったか */
  source: "registry" | "env";
  /** 環境変数に重ねる設定（名前 → 値）。source が env なら空 */
  settings: Readonly<Record<string, string>>;
  /** 行の設定のうち、読まなかった名前（リポジトリごとに変えられない名前・文字列でない値・入・切でない値） */
  ignored: readonly string[];
  /** 行の設定が JSON のオブジェクトでなかった */
  malformed: boolean;
};

type RegistryEnv = { GITHUB_REPOSITORY?: string; DIRECTOR_MODE?: string };

/** 動かし方は、行の `mode` の列だけで決める（設定の JSON に書いても読まない） */
const SETTING_ROWS = ENV_NAMES.filter(
  (row) => row.perRepository === true && row.name !== "DIRECTOR_MODE",
);

/** "live"・"paused" でない値は影（`DIRECTOR_MODE` の読み方と同じ。書き損じで書き込みを始めない） */
export function repositoryMode(value: string | undefined): RepositoryMode {
  if (value === "live" || value === "paused") return value;
  return "shadow";
}

type ParsedSettings = Pick<WatchedRepository, "settings" | "ignored" | "malformed">;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const accepts = (name: string, value: unknown): value is string => {
  const row = SETTING_ROWS.find((r) => r.name === name);
  if (row === undefined || typeof value !== "string") return false;
  return row.flag !== true || value === "true" || value === "false";
};

export function parseSettings(text: string): ParsedSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { settings: {}, ignored: [], malformed: true };
  }
  if (!isRecord(parsed)) return { settings: {}, ignored: [], malformed: true };
  const settings: Record<string, string> = {};
  const ignored: string[] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (accepts(name, value)) settings[name] = value;
    else ignored.push(name);
  }
  return { settings, ignored: ignored.toSorted(byCodeUnit), malformed: false };
}

/**
 * GitHub はリポジトリの名前の大文字と小文字を区別しない。手で足した行の綴りが環境変数と違っても、同じリポジトリとして扱う。
 * そのときの綴りは環境変数のもの（D1 の記録の `repository` の列に、もう入っている綴り）にする
 */
export const sameRepository = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * 対象のリポジトリ（名前の順）。環境変数のリポジトリは、台帳に行が無ければ環境変数のまま足す
 * （台帳に 2 つめを足しても、もとのリポジトリの動きを変えない）。
 */
export function watchedRepositories(
  rows: readonly RegistryRow[],
  env: RegistryEnv,
): WatchedRepository[] {
  const own = env.GITHUB_REPOSITORY?.trim() ?? "";
  const watched: WatchedRepository[] = rows.map((row) => ({
    repository: sameRepository(row.repository, own) ? own : row.repository.trim(),
    mode: repositoryMode(row.mode),
    source: "registry",
    ...parseSettings(row.settings),
  }));
  if (own !== "" && !watched.some((w) => w.repository === own)) {
    watched.push({
      repository: own,
      mode: repositoryMode(env.DIRECTOR_MODE),
      source: "env",
      settings: {},
      ignored: [],
      malformed: false,
    });
  }
  return watched.sort((a, b) => byCodeUnit(a.repository, b.repository));
}

/** 環境変数のリポジトリのオーケストレーター（Durable Object）の名前。台帳を足す前からの中身が、この名前に付いている */
export const OWN_DIRECTOR = "main";

/**
 * オーケストレーターの名前が、台帳のリポジトリのものか。リポジトリの名前（owner/name）をそのままオーケストレーターの名前にするので、"/" の有無で分かる。
 * OWN_DIRECTOR と、"/" の無い名前のオーケストレーターは、Worker の環境変数のまま動く
 */
export const namesRepository = (director: string): boolean => director.includes("/");

export function findWatched(
  watched: readonly WatchedRepository[],
  repository: string,
): WatchedRepository | undefined {
  return watched.find((w) => sameRepository(w.repository, repository));
}

/** 台帳に行のあるリポジトリには継がない Worker の値。止め方は持ち主が行で選び、画面も行だけを見せる（docs/design/console.md） */
const NOT_INHERITED = {
  MERGE_MODE: undefined,
  COSTS_CAPPED: undefined,
  AUTO_START_PER_DAY: undefined,
  LOCAL_CI_MODE: undefined,
  HANDOVER_MODE: undefined,
  SELF_REVIEW_LIMIT: undefined,
  PROTECTED_PATHS: undefined,
  TRUNK_MERGE_PROTECTION: undefined,
  TRUNK_AUTO_MERGE: undefined,
};

/**
 * 守りの設定を読めなかったわけ。設定が無いのと取り違えると守りが外れるので、判定まで渡す。
 * malformed: settings が JSON のオブジェクトでない・not-string: PROTECTED_PATHS が文字列でない・unavailable: 台帳を読めない
 */
export type UnreadSettings = "malformed" | "not-string" | "unavailable";

const unreadOf = ({ malformed, ignored }: WatchedRepository): UnreadSettings | undefined => {
  if (malformed) return "malformed";
  return ignored.includes("PROTECTED_PATHS") ? "not-string" : undefined;
};

/**
 * そのリポジトリの仕事で読む環境変数。台帳の設定と動かし方を、Worker の環境変数に重ねる。
 * directorName はオーケストレーターの名前。環境変数のリポジトリは OWN_DIRECTOR のまま（名前を変えると台帳が空になる）、
 * ほかはリポジトリの名前。env には、重ねる前の Worker の環境変数を渡す
 */
export function repositoryEnv<E extends RegistryEnv>(
  env: E,
  watched: WatchedRepository,
): E & { directorName: string; unreadSettings?: UnreadSettings } {
  const unreadSettings = unreadOf(watched);
  const own = sameRepository(watched.repository, env.GITHUB_REPOSITORY ?? "");
  return {
    ...env,
    ...(watched.source === "env" ? {} : NOT_INHERITED),
    ...watched.settings,
    GITHUB_REPOSITORY: watched.repository,
    DIRECTOR_MODE: watched.mode,
    directorName: own ? OWN_DIRECTOR : watched.repository,
    ...(unreadSettings === undefined ? {} : { unreadSettings }),
  };
}

const SCOPED_ROUTE = /^\/r\/([^/]+\/[^/]+)(\/.*)$/u;

/**
 * 台帳のリポジトリの受け口は、パスの頭にリポジトリを持つ（`/r/<owner>/<name>/claim`）。Routine は、起動の文の `claim_url` と
 * `/claim` の答えの `done_url` で頭を知るので、Routine の環境の URL には頭を入れなくてよい（頭まで入れた前の形の環境も動く）。
 * 頭の無いパスは、環境変数のリポジトリのもの（repository は null）。頭の無い OTLP だけは、セッションのリポジトリに結ぶ
 * （src/telemetry/otlp.ts の recordScope）
 */
export function scopedRoute(pathname: string): { repository: string | null; path: string } {
  const [, repository, path] = SCOPED_ROUTE.exec(pathname) ?? [];
  if (repository === undefined || path === undefined) return { repository: null, path: pathname };
  return { repository, path };
}

/** 受け口のパスの頭。環境変数のリポジトリ（directorName が無い・OWN_DIRECTOR）は、今までどおり頭を付けない */
export function routePrefix(env: { directorName?: string; GITHUB_REPOSITORY?: string }): string {
  const scoped = env.directorName !== undefined && env.directorName !== OWN_DIRECTOR;
  return scoped ? `/r/${env.GITHUB_REPOSITORY ?? ""}` : "";
}
