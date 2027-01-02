/** 有人セッションに実装させるか（Epic #2091）。on は、実装せずに Issue を Routine へ渡す。off は、人に頼まれれば実装してよい */
type HandoverMode = "on" | "off";

/** 知らない値を off と読むと、書き損じで、人の確かめが減る側に倒れる */
export const handoverModeOf = (value: string | undefined): HandoverMode =>
  value === "off" ? "off" : "on";
