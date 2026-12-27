/** 共通の見立ての基準（docs/jobs/assess.md）に、管理画面でリポジトリごとに書いた追加の指示を足す。空なら基準のまま */
export const withInstructions = (guide: string, instructions: string): string =>
  instructions === ""
    ? guide
    : `${guide.trimEnd()}

## このリポジトリの追加の指示

このリポジトリを管理する人が書いた指示です。上の基準と食い違うときは、こちらに従います。

${instructions}
`;
