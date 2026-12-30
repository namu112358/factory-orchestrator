const WIDTH = 92;
const HEIGHT = 30;
/** 線の太さが、上下で切れないための余白 */
const MARGIN = 2;

/** 推移の小さな線。グラフの部品は、埋め込みの書式を使うので足さない（CSP の style-src） */
export function TrendLine({
  values,
  label,
}: Readonly<{ values: readonly number[]; label: string }>) {
  const most = Math.max(...values, 1);
  const step = WIDTH / Math.max(values.length - 1, 1);
  const y = (value: number) => HEIGHT - MARGIN - (value / most) * (HEIGHT - 2 * MARGIN);
  return (
    <svg
      role="img"
      aria-label={`${label}（古い順に ${values.join("、")}）`}
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      preserveAspectRatio="none"
      className="h-7 w-20 overflow-visible text-info"
    >
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        vectorEffect="non-scaling-stroke"
        points={values.map((value, i) => `${i * step},${y(value)}`).join(" ")}
      />
    </svg>
  );
}
