// tsconfig.core.json（環境の型なし）だけが読む。Workers・Node の型にも同じ名前があるので、ほかの tsconfig では exclude する。
// 増やすのは、Workers と Node のどちらにもある標準の API の、core が使う部分だけ。

declare class URL {
  constructor(url: string, base?: string);
  readonly pathname: string;
  readonly protocol: string;
  readonly search: string;
  readonly hash: string;
}

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
