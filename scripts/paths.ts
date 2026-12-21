/**
 * 引数で受けたファイルのパスを、使う前に実のパスに直し、置いてよいディレクトリの中かを確かめる（Sonar S8707）。
 * 道具はエージェントからも流せるので、思わぬ場所を読み書きさせない。順は、実のパスに直す → 確かめる → 使う
 */
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";

const outside = (path: string, dir: string): Error =>
  new Error(`置いてよいディレクトリ（${dir}）の外: ${path}`);

/**
 * dir の中なら実のパスを返し、外なら投げる。あるファイルはそれ自身を実のパスに直す（外を指すシンボリックリンクに書かない）。
 * まだ無いファイル（書くファイル）は、親のディレクトリを実のパスに直したパスで確かめる。
 * 指す先の無いシンボリックリンクは existsSync が false を返すが、書くとリンクの指す先（外かもしれない）にできるので断る。
 * それを見る lstat も、確かめた後のパスに使う
 */
export const fileInside = (path: string, dir: string): string => {
  const base = realpathSync(dir);
  if (existsSync(path)) {
    const resolved = realpathSync(path);
    if (!resolved.startsWith(base + sep)) throw outside(path, dir);
    return resolved;
  }
  const target = join(realpathSync(dirname(path)), basename(path));
  if (!target.startsWith(base + sep)) throw outside(path, dir);
  if (lstatSync(target, { throwIfNoEntry: false })) throw outside(path, dir);
  return target;
};

/** dir の中のファイルだけを読む */
export const readInside = (path: string, dir: string): string =>
  readFileSync(fileInside(path, dir), "utf8");

/** dir の中のファイルだけに書く。mode を渡すと、作るファイルの権限にする */
export const writeInside = (path: string, dir: string, data: string, mode?: number): void => {
  writeFileSync(fileInside(path, dir), data, mode === undefined ? {} : { mode });
};

/** dir 自身かその中のディレクトリなら実のパスを返し、外なら投げる */
export const dirInside = (path: string, dir: string): string => {
  const base = realpathSync(dir);
  const resolved = realpathSync(path);
  if (resolved !== base && !resolved.startsWith(base + sep)) throw outside(path, dir);
  return resolved;
};

/** 一時のファイルを置くディレクトリ。Actions では RUNNER_TEMP（作業の木の外） */
export const tempDir = (env: Readonly<Record<string, string | undefined>>): string =>
  env["RUNNER_TEMP"] || tmpdir();
