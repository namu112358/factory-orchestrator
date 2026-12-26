/** 前後の画像を、PR の Artifacts のタブに置く 1 つの HTML にまとめる */

/** webp は base64。同じ画面でも描くたびに 1 段ほど違う画素が出るので、前後は、それが丸められる圧縮の後で比べる */
export type Shot = { label: string; webp: string };
/** failed: 途中でできなくなった操作。変更前の版に、まだ無い画面・操作もこうなる */
export type Take = { shots: readonly Shot[]; failed?: string };
export type Pair = { name: string; before: Take; after: Take };

/** 置けると確かめてある長さ（docs/jobs/implement.md の「証拠を付ける」） */
const MAX_EVIDENCE_CHARS = 900_000;

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};
const escape = (text: string): string => text.replaceAll(/[&<>"]/gu, (c) => ENTITIES[c] ?? c);

/** 撮れなかった場面は、前後の理由が同じでも、変わらなかったとは言わない */
const same = ({ before, after }: Pair): boolean => {
  const images = ({ shots }: Take): string => shots.map((shot) => shot.webp).join(",");
  const complete = [before, after].every((taken) => taken.failed === undefined);
  return complete && images(before) === images(after);
};

const STYLE = `body{font:15px/1.7 system-ui,sans-serif;margin:24px auto;max-width:1400px;padding:0 16px;color:#1f2328;background:#fff}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start}
img{max-width:100%;border:1px solid #d1d9e0;border-radius:6px}
figure{margin:0}figcaption{font-weight:600}h3{margin:20px 0 4px}`;

function side(title: string, take: Take, step: number): string {
  const shot = take.shots[step];
  const reached = step === take.shots.length && take.failed !== undefined;
  const reason = reached ? `ここでできなくなりました: ${take.failed}` : "画像はありません";
  const image =
    shot === undefined
      ? `<p>${escape(reason)}</p>`
      : `<img alt="${title}: ${escape(shot.label)}" src="data:image/webp;base64,${shot.webp}">`;
  return `<figure><figcaption>${title}</figcaption>${image}</figure>`;
}

/** できなくなった操作も 1 段に数え、理由を出す */
const stepsOf = ({ shots, failed }: Take): number => shots.length + (failed === undefined ? 0 : 1);

function section({ name, before, after }: Pair): string {
  const longer = before.shots.length > after.shots.length ? before : after;
  const count = Math.max(stepsOf(before), stepsOf(after));
  const steps = Array.from({ length: count }, (_, i) => {
    const label = longer.shots[i]?.label ?? "次の操作";
    const unchanged =
      after.shots[i] !== undefined && before.shots[i]?.webp === after.shots[i]?.webp;
    const sides = unchanged
      ? side("変更前も変更後も同じ", after, i)
      : `${side("変更前", before, i)}${side("変更後", after, i)}`;
    return `<h3>${i + 1}. ${escape(label)}</h3>\n<div class="pair">${sides}</div>`;
  });
  return `<h2>${escape(name)}</h2>\n${steps.join("\n")}`;
}

type Commits = { before: string; after: string };

export function evidencePage(pairs: readonly Pair[], commits: Commits): string {
  const changed = pairs.filter((pair) => !same(pair));
  const kept = pairs.filter(same).map((pair) => escape(pair.name));
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>管理画面の変更前と変更後</title><style>${STYLE}</style></head>
<body><h1>管理画面の変更前と変更後</h1>
<p>変更前 <code>${escape(commits.before)}</code>　変更後 <code>${escape(commits.after)}</code><br>
作り物のデータで動かした画面です。操作は、どちらの版でも同じ手順で行いました。</p>
${changed.length === 0 ? "<p>見た目の変わった場面はありません。</p>" : changed.map(section).join("\n")}
${kept.length === 0 ? "" : `<h2>変わらなかった場面</h2><p>${kept.join("、")}</p>`}
</body></html>
`;
}

export type Encode = (image: string, scale: number) => Promise<string>;

const SCALES = [0.7, 0.5, 0.35];

/** PR に置ける長さに収まるまで、画像を縮める。それでも長ければ投げる */
export async function fittingPage(
  pairs: readonly Pair[],
  commits: Commits,
  encode: Encode,
): Promise<string> {
  const full = evidencePage(pairs, commits);
  if (full.length <= MAX_EVIDENCE_CHARS) return full;
  for (const scale of SCALES) {
    const shrink = async (taken: Take): Promise<Take> => ({
      ...taken,
      shots: await Promise.all(
        taken.shots.map(async (shot) => ({ ...shot, webp: await encode(shot.webp, scale) })),
      ),
    });
    const smaller = await Promise.all(
      pairs.map(async ({ name, before, after }) => ({
        name,
        before: await shrink(before),
        after: await shrink(after),
      })),
    );
    const html = evidencePage(smaller, commits);
    if (html.length <= MAX_EVIDENCE_CHARS) return html;
  }
  throw new Error(
    `長すぎて PR に置けません（${MAX_EVIDENCE_CHARS} 文字まで）。--only で場面を絞る`,
  );
}
