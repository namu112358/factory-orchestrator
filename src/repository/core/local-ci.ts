/** 手元の検査の記録の扱い（Epic #1660）。observe は、記録の無い push を断って記録を貯める。CI は減らさない */
type LocalCiMode = "off" | "observe";

/** `on` を含む知らない値で、push を断り始めたり CI を減らしたりしない */
export const localCiModeOf = (value: string | undefined): LocalCiMode =>
  value === "observe" ? "observe" : "off";
