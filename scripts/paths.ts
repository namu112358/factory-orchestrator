/**
 * 引数で受けたファイルのパスを、使う前に実のパスに直し、置いてよいディレクトリの中かを確かめる（Sonar S8707）。
 * 道具はエージェントからも流せるので、思わぬ場所を読み書きさせない。順は、実のパスに直す → 確かめる → 使う
 */
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";

const inside = (real: string, dirs: readonly string[]): boolean =>
  dirs.some((dir) => {
    const base = realpathSync(dir);
    return real.startsWith(base.endsWith(sep) ? base : base + sep);
  });

/**
 * dirs のどれかの中なら実のパスを返し、外なら投げる。まだ無いファイル（書くファイル）は、親のディレクトリを実のパスに直して確かめる。
 * あるファイルは、それ自身を実のパスに直す（外を指すシンボリックリンクに書かない）
 */
export const pathInside = (path: string, dirs: readonly string[]): string => {
  const real = existsSync(path)
    ? realpathSync(path)
    : join(realpathSync(dirname(path)), basename(path));
  if (!inside(real, dirs))
    throw new Error(`置いてよいディレクトリ（${dirs.join("・")}）の外: ${path}`);
  return real;
};

/** 一時のファイルを置いてよいディレクトリ。Actions では RUNNER_TEMP（作業の木の外）に置く */
export const tempDirs = (env: Readonly<Record<string, string | undefined>>): string[] => [
  tmpdir(),
  ...(env["RUNNER_TEMP"] ? [env["RUNNER_TEMP"]] : []),
];

/** 配りの設定を作る道具（render-wrangler-config.ts）が読み書きするファイル */
export type RenderPaths = { base: string; out: string; secretsOut?: string; namesOut?: string };

/**
 * 元の設定と作るファイルは今のディレクトリの中、名前の一覧はそこか一時のディレクトリ、秘密の値は一時のディレクトリの中に限る。
 * 返すのは実のパス
 */
export const checkedPaths = (
  paths: RenderPaths,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): RenderPaths => {
  const temp = tempDirs(env);
  const { namesOut, secretsOut } = paths;
  return {
    base: pathInside(paths.base, [cwd]),
    out: pathInside(paths.out, [cwd]),
    ...(namesOut === undefined ? {} : { namesOut: pathInside(namesOut, [cwd, ...temp]) }),
    ...(secretsOut === undefined ? {} : { secretsOut: pathInside(secretsOut, temp) }),
  };
};
