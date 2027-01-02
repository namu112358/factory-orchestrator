# Changelog

## [0.33.0](https://github.com/namu112358/factory-orchestrator/compare/v0.32.0...v0.33.0) (2027-01-02)


### 足したこと

* **console:** ハンドオーバーモードを、リポジトリごとに選ぶ API を足し、GET /installed で答える ([#2460](https://github.com/namu112358/factory-orchestrator/issues/2460)) ([e7b1bef](https://github.com/namu112358/factory-orchestrator/commit/e7b1bef7573c06788022c7303ad99c01b9f4c823))
* **console:** ハンドオーバーモードを選ぶ API を足し、GET /installed で答える ([e7b1bef](https://github.com/namu112358/factory-orchestrator/commit/e7b1bef7573c06788022c7303ad99c01b9f4c823)), refs [#2319](https://github.com/namu112358/factory-orchestrator/issues/2319)
* **d1:** 30 日たった利用記録の合計を残し、費用の集計を合わせて読む ([#2432](https://github.com/namu112358/factory-orchestrator/issues/2432)) ([48329b4](https://github.com/namu112358/factory-orchestrator/commit/48329b4a50f28966b3509576adbb6654ff13f63a))
* **director:** next:research で、Issue を調査に回せるようにする ([#2516](https://github.com/namu112358/factory-orchestrator/issues/2516)) ([061351e](https://github.com/namu112358/factory-orchestrator/commit/061351e8af86b73fe45263e4feee8dffa7e5c17c))
* **director:** 分けた PR のマージの後、残りの実装を自動で続ける ([#2456](https://github.com/namu112358/factory-orchestrator/issues/2456)) ([495289f](https://github.com/namu112358/factory-orchestrator/commit/495289fc3f4dc329820b072e01b52f9ce00282ad))
* **dispatch:** 「レビューする対象」を選んでいないリポジトリを、「振る舞いの変更」として扱う ([#2504](https://github.com/namu112358/factory-orchestrator/issues/2504)) ([76af2a6](https://github.com/namu112358/factory-orchestrator/commit/76af2a6a4030b429479f34dc905a58115bbf6d5e))
* **dispatch:** 2 体で実装した回の結果を /done で受けて残し、1 体の PR と比べられるようにする ([#2418](https://github.com/namu112358/factory-orchestrator/issues/2418)) ([6226e40](https://github.com/namu112358/factory-orchestrator/commit/6226e4025df10e123d2449928502d89e00dc34e8))
* **dispatch:** 人の名義の PR の作り直しに関わる PR は、区分によらず承認を待たせる ([#2538](https://github.com/namu112358/factory-orchestrator/issues/2538)) ([bb2e55c](https://github.com/namu112358/factory-orchestrator/commit/bb2e55c19015bcf5e034af0943a175e679a9d4ca))
* **dispatch:** 回から届いた Claude の使用量を、アカウントごとに D1 に残す ([#2474](https://github.com/namu112358/factory-orchestrator/issues/2474)) ([1ad7e1c](https://github.com/namu112358/factory-orchestrator/commit/1ad7e1c6aba9a6612b0e3883afdd7e1b32814bb2))
* **jobs:** 書き方の検査だけが落ちた直しを、短い手順と安いモデルで進める ([#2479](https://github.com/namu112358/factory-orchestrator/issues/2479)) ([cbf0cc4](https://github.com/namu112358/factory-orchestrator/commit/cbf0cc4b339e90720fe2bb84937acaf84f2ccb7a))
* **reconcile:** チェックの記録を消しても CI の時間を比べられるように、合計を D1 に残す ([#2415](https://github.com/namu112358/factory-orchestrator/issues/2415)) ([9205570](https://github.com/namu112358/factory-orchestrator/commit/920557092dbdda918acd669602d2a720df170e06))
* **reconcile:** 自動で始める範囲が広がったら、たまっている Issue をすぐに見直す口を足す ([#2458](https://github.com/namu112358/factory-orchestrator/issues/2458)) ([2037814](https://github.com/namu112358/factory-orchestrator/commit/2037814b98ecb502baed4d034d637fe79405cb29))
* **release:** 版の PR のコメントの先頭に、DB の変更の一覧を出す ([#2478](https://github.com/namu112358/factory-orchestrator/issues/2478)) ([ae014c7](https://github.com/namu112358/factory-orchestrator/commit/ae014c729f0a8c469e762f636065f9bdae608959))


### 直したこと

* **director:** AI の回が作った PR も、next:human が付いている間は Ready にせず、直しも起こさない ([#2437](https://github.com/namu112358/factory-orchestrator/issues/2437)) ([089158f](https://github.com/namu112358/factory-orchestrator/commit/089158ffc4756aab233b8571cc9a4f019579913d))

## [0.32.0](https://github.com/namu112358/factory-orchestrator/compare/v0.31.0...v0.32.0) (2027-01-02)


### 足したこと

* **console:** 2 体で実装するモードを、全リポジトリ共通で入・切する API を足す ([#2482](https://github.com/namu112358/factory-orchestrator/issues/2482)) ([1b88674](https://github.com/namu112358/factory-orchestrator/commit/1b8867404640e572ff7238a5080b7de1fd33c686)), refs [#2376](https://github.com/namu112358/factory-orchestrator/issues/2376)
* **console:** D1 の割合と満杯の見込みの日を返す API を足す ([#2487](https://github.com/namu112358/factory-orchestrator/issues/2487)) ([24e10d8](https://github.com/namu112358/factory-orchestrator/commit/24e10d89b5f065d6598f7130b86bf0b983833daf))
* **console:** カンバンの API に、止まっている目的と、詰まりの今の段階を足す ([#2471](https://github.com/namu112358/factory-orchestrator/issues/2471)) ([8bdf9d3](https://github.com/namu112358/factory-orchestrator/commit/8bdf9d3aa4797913538a16025831a64449e33b80))
* **director:** AFK の人の実装は、会話の PR と重なっても待たずに始める ([#2523](https://github.com/namu112358/factory-orchestrator/issues/2523)) ([4e83a33](https://github.com/namu112358/factory-orchestrator/commit/4e83a335c53adad5ab2115675598b236e4de9793))
* **director:** AFK の人の実装は、重なる相手が Approve 待ちなら待たずに始める ([#2519](https://github.com/namu112358/factory-orchestrator/issues/2519)) ([8a970b5](https://github.com/namu112358/factory-orchestrator/commit/8a970b5323e55fd3b79867c4b2c0014c62b5b3d0))
* **director:** AFK の始まりで、その人の開いた PR を見直しに積む ([#2527](https://github.com/namu112358/factory-orchestrator/issues/2527)) ([9604efd](https://github.com/namu112358/factory-orchestrator/commit/9604efdfe77336494d6bf5267930d54d927be6dd))
* **director:** AFK の始まりで、その人の開いた PR を見直す ([9604efd](https://github.com/namu112358/factory-orchestrator/commit/9604efdfe77336494d6bf5267930d54d927be6dd)), refs [#2308](https://github.com/namu112358/factory-orchestrator/issues/2308)
* **director:** AFK の間、衝突していない会話の PR にも Approve 待ちの印を付ける ([#2532](https://github.com/namu112358/factory-orchestrator/issues/2532)) ([a3250ef](https://github.com/namu112358/factory-orchestrator/commit/a3250ef149f281a747593500289dc974e9e22ef0)), refs [#2308](https://github.com/namu112358/factory-orchestrator/issues/2308)
* **director:** AFK の間に Approve を待っていた PR に、台帳で印を付ける ([#2522](https://github.com/namu112358/factory-orchestrator/issues/2522)) ([078e69f](https://github.com/namu112358/factory-orchestrator/commit/078e69f0586f54fb889bb86885a2f2fb255ce6b6))
* **director:** AFK の間は、Approve の要る PR に衝突だけの直しを起動しない ([#2472](https://github.com/namu112358/factory-orchestrator/issues/2472)) ([ef2e472](https://github.com/namu112358/factory-orchestrator/commit/ef2e472172bfeb7b5e64ea1d179cef8ec8dd58f1))
* **director:** AFK の間は、会話で進めた PR にも衝突だけの直しを起動しない ([#2513](https://github.com/namu112358/factory-orchestrator/issues/2513)) ([17734ce](https://github.com/namu112358/factory-orchestrator/commit/17734ceefc16421ab40e2224d711931c867aca3b)), refs [#2305](https://github.com/namu112358/factory-orchestrator/issues/2305)
* **director:** 人の名義の PR の作り直しを始めるとき、まだ取られていない回を引き上げる ([#2530](https://github.com/namu112358/factory-orchestrator/issues/2530)) ([5622232](https://github.com/namu112358/factory-orchestrator/commit/562223244b785ce472e41b8bd1a02afd8385392c)), refs [#2262](https://github.com/namu112358/factory-orchestrator/issues/2262)
* **director:** 人の名義の PR を作り直す途中は、指す Issue の見直しを止める ([#2465](https://github.com/namu112358/factory-orchestrator/issues/2465)) ([367d175](https://github.com/namu112358/factory-orchestrator/commit/367d175e142c0292d71cb950f8fb78adbaa3bae0))
* **director:** 作り直しの次の一手の判定と、承認を止める行を答える口を足す ([#2534](https://github.com/namu112358/factory-orchestrator/issues/2534)) ([7478b34](https://github.com/namu112358/factory-orchestrator/commit/7478b34d38d8f9f340a6938785423ba57bc7a544))
* **director:** 書き込みの上限に当たった時刻と捨てた数を、後から見られるように残す ([#2483](https://github.com/namu112358/factory-orchestrator/issues/2483)) ([672a99a](https://github.com/namu112358/factory-orchestrator/commit/672a99a5c0c68a69fde4f1b420ec31d65e19eec4))
* **director:** 直しの回を頼んだ時点の、返信の無い指摘の ID を回の行に残す ([#2475](https://github.com/namu112358/factory-orchestrator/issues/2475)) ([4c10a20](https://github.com/namu112358/factory-orchestrator/commit/4c10a20f5549f0c5fd239f9b96aa70710c697bf3))
* **director:** 積む相手のある実装の回に、/claim の base で下の層のブランチを渡す ([#2477](https://github.com/namu112358/factory-orchestrator/issues/2477)) ([588ca01](https://github.com/namu112358/factory-orchestrator/commit/588ca01ee7ad3fa2adf33725e6c3127f6aac6828))
* **director:** 重なる PR を入れる順と、次に入れる 1 本を決める関数を足す ([#2518](https://github.com/namu112358/factory-orchestrator/issues/2518)) ([6ca214f](https://github.com/namu112358/factory-orchestrator/commit/6ca214fb6317faad4e0b5a5543ae10baf3753752))
* **github:** AI の回の PR に残る返信の無い指摘を、見直しで読む ([#2459](https://github.com/namu112358/factory-orchestrator/issues/2459)) ([6cf28ce](https://github.com/namu112358/factory-orchestrator/commit/6cf28cee449c5b183133baf6fe1b277debda79f7))


### 直したこと

* **console:** 全体の上限が伝わるまで、ホームの空き枠を「確かめ中」と出す ([#2507](https://github.com/namu112358/factory-orchestrator/issues/2507)) ([f5ad040](https://github.com/namu112358/factory-orchestrator/commit/f5ad0408062a35df5b54bf4b80657981af2338a4))
* **director:** 分割の印が消えた子の Issue を、段階が「広い」でも標準の上限で見る ([#2469](https://github.com/namu112358/factory-orchestrator/issues/2469)) ([f7d881d](https://github.com/namu112358/factory-orchestrator/commit/f7d881d3945351f69143f5811764171b95cb1f97)), refs [#2454](https://github.com/namu112358/factory-orchestrator/issues/2454)
* **director:** 直しの回と遅れの判定が、PR の今の向き先を土台にする ([ab06bbf](https://github.com/namu112358/factory-orchestrator/commit/ab06bbf820668c5cf067751ab73766e252687a3d)), refs [#2313](https://github.com/namu112358/factory-orchestrator/issues/2313)
* **github:** 直しの回と遅れの判定が、PR の今の向き先を土台にする ([#2473](https://github.com/namu112358/factory-orchestrator/issues/2473)) ([ab06bbf](https://github.com/namu112358/factory-orchestrator/commit/ab06bbf820668c5cf067751ab73766e252687a3d))

## [0.31.0](https://github.com/namu112358/factory-orchestrator/compare/v0.30.0...v0.31.0) (2027-01-01)


### 足したこと

* **console:** カンバンの API に、今日マージした PR を足す ([#2233](https://github.com/namu112358/factory-orchestrator/issues/2233)) ([d669a21](https://github.com/namu112358/factory-orchestrator/commit/d669a21fb2940b4292aac573457a4aecd06c45b2)), refs [#2121](https://github.com/namu112358/factory-orchestrator/issues/2121)
* **console:** 分割の案を、管理画面から認める頼みの API を足す ([#2334](https://github.com/namu112358/factory-orchestrator/issues/2334)) ([d3c9818](https://github.com/namu112358/factory-orchestrator/commit/d3c9818b2af44381947cf4c347092dbe187a4414)), refs [#1781](https://github.com/namu112358/factory-orchestrator/issues/1781)
* **console:** 分割の案を、管理画面の「Issue の状況」で読めるようにする ([#2385](https://github.com/namu112358/factory-orchestrator/issues/2385)) ([fc5cd5a](https://github.com/namu112358/factory-orchestrator/commit/fc5cd5acf27367485d6f59f70ca7e11c5ac7b5eb))
* **console:** 分割の案を、管理画面の「この案で分ける」で認める ([#2404](https://github.com/namu112358/factory-orchestrator/issues/2404)) ([45e9cad](https://github.com/namu112358/factory-orchestrator/commit/45e9cad7981557bb110ff11563b284e791c06818))
* **console:** 手元の検査の off・observe を、管理画面から選べるようにする ([#2355](https://github.com/namu112358/factory-orchestrator/issues/2355)) ([5087108](https://github.com/namu112358/factory-orchestrator/commit/5087108a9be0e0c424aee9a43b3447345fff8248))
* **console:** 手元の検査の記録の扱い（off・observe）を、リポジトリごとに選ぶ API を足す ([#2251](https://github.com/namu112358/factory-orchestrator/issues/2251)) ([f1aa945](https://github.com/namu112358/factory-orchestrator/commit/f1aa945864eafbf9c74db93a6cfe47cc0a82e07b)), refs [#1706](https://github.com/namu112358/factory-orchestrator/issues/1706)
* **console:** 目的ごとの進みと、何が何件を待たせているかを /board の API で返す ([#2425](https://github.com/namu112358/factory-orchestrator/issues/2425)) ([a3195b1](https://github.com/namu112358/factory-orchestrator/commit/a3195b12723c427d11869ca3876035454b9d9c5f)), refs [#2125](https://github.com/namu112358/factory-orchestrator/issues/2125)
* **console:** 認めるのを待つ分割の案の一覧の API を足す ([#2345](https://github.com/namu112358/factory-orchestrator/issues/2345)) ([68611ea](https://github.com/namu112358/factory-orchestrator/commit/68611eafd4c89b4f108feee63fc08051553d2d65)), refs [#1781](https://github.com/namu112358/factory-orchestrator/issues/1781)
* **console:** 起動用 API の使い方を、自分の分だけ画面から選べるようにする ([#2245](https://github.com/namu112358/factory-orchestrator/issues/2245)) ([b09f377](https://github.com/namu112358/factory-orchestrator/commit/b09f377ecdf25af1559886073049528245020214)), refs [#1930](https://github.com/namu112358/factory-orchestrator/issues/1930)
* **d1:** D1 の大きさを毎時読み、1 日 1 行残す ([#2434](https://github.com/namu112358/factory-orchestrator/issues/2434)) ([76332c8](https://github.com/namu112358/factory-orchestrator/commit/76332c807c064c02ffa1bd62c28db601519d1260))
* **d1:** マイグレーションの名前を作成時刻の 14 桁にし、並んで進む PR の番号の重なりを無くす ([#2392](https://github.com/namu112358/factory-orchestrator/issues/2392)) ([97fe425](https://github.com/namu112358/factory-orchestrator/commit/97fe4258afcae11fbbe3a92958b2ec1cd22899ed))
* **d1:** 判定の見直しの結果を、リポジトリをまたいで週ごとに集計する SQL を足す ([#2396](https://github.com/namu112358/factory-orchestrator/issues/2396)) ([35ac306](https://github.com/namu112358/factory-orchestrator/commit/35ac3062520e6911eae008e5324439ade301aa04))
* **d1:** 毎時の突き合わせが起動した回と、起動の前の待ちを読む SQL を足す ([#2275](https://github.com/namu112358/factory-orchestrator/issues/2275)) ([f96d5e5](https://github.com/namu112358/factory-orchestrator/commit/f96d5e5d5b6b15728172fc0dd83d17fcb2bb910d))
* **d1:** 自己レビュー 1 回の費用を出し、判定の落ちた組だけを流し直せるようにする ([#2289](https://github.com/namu112358/factory-orchestrator/issues/2289)) ([e416eed](https://github.com/namu112358/factory-orchestrator/commit/e416eed2aa73e6015863022a74560feb5ceb3c46))
* **d1:** 自己レビュー 1 回の費用を出す SQL を足す ([e416eed](https://github.com/namu112358/factory-orchestrator/commit/e416eed2aa73e6015863022a74560feb5ceb3c46)), refs [#2198](https://github.com/namu112358/factory-orchestrator/issues/2198)
* **d1:** 自己レビューとレビュー役の結果を、同じ commit で比べて数える ([#2287](https://github.com/namu112358/factory-orchestrator/issues/2287)) ([9b2a513](https://github.com/namu112358/factory-orchestrator/commit/9b2a5131f760646cb59faad0051e3f864e3468b8)), refs [#2198](https://github.com/namu112358/factory-orchestrator/issues/2198)
* **director:** 「不可逆のみ」の段では、重なる相手が Approve 待ちなら着手を待たせない ([#2225](https://github.com/namu112358/factory-orchestrator/issues/2225)) ([89a2cb4](https://github.com/namu112358/factory-orchestrator/commit/89a2cb444feee6981aa9d1a2838e3c66afed515b))
* **director:** PR の返信の無い指摘を選ぶ判定を足す ([d522338](https://github.com/namu112358/factory-orchestrator/commit/d522338cb2117c2e06d613b185d4319125c92eb7)), refs [#1837](https://github.com/namu112358/factory-orchestrator/issues/1837)
* **director:** ファイルの置き場の表だけの重なりでは、実装の着手を待たせない ([#2303](https://github.com/namu112358/factory-orchestrator/issues/2303)) ([023b9d4](https://github.com/namu112358/factory-orchestrator/commit/023b9d42438a8c0d85c17ac0710469f8c61c01a1))
* **director:** 人ごとの AFK の状態を持ち、終わりの時刻で切れるようにする ([#2394](https://github.com/namu112358/factory-orchestrator/issues/2394)) ([38f164c](https://github.com/namu112358/factory-orchestrator/commit/38f164c02e30065896411ece2945d650525ce303))
* **director:** 仕事 research を足し、リファインメントとして数える ([#2274](https://github.com/namu112358/factory-orchestrator/issues/2274)) ([e6c09cc](https://github.com/namu112358/factory-orchestrator/commit/e6c09ccb002bb80140afbb992202ff2956337e6c))
* **director:** 会話の PR を重なりに数える期限が切れたら、すぐに待ちを見直す ([#2249](https://github.com/namu112358/factory-orchestrator/issues/2249)) ([63f896d](https://github.com/namu112358/factory-orchestrator/commit/63f896de4b851e5cd4232d7268ae9c86b45c52ba))
* **director:** 作り直しの途中の PR の行と、段階を進める口を足す ([#2420](https://github.com/namu112358/factory-orchestrator/issues/2420)) ([4e37682](https://github.com/namu112358/factory-orchestrator/commit/4e376825b4cba7b5b06ae47950e73741c77d62c4))
* **director:** 分けた PR の残りを続けてよいかを決める関数を足す ([#2226](https://github.com/namu112358/factory-orchestrator/issues/2226)) ([eb4391a](https://github.com/namu112358/factory-orchestrator/commit/eb4391a052975675dda271c6871b3a6b70b9ab59))
* **director:** 前提の Issue が閉じたら、毎時の突き合わせを待たずに次を始める ([#2372](https://github.com/namu112358/factory-orchestrator/issues/2372)) ([2dd8873](https://github.com/namu112358/factory-orchestrator/commit/2dd88732dfa283c78a98dca06d6c95a1190daddf))
* **director:** 実装と直しの回から、Issue に残した分を決まった形で受けて持つ ([#2322](https://github.com/namu112358/factory-orchestrator/issues/2322)) ([73ee286](https://github.com/namu112358/factory-orchestrator/commit/73ee2869b84fea422ec3d891cf9539be914277ce))
* **director:** 段階が「広い」なら、risk:severe・effort:high まで人に聞かずに実装へ進める ([#2413](https://github.com/namu112358/factory-orchestrator/issues/2413)) ([2947f66](https://github.com/namu112358/factory-orchestrator/commit/2947f6687a5ace2e7870bd2d84ed73312f63dea2))
* **director:** 段階が「広い」なら合図の無い Issue を拾い、1 日の上限に AUTO_START_PER_DAY を使う ([#2350](https://github.com/namu112358/factory-orchestrator/issues/2350)) ([545c9eb](https://github.com/namu112358/factory-orchestrator/commit/545c9eb9021136a83bf5706319dd0ecfc54f0d43))
* **director:** 置き場の表だけの重なりでは、実装の着手を待たせない ([023b9d4](https://github.com/namu112358/factory-orchestrator/commit/023b9d42438a8c0d85c17ac0710469f8c61c01a1)), refs [#2256](https://github.com/namu112358/factory-orchestrator/issues/2256)
* **dispatch:** 「レビューする対象」が高危険度のみ・不可逆のみなら、分割の承認を待たない ([#2258](https://github.com/namu112358/factory-orchestrator/issues/2258)) ([09c90c3](https://github.com/namu112358/factory-orchestrator/commit/09c90c3b005f1b5fa369b6255dc0f122b6228f6e))
* **dispatch:** 2 体で実装する設定を D1 に置き、/claim の答えとラベルで渡す ([#2416](https://github.com/namu112358/factory-orchestrator/issues/2416)) ([e33fbdc](https://github.com/namu112358/factory-orchestrator/commit/e33fbdc1a04aece409579f234fdc107af4c013c0))
* **dispatch:** POST /pull で積んだ PR を、App が GitHub の Stacked PR につなぐ ([#2343](https://github.com/namu112358/factory-orchestrator/issues/2343)) ([cf05f7c](https://github.com/namu112358/factory-orchestrator/commit/cf05f7cca05fb6d280a565ac48367c96cb5a8190))
* **dispatch:** 管理画面から認めた分割の案を、本体の Worker が受けられるようにする ([#2299](https://github.com/namu112358/factory-orchestrator/issues/2299)) ([b280883](https://github.com/namu112358/factory-orchestrator/commit/b280883492a11627f8df32dd40bdc988ee44000e))
* **dispatch:** 自己レビューをするかを、台帳の設定とたまった回数で答える ([#2331](https://github.com/namu112358/factory-orchestrator/issues/2331)) ([bc944ec](https://github.com/namu112358/factory-orchestrator/commit/bc944ec8a918ba2aeecd91e4213b903944504846))
* **dispatch:** 見直した判定に、理由と後の出来事を見せて、妥当だったかの結論を出す ([#2253](https://github.com/namu112358/factory-orchestrator/issues/2253)) ([3031508](https://github.com/namu112358/factory-orchestrator/commit/30315081830f15e0a617bb5057bcbd4bb549229c))
* **dispatch:** 調査の終わり方 researched を足し、答えがあるときだけ受ける ([#2391](https://github.com/namu112358/factory-orchestrator/issues/2391)) ([8dbf9bb](https://github.com/namu112358/factory-orchestrator/commit/8dbf9bb868a84ae62e766b1c058725b323c94dcf))
* **flow:** 配った後に確かめることを、PR に決まった形の行で書かせる ([#2395](https://github.com/namu112358/factory-orchestrator/issues/2395)) ([340df4b](https://github.com/namu112358/factory-orchestrator/commit/340df4b9d9ff55d416979c756ea97feaa2d31d27))
* **github:** Issue の本文を直したら、毎時の突き合わせを待たずに見直す ([#2230](https://github.com/namu112358/factory-orchestrator/issues/2230)) ([3c5a40d](https://github.com/namu112358/factory-orchestrator/commit/3c5a40d02f714afc16b53344bd5d118f8c85a4a7))
* **github:** PR の返信の無い指摘を選ぶ判定を足す ([#2429](https://github.com/namu112358/factory-orchestrator/issues/2429)) ([d522338](https://github.com/namu112358/factory-orchestrator/commit/d522338cb2117c2e06d613b185d4319125c92eb7))
* **github:** Ready の後に、一覧に無いチェックが落ちた PR も直しに回す ([#2386](https://github.com/namu112358/factory-orchestrator/issues/2386)) ([d5bef23](https://github.com/namu112358/factory-orchestrator/commit/d5bef2364186a1739a0e84520f3b3b165d19c79c))
* **github:** チェックの出来事で、checks-passed を約 1 分で判定し直す ([#2281](https://github.com/namu112358/factory-orchestrator/issues/2281)) ([60be658](https://github.com/namu112358/factory-orchestrator/commit/60be658d8c11a17280c8ca645a7506c175db88f8))
* **github:** 会話で進めた PR に、Ready の後に通っていないチェックが残ったら人に 1 回知らせる ([#2435](https://github.com/namu112358/factory-orchestrator/issues/2435)) ([3b462d9](https://github.com/namu112358/factory-orchestrator/commit/3b462d97db25bc0023cc899c023e956a79d3dec9))
* **github:** 承認以外のチェックが全部通ったことを、App のチェック checks-passed で示す ([#2187](https://github.com/namu112358/factory-orchestrator/issues/2187)) ([fdd45a9](https://github.com/namu112358/factory-orchestrator/commit/fdd45a941f731780b055d7904096e4657d359996))
* **hooks:** bot で PR を作れないときは、人の名義で作らずに止まって知らせる ([#2373](https://github.com/namu112358/factory-orchestrator/issues/2373)) ([567404a](https://github.com/namu112358/factory-orchestrator/commit/567404a9f4530d6e2453e7b9da9ad7d0937a8b50))
* **hooks:** レビュー役を呼ぶ前に、書いた本人が自己レビューをする手順を足す ([#2403](https://github.com/namu112358/factory-orchestrator/issues/2403)) ([58f047f](https://github.com/namu112358/factory-orchestrator/commit/58f047f2b908621bd0db4b907b445786f725a49d))
* **hooks:** 会話で PR の承認を頼むとき、何が変わるか・決めること・おすすめが無ければ断る ([#2320](https://github.com/namu112358/factory-orchestrator/issues/2320)) ([3ac62eb](https://github.com/namu112358/factory-orchestrator/commit/3ac62eb304a35782661d72714f269c409295534b))
* **hooks:** 自己レビューの結果を、レビュー役の合否と分けて記録できるようにする ([#2273](https://github.com/namu112358/factory-orchestrator/issues/2273)) ([1b8ca47](https://github.com/namu112358/factory-orchestrator/commit/1b8ca474a3d0791f3b761df49f08862f413af4d7)), refs [#2196](https://github.com/namu112358/factory-orchestrator/issues/2196)
* **ingest:** よそのアカウントに App が入った出来事で、すぐにインストールを消す ([#2282](https://github.com/namu112358/factory-orchestrator/issues/2282)) ([532c75a](https://github.com/namu112358/factory-orchestrator/commit/532c75a8726fb5ac9a74126fe279bec985b27f35))
* **ingest:** 前提を外したら、毎時の突き合わせを待たずに見直す ([#2280](https://github.com/namu112358/factory-orchestrator/issues/2280)) ([6e0db86](https://github.com/namu112358/factory-orchestrator/commit/6e0db86f9b0b74adf81335761709cf8b8a2913c0))
* **jobs:** PR を作る App の無いリポジトリでは、AI の回が人の名義の PR を作らずに止まる ([#2284](https://github.com/namu112358/factory-orchestrator/issues/2284)) ([0601673](https://github.com/namu112358/factory-orchestrator/commit/0601673dd2aec8e2e48325f42be85dd24a96ca52))
* **jobs:** refine.md を変えた PR で、手順書の新旧を見本で比べ、表をコメントに残す ([#2286](https://github.com/namu112358/factory-orchestrator/issues/2286)) ([5f08e63](https://github.com/namu112358/factory-orchestrator/commit/5f08e6394309b82f6db0c3049b82675597e0492f))
* **jobs:** 待たずに入った PR をそのまま取り消すだけの PR は、Approve を待たせない ([#2252](https://github.com/namu112358/factory-orchestrator/issues/2252)) ([0aa1fc3](https://github.com/namu112358/factory-orchestrator/commit/0aa1fc3112f3a83daef242fa4b28d0457645f4db))
* **jobs:** 集計の定義（ビュー）の作り直しも、本番に当てるときに承認する ([#2224](https://github.com/namu112358/factory-orchestrator/issues/2224)) ([3cb416c](https://github.com/namu112358/factory-orchestrator/commit/3cb416cbb6f267e0d7ec9de9d4a06b658091aa76)), refs [#2024](https://github.com/namu112358/factory-orchestrator/issues/2024)
* **reconcile:** 承認の取り消しと「レビューする対象」の変更で、PR の承認の要否をすぐに判定し直す ([#2231](https://github.com/namu112358/factory-orchestrator/issues/2231)) ([1c7bfaa](https://github.com/namu112358/factory-orchestrator/commit/1c7bfaa6e90002fcb4dac8af035d4b80f3f9b4ba))
* **reconcile:** 承認の期限が切れたら、PR の承認の要否をすぐに判定し直す ([#2374](https://github.com/namu112358/factory-orchestrator/issues/2374)) ([4268b0b](https://github.com/namu112358/factory-orchestrator/commit/4268b0b6793dc94b74df42c0f9db1aff1a3e18bd)), refs [#2220](https://github.com/namu112358/factory-orchestrator/issues/2220)
* **reconcile:** 毎時の突き合わせで、変わっていない Issue を読み飛ばす ([#2401](https://github.com/namu112358/factory-orchestrator/issues/2401)) ([4bdb707](https://github.com/namu112358/factory-orchestrator/commit/4bdb707a1eb37e7ca2636829991963a33683ac38))
* **reconcile:** 親子のつながりと前提の Issue の番号を、毎時の控えに入れる ([#2397](https://github.com/namu112358/factory-orchestrator/issues/2397)) ([cf1c578](https://github.com/namu112358/factory-orchestrator/commit/cf1c578174a1e7f1c028fbb3be4e39e75eba748f))
* **release:** CI の実行機の時間と、PR の CI の待ち時間を週ごとに読む SQL を足す ([#2254](https://github.com/namu112358/factory-orchestrator/issues/2254)) ([37476de](https://github.com/namu112358/factory-orchestrator/commit/37476de49a3ba6900ea5edc4ea21b889fe3239f4))
* **slack:** 判定の見直しの結果を、リポジトリをまたいで集計する問い合わせを足す ([35ac306](https://github.com/namu112358/factory-orchestrator/commit/35ac3062520e6911eae008e5324439ade301aa04)), refs [#1938](https://github.com/namu112358/factory-orchestrator/issues/1938)
* **slack:** 毎時のまとめに、マージに進めない PR を載せる欄を足す ([#2238](https://github.com/namu112358/factory-orchestrator/issues/2238)) ([a13c31e](https://github.com/namu112358/factory-orchestrator/commit/a13c31e034f02d95ac50b1b7f6d7530069c014c3))
* **slack:** 閉じた判定の見直しの結果を、週に 1 通 Slack で知らせる ([#2349](https://github.com/namu112358/factory-orchestrator/issues/2349)) ([0e79a46](https://github.com/namu112358/factory-orchestrator/commit/0e79a46d9efba4cbbaec59aef6c4eec5952ceea3))


### 直したこと

* **console:** 毎時の読み取りが一覧を読み切れなかったことを、ホームと「Issue の状況」に出す ([#2436](https://github.com/namu112358/factory-orchestrator/issues/2436)) ([c60edc6](https://github.com/namu112358/factory-orchestrator/commit/c60edc64808ae139e9c35250adc9268f2961fd6e))
* **d1:** 書き込みの上限の既定を、有料プランの込みの枠に合わせる ([#2390](https://github.com/namu112358/factory-orchestrator/issues/2390)) ([f3241e0](https://github.com/namu112358/factory-orchestrator/commit/f3241e03acc3e963ae0a54f78f2b134c9f35a267)), refs [#2338](https://github.com/namu112358/factory-orchestrator/issues/2338)
* **director:** 出来事の順番を変えて流し、黙って止まる場面を見つけて直す ([#2321](https://github.com/namu112358/factory-orchestrator/issues/2321)) ([7021eac](https://github.com/namu112358/factory-orchestrator/commit/7021eacef4723017ffe3fe15b9b96b21a12015b3))
* **dispatch:** 同じ形の別の場所へ移した変更でも、Approve を外す ([#2279](https://github.com/namu112358/factory-orchestrator/issues/2279)) ([101016a](https://github.com/namu112358/factory-orchestrator/commit/101016aac9f7e22cfd5392d68adb6dc735a7d5ed))
* **dispatch:** 閉じた判定の結論を、判定から 7 日たってから出す ([#2332](https://github.com/namu112358/factory-orchestrator/issues/2332)) ([cabd2ec](https://github.com/namu112358/factory-orchestrator/commit/cabd2ec16cde355c12abd48bc39354db5efb5192))
* **github:** checks-passed の頼みをキューに積めなかったとき、次の出来事を待たずに積み直す ([#2399](https://github.com/namu112358/factory-orchestrator/issues/2399)) ([7f7946d](https://github.com/namu112358/factory-orchestrator/commit/7f7946d1743f1aba1cb37ee4f878ff58bcfc3e6a))
* **jobs:** 手順書の比べの費用を表と上限で一致させ、流すコマンドを PR を作ったときに知らせる ([#2400](https://github.com/namu112358/factory-orchestrator/issues/2400)) ([6b28a0d](https://github.com/namu112358/factory-orchestrator/commit/6b28a0d990546ea50e7a34dcce6d6004901599a8))
* **reconcile:** 毎時の突き合わせが、開いている Issue と PR を最後まで読む ([#2393](https://github.com/namu112358/factory-orchestrator/issues/2393)) ([5f7e27c](https://github.com/namu112358/factory-orchestrator/commit/5f7e27cb5add49deda28c4aca7976a0cb92500f8))
* **release:** 版の PR をマージしても、仕事の残っている Issue を閉じないようにする ([#2272](https://github.com/namu112358/factory-orchestrator/issues/2272)) ([0769960](https://github.com/namu112358/factory-orchestrator/commit/076996075934e24207b3e4608be2cec641a046d0))

## [0.30.0](https://github.com/namu112358/factory-orchestrator/compare/v0.29.0...v0.30.0) (2026-12-31)


### 足したこと

* **ci:** 変えた判定のコードをわざと壊し、テストの見逃しを Fallow で探せるようにする ([404f55d](https://github.com/namu112358/factory-orchestrator/commit/404f55d1cbf39663eace6246136b224120241809)), closes [#2086](https://github.com/namu112358/factory-orchestrator/issues/2086)
* **console:** Merge Mode を、「レビューする対象」の 4 つから選ぶ形に替える ([#2175](https://github.com/namu112358/factory-orchestrator/issues/2175)) ([f66847b](https://github.com/namu112358/factory-orchestrator/commit/f66847b199761c51eba4a2853a420601af2da7f6))
* **console:** カンバンの今の列とカードを返す API を足す ([#2158](https://github.com/namu112358/factory-orchestrator/issues/2158)) ([2aca7a0](https://github.com/namu112358/factory-orchestrator/commit/2aca7a0db778071a2e933988820e8b88e256f1cb))
* **console:** 承認した方針を一覧に出し、取り消しとコメントの書き直しをできるようにする ([#2137](https://github.com/namu112358/factory-orchestrator/issues/2137)) ([69dd1d7](https://github.com/namu112358/factory-orchestrator/commit/69dd1d7b2be499bcb988778560cbc68199125da9))
* **console:** 起動用 API の使い方を、自分の分だけ選ぶ API を足す ([#2186](https://github.com/namu112358/factory-orchestrator/issues/2186)) ([770ef53](https://github.com/namu112358/factory-orchestrator/commit/770ef53826b805d9f4a3923df2f9c0b2db2ed2b7)), closes [#1930](https://github.com/namu112358/factory-orchestrator/issues/1930)
* **console:** 起動用 API の使い方を選ぶ欄を足し、「使う順」の表示を合わせる ([#2146](https://github.com/namu112358/factory-orchestrator/issues/2146)) ([06bf0b1](https://github.com/namu112358/factory-orchestrator/commit/06bf0b19ae0dc48d6d50327072a107db7315287d))
* **dispatch:** Approve の後に中身が変わった PR は、承認を外して頼み直す ([#2173](https://github.com/namu112358/factory-orchestrator/issues/2173)) ([0bfb52f](https://github.com/namu112358/factory-orchestrator/commit/0bfb52fee97f0a16b0550263fd244f5f014b15f5))
* **dispatch:** 管理画面から認めた分割は、作り始める前に認めた記録を Issue に残す ([#2178](https://github.com/namu112358/factory-orchestrator/issues/2178)) ([caa5a61](https://github.com/namu112358/factory-orchestrator/commit/caa5a6132e9f011e66876b44ddddc06b4ca69767))
* **dispatch:** 起動用 API の使い方を、人が選んだ分だけ既定より優先する ([#2157](https://github.com/namu112358/factory-orchestrator/issues/2157)) ([835d3e5](https://github.com/namu112358/factory-orchestrator/commit/835d3e52525c24fd82cbe66a4810269826bea516))
* **dispatch:** 選んだ判定を、理由を見せずに別の AI に見直させる ([#2104](https://github.com/namu112358/factory-orchestrator/issues/2104)) ([6119851](https://github.com/namu112358/factory-orchestrator/commit/611985184d418fa962f8915985fe134f5399e7b0))
* **github:** 配った後の見張りの Issue を作る頼みを、写しの受け手で受ける ([#2151](https://github.com/namu112358/factory-orchestrator/issues/2151)) ([be680cd](https://github.com/namu112358/factory-orchestrator/commit/be680cd2862b567ba183ee4af82fecd7d60885a6))
* **ingest:** よそのアカウントに入った App のインストールを、毎時の仕事で消す ([#2077](https://github.com/namu112358/factory-orchestrator/issues/2077)) ([d741522](https://github.com/namu112358/factory-orchestrator/commit/d741522d3342e7046f318b8881c322f51f0e0a62))
* **jobs:** 不具合を直すとき、同じ形の誤りをほかの場所でも探し、機械で防ぐ ([#2116](https://github.com/namu112358/factory-orchestrator/issues/2116)) ([4459e42](https://github.com/namu112358/factory-orchestrator/commit/4459e42b5bdf0b1e72615d037e596f258781377e))
* **jobs:** 分割の承認を AI が代わりに書かず、貼る 1 行を人に渡す ([115175d](https://github.com/namu112358/factory-orchestrator/commit/115175d87532579003930ada4d91b0396bd88d59)), closes [#2120](https://github.com/namu112358/factory-orchestrator/issues/2120)
* **jobs:** 分割の承認を会話の AI が代わりに書かず、貼る 1 行を最初から人に渡す ([#2133](https://github.com/namu112358/factory-orchestrator/issues/2133)) ([115175d](https://github.com/namu112358/factory-orchestrator/commit/115175d87532579003930ada4d91b0396bd88d59))
* **jobs:** 手順書の比べで、シェルに認証を見せず、合計の額に上限を付ける ([#2136](https://github.com/namu112358/factory-orchestrator/issues/2136)) ([d47a436](https://github.com/namu112358/factory-orchestrator/commit/d47a436928c7769fa443f5a95b06e2da976ae74d))
* **jobs:** 承認を待たせる判定を、「レビューする対象」の 4 つの値で決める ([#2177](https://github.com/namu112358/factory-orchestrator/issues/2177)) ([57e583e](https://github.com/namu112358/factory-orchestrator/commit/57e583e38411dda54ff9e375c7ed070cb14378f2))
* **jobs:** 整える回が方針の案を書き、区分を決める役が範囲に収まるかを判定する ([#2140](https://github.com/namu112358/factory-orchestrator/issues/2140)) ([62e53dd](https://github.com/namu112358/factory-orchestrator/commit/62e53dd7febb9ae70500b7125469793fa83d5a66))
* **reconcile:** 配った後に失敗が増えたら、Slack が使えなくても Issue で知らせる ([#2166](https://github.com/namu112358/factory-orchestrator/issues/2166)) ([6cad152](https://github.com/namu112358/factory-orchestrator/commit/6cad1525f97a19e9de5bb0a7a061d01331fa1935))
* **release:** 境目より後の、根拠の無い 400 行超の PR を pr-size で失敗させる ([a8dcf2c](https://github.com/namu112358/factory-orchestrator/commit/a8dcf2c0ea90e90efbe47889a59f15a977f58b88))
* **release:** 変えた判定のコードをわざと壊し、テストの見逃しを Fallow で探せるようにする ([#2103](https://github.com/namu112358/factory-orchestrator/issues/2103)) ([404f55d](https://github.com/namu112358/factory-orchestrator/commit/404f55d1cbf39663eace6246136b224120241809))
* **release:** 根拠の無い 400 行超の PR を、pr-size で失敗させる ([#2153](https://github.com/namu112358/factory-orchestrator/issues/2153)) ([a8dcf2c](https://github.com/namu112358/factory-orchestrator/commit/a8dcf2c0ea90e90efbe47889a59f15a977f58b88))
* **release:** 版を配る前の一覧に、今も取り消しだけで戻せるかを出す ([#2108](https://github.com/namu112358/factory-orchestrator/issues/2108)) ([54e4f6d](https://github.com/namu112358/factory-orchestrator/commit/54e4f6d6f5f47fec29eb155fb316980df7a73cfc))
* **release:** 版を配る前の一覧に、方針で Approve を待たなかった PR の印を出す ([#2156](https://github.com/namu112358/factory-orchestrator/issues/2156)) ([8ee0cbd](https://github.com/namu112358/factory-orchestrator/commit/8ee0cbd9384fdfe3640f0c31416590c5baef82ad)), closes [#2130](https://github.com/namu112358/factory-orchestrator/issues/2130)


### 直したこと

* **flow:** 方針の承認を書くコードを、番人のパスに足す ([#2131](https://github.com/namu112358/factory-orchestrator/issues/2131)) ([cbbd5d7](https://github.com/namu112358/factory-orchestrator/commit/cbbd5d73dbc4f07c332dd0ea0993a96a519f82ca)), closes [#2129](https://github.com/namu112358/factory-orchestrator/issues/2129)
* **hooks:** bash -lc の中の git push も、push の前のフックで見分ける ([#2118](https://github.com/namu112358/factory-orchestrator/issues/2118)) ([3c8ec1c](https://github.com/namu112358/factory-orchestrator/commit/3c8ec1cc345544e7dd7d14f22c74ddfc1de8d686))
* **jobs:** 触るファイルの見積もりを、1 行に 1 ファイルで書く決まりにする ([#2172](https://github.com/namu112358/factory-orchestrator/issues/2172)) ([c7129c2](https://github.com/namu112358/factory-orchestrator/commit/c7129c28385845567c23c2e2c300b03ec1e3aec2)), closes [#2128](https://github.com/namu112358/factory-orchestrator/issues/2128)

## [0.29.0](https://github.com/namu112358/factory-orchestrator/compare/v0.28.0...v0.29.0) (2026-12-31)


### 足したこと

* **ci:** 手元の検査と CI の答えの食い違いを、検査ごとに数える SQL を足す ([00f364d](https://github.com/namu112358/factory-orchestrator/commit/00f364de5e6ebcc55c5b6bb9f81d6d200d149f4d)), closes [#1705](https://github.com/namu112358/factory-orchestrator/issues/1705)
* **console:** Merge Mode を 3 つにし、費用が増える PR を待たせない型を選べるようにする ([#2041](https://github.com/namu112358/factory-orchestrator/issues/2041)) ([3ce84fe](https://github.com/namu112358/factory-orchestrator/commit/3ce84fea4901c0888c59e67a8b336c76758477eb))
* **console:** PR 1 つの時間・失敗・費用を、Issue の状況から開けるようにする ([#1897](https://github.com/namu112358/factory-orchestrator/issues/1897)) ([3765deb](https://github.com/namu112358/factory-orchestrator/commit/3765debbb715e604d8b44ca9aa3757cd74b92518))
* **console:** PR のトレースに、PR の題と、読み直しの失敗を出す ([#1980](https://github.com/namu112358/factory-orchestrator/issues/1980)) ([0a0372b](https://github.com/namu112358/factory-orchestrator/commit/0a0372b234027b33d66e3f11565de8b2f990f49d)), closes [#1902](https://github.com/namu112358/factory-orchestrator/issues/1902)
* **console:** PR のトレースに、スパンの木を出す ([#1907](https://github.com/namu112358/factory-orchestrator/issues/1907)) ([a319644](https://github.com/namu112358/factory-orchestrator/commit/a319644fcf73be802e3cbff3e5fccdf39797b230))
* **console:** PR のトレースに、人と進めた PR の費用の根拠を付ける ([#1891](https://github.com/namu112358/factory-orchestrator/issues/1891)) ([e127ef2](https://github.com/namu112358/factory-orchestrator/commit/e127ef22990be74c1537c71866d74dc7fc710a10)), closes [#1768](https://github.com/namu112358/factory-orchestrator/issues/1768)
* **console:** PR のトレースに、全体図と区間の拡大を足す ([#1982](https://github.com/namu112358/factory-orchestrator/issues/1982)) ([82a8667](https://github.com/namu112358/factory-orchestrator/commit/82a8667c9c13b0971389b48223672a35d16d6f6e))
* **console:** PR のトレースに、名前の検索と、失敗だけの表示を足す ([#2076](https://github.com/namu112358/factory-orchestrator/issues/2076)) ([f7d708e](https://github.com/namu112358/factory-orchestrator/commit/f7d708e80cacc2cafedfcceccfaa594b54bf172b)), closes [#1995](https://github.com/namu112358/factory-orchestrator/issues/1995)
* **console:** PR のトレースに、行の詳細を足す ([#2012](https://github.com/namu112358/factory-orchestrator/issues/2012)) ([503d59e](https://github.com/namu112358/factory-orchestrator/commit/503d59e10e225c370e45c129581130e239ae3b14))
* **console:** PR のトレースの木に、時刻の軸に合わせた棒を出す ([#1963](https://github.com/namu112358/factory-orchestrator/issues/1963)) ([18e95fd](https://github.com/namu112358/factory-orchestrator/commit/18e95fd65455b532d6c42af02cc6a40de024260a))
* **console:** 承認した方針を、管理画面の API で取り消せるようにする ([#1979](https://github.com/namu112358/factory-orchestrator/issues/1979)) ([e547b0a](https://github.com/namu112358/factory-orchestrator/commit/e547b0a1a6e9a8463c3f5a780970d996a11bd082)), closes [#1915](https://github.com/namu112358/factory-orchestrator/issues/1915)
* **console:** 支払い先の上限の印を入・切する API と、変えた記録を足す ([#1969](https://github.com/namu112358/factory-orchestrator/issues/1969)) ([10d4a49](https://github.com/namu112358/factory-orchestrator/commit/10d4a4900a20045329ccca8ab287c927dc9d1e97))
* **console:** 方針の案を、管理画面で読んで承認できるようにする ([#2014](https://github.com/namu112358/factory-orchestrator/issues/2014)) ([09f71f5](https://github.com/namu112358/factory-orchestrator/commit/09f71f5dcecc6ac1451295c0fb55078b979a3631))
* **console:** 方針の案を管理画面の API で承認し、D1 に残す ([#1889](https://github.com/namu112358/factory-orchestrator/issues/1889)) ([c4de8f8](https://github.com/namu112358/factory-orchestrator/commit/c4de8f87d273d08ebf6772a3fd7bc194f57322a1)), closes [#1839](https://github.com/namu112358/factory-orchestrator/issues/1839)
* **console:** 起動用 API の使い方を、リポジトリごとに変える API を足す ([#2015](https://github.com/namu112358/factory-orchestrator/issues/2015)) ([e7ebc0d](https://github.com/namu112358/factory-orchestrator/commit/e7ebc0d39888fae7f47b543199b5534e8e40c256))
* **d1:** /done の記録で、調査の終わり方 researched を受けられるようにする ([#2071](https://github.com/namu112358/factory-orchestrator/issues/2071)) ([7e799aa](https://github.com/namu112358/factory-orchestrator/commit/7e799aaaa7c95fe7c9f019f0a8d4a96a46bd7b47)), closes [#2044](https://github.com/namu112358/factory-orchestrator/issues/2044)
* **director:** GitHub の担当者が入ってから、AI の回を起動する ([#1895](https://github.com/namu112358/factory-orchestrator/issues/1895)) ([d9098d7](https://github.com/namu112358/factory-orchestrator/commit/d9098d761d99e2d70363b7f3ccf38365dd2e32ad))
* **director:** 会話で進めた draft の PR が、チェックを待ったまま 4 時間動かなければ人に知らせる ([#1883](https://github.com/namu112358/factory-orchestrator/issues/1883)) ([a5d1875](https://github.com/namu112358/factory-orchestrator/commit/a5d187575e4dbf5666e7d511d8e244a43fbf7ad1))
* **director:** 会話で進めた draft の PR で、チェックが付かない・終わらないまま 4 時間過ぎたら人に知らせる ([a5d1875](https://github.com/namu112358/factory-orchestrator/commit/a5d187575e4dbf5666e7d511d8e244a43fbf7ad1))
* **director:** 会話で進めた PR が触るファイルも、実装の重なりに数える ([#1922](https://github.com/namu112358/factory-orchestrator/issues/1922)) ([cc52edd](https://github.com/namu112358/factory-orchestrator/commit/cc52eddab7761da4cf6619b7edd0f8a7247ec84d))
* **director:** 担当者が空なら、出し直しとレビューの起こし直しも起動しない ([#1925](https://github.com/namu112358/factory-orchestrator/issues/1925)) ([d0587da](https://github.com/namu112358/factory-orchestrator/commit/d0587da6a75c1a05af0215477d1ede85e5ca1402))
* **director:** 重なりが設計の文書だけなら、実装の着手を待たせない ([#2074](https://github.com/namu112358/factory-orchestrator/issues/2074)) ([6770c11](https://github.com/namu112358/factory-orchestrator/commit/6770c11555dc37d179418d65d35bee9faa1651ed))
* **dispatch:** /done で図解の解説を受け、PR の Artifacts に置く ([#1951](https://github.com/namu112358/factory-orchestrator/issues/1951)) ([21244fd](https://github.com/namu112358/factory-orchestrator/commit/21244fd6fded7f91e1813443c08a43835182bc83))
* **dispatch:** 手元の検査の記録の扱い（LOCAL_CI_MODE）を答える口を足す ([#1904](https://github.com/namu112358/factory-orchestrator/issues/1904)) ([c19dab7](https://github.com/namu112358/factory-orchestrator/commit/c19dab7018e02ad1159bf3f160d1c4f3e3ed67c5))
* **dispatch:** 承認した方針を bot が Issue にコメントする ([#1987](https://github.com/namu112358/factory-orchestrator/issues/1987)) ([2cc69b0](https://github.com/namu112358/factory-orchestrator/commit/2cc69b0193a531a1dd18d9e2b950d31869742000))
* **dispatch:** 承認済みの方針に収まる PR を、Approve で待たせない ([#2013](https://github.com/namu112358/factory-orchestrator/issues/2013)) ([79cf797](https://github.com/namu112358/factory-orchestrator/commit/79cf7978b26269f7c0f5c05514f81185e41f9279))
* **dispatch:** 見直す判定を、前の週の分から毎週選んで残す ([#1968](https://github.com/namu112358/factory-orchestrator/issues/1968)) ([5324cd0](https://github.com/namu112358/factory-orchestrator/commit/5324cd0e4831fed5037faa6b8cd44f08dbca44aa))
* **dispatch:** 起動用 API を、アカウントごとに交互に使う選び方を足す ([#1988](https://github.com/namu112358/factory-orchestrator/issues/1988)) ([867062b](https://github.com/namu112358/factory-orchestrator/commit/867062b42e77f729339b4de189d71a3957070cec))
* **flow:** 支払い先に上限を付けた自律型では、「費用が増える」PR を待たせない ([d7a88a8](https://github.com/namu112358/factory-orchestrator/commit/d7a88a8285644ce029a61606262856eb18ab1288)), closes [#1819](https://github.com/namu112358/factory-orchestrator/issues/1819)
* **flow:** 支払い先に上限を付けた自律型では、「費用が増える」PR を待たせない設定を足す ([#1921](https://github.com/namu112358/factory-orchestrator/issues/1921)) ([d7a88a8](https://github.com/namu112358/factory-orchestrator/commit/d7a88a8285644ce029a61606262856eb18ab1288))
* **flow:** 調査の仕事の手順書 research.md を足す ([#2072](https://github.com/namu112358/factory-orchestrator/issues/2072)) ([8a6b374](https://github.com/namu112358/factory-orchestrator/commit/8a6b374f34415b98b1de8cfd276501e800b13fca))
* **flow:** 費用だけが増える変更を、「守りを弱める」と別の区分にする ([#1885](https://github.com/namu112358/factory-orchestrator/issues/1885)) ([f7fa932](https://github.com/namu112358/factory-orchestrator/commit/f7fa932eda346ccab8f7e8d3dffa5e60474aea94))
* **github:** draft の PR に付いた commit status も、Ready の条件に入れる ([#1986](https://github.com/namu112358/factory-orchestrator/issues/1986)) ([c4d72a2](https://github.com/namu112358/factory-orchestrator/commit/c4d72a20b49a1018b496edbd9d3dd43f5dd12fb0))
* **github:** PR に付いたチェックが全部通ったら Ready にし、draft で落ちたら直す ([#1811](https://github.com/namu112358/factory-orchestrator/issues/1811)) ([b33f166](https://github.com/namu112358/factory-orchestrator/commit/b33f166941fa7fbb070aabc6c555b12147d8e5d4))
* **github:** 人の名義でマージに進めない PR を見分ける判定を足す ([#2009](https://github.com/namu112358/factory-orchestrator/issues/2009)) ([240ab03](https://github.com/namu112358/factory-orchestrator/commit/240ab03e2c87b0b060bf0a735304ef0f6e39a498))
* **hooks:** 手元の CI の記録を、プラグインが PR のコメントに書く ([#1962](https://github.com/namu112358/factory-orchestrator/issues/1962)) ([e403d2d](https://github.com/namu112358/factory-orchestrator/commit/e403d2dfb09553382bc925a8f564bd184ae1737f))
* **hooks:** 手元の検査で、変更に関わるテストだけを流す ([#2056](https://github.com/namu112358/factory-orchestrator/issues/2056)) ([a94dcc8](https://github.com/namu112358/factory-orchestrator/commit/a94dcc81b0d6b26e2b85279f6f2527d5ed05edcc))
* **hooks:** 手元の検査の記録が無い push を断るプラグイン local-ci を足す ([#1906](https://github.com/namu112358/factory-orchestrator/issues/1906)) ([312beae](https://github.com/namu112358/factory-orchestrator/commit/312beae7aa2a2764d8fd768f0cdb21f986fb1922))
* **hooks:** 手元の検査の記録に、流したテストの範囲と件数を残す ([#2055](https://github.com/namu112358/factory-orchestrator/issues/2055)) ([0b6ceb3](https://github.com/namu112358/factory-orchestrator/commit/0b6ceb3f6bfb469d99ac0a0926956e773cb7bbd8)), closes [#2010](https://github.com/namu112358/factory-orchestrator/issues/2010)
* **ingest:** 手元の CI の記録を、PR のコメントから D1 に写す ([#1957](https://github.com/namu112358/factory-orchestrator/issues/1957)) ([5f45356](https://github.com/namu112358/factory-orchestrator/commit/5f4535627f6875ac055c02bcb24e7aaba75c4e02))
* **ingest:** 方針の案を D1 に写し、管理画面の API で待っている案を読めるようにする ([#1853](https://github.com/namu112358/factory-orchestrator/issues/1853)) ([e4882e9](https://github.com/namu112358/factory-orchestrator/commit/e4882e9aef05bd269afa137359050773a2aa0967))
* **jobs:** モデルの比べに、レビュー役の合否を足す ([#1890](https://github.com/namu112358/factory-orchestrator/issues/1890)) ([257ad57](https://github.com/namu112358/factory-orchestrator/commit/257ad57ea9f623654ee14674d27d54c5eb03b4c5))
* **jobs:** 同じ Issue を、モデルを替えて実装させて比べる ([#1865](https://github.com/namu112358/factory-orchestrator/issues/1865)) ([ed22f96](https://github.com/namu112358/factory-orchestrator/commit/ed22f966fe00a527cfbd27b2b9c73bb63a497763))
* **jobs:** 実装の比べの見本を 7 件にそろえ、流し方と読み方を書く ([#1923](https://github.com/namu112358/factory-orchestrator/issues/1923)) ([1438418](https://github.com/namu112358/factory-orchestrator/commit/143841838252a9cc50da3e8d99567bec9ddbc5aa)), closes [#1780](https://github.com/namu112358/factory-orchestrator/issues/1780)
* **jobs:** 承認を待つ PR に、絵と動かせる例で見せる解説を付ける ([#1985](https://github.com/namu112358/factory-orchestrator/issues/1985)) ([553e559](https://github.com/namu112358/factory-orchestrator/commit/553e5590a727c85e31ffa47d366ce7b4d16b6496))
* **jobs:** 既定が「切」の機能は、マージの前でなく、管理画面で入れるときに承認する ([#1919](https://github.com/namu112358/factory-orchestrator/issues/1919)) ([fc81254](https://github.com/namu112358/factory-orchestrator/commit/fc81254a6ad34e0106a8b3134575f8e865c7fd9e)), closes [#1831](https://github.com/namu112358/factory-orchestrator/issues/1831)
* **jobs:** 表や列を足すだけのデータベースの変更は、マージの前でなく、本番に当てるときに承認する ([#2027](https://github.com/namu112358/factory-orchestrator/issues/2027)) ([74bd15d](https://github.com/namu112358/factory-orchestrator/commit/74bd15d766448345bea277a019cbbafaa54d2ffc))
* **reconcile:** AI の回でリポジトリのフックが動いていなければ Slack に知らせる ([#1989](https://github.com/namu112358/factory-orchestrator/issues/1989)) ([2085315](https://github.com/namu112358/factory-orchestrator/commit/20853151288992e76eca362d64bcf2307c3c9ffb))
* **release:** 400 行を超えた PR に、分けられない根拠があるかを知らせるチェック pr-size を足す ([#1892](https://github.com/namu112358/factory-orchestrator/issues/1892)) ([99c43b6](https://github.com/namu112358/factory-orchestrator/commit/99c43b6fe7b252c619cc483ed9161dd76b37919a))
* **release:** PR が結ぶ Issue を、Epic でない 1 つだけにする ([#1848](https://github.com/namu112358/factory-orchestrator/issues/1848)) ([03f24e2](https://github.com/namu112358/factory-orchestrator/commit/03f24e2fe14eb4142f4b958848d0a33d8593030f))
* **release:** チェック pr-size を必須にする（根拠が無くても、まだ落とさない） ([#1920](https://github.com/namu112358/factory-orchestrator/issues/1920)) ([b72eafb](https://github.com/namu112358/factory-orchestrator/commit/b72eafb44e81cad383300937596fabb9d3e6b6cb)), closes [#1829](https://github.com/namu112358/factory-orchestrator/issues/1829)
* **release:** 手元の検査と CI の答えの食い違いを、検査ごとに数える SQL を足す ([#2092](https://github.com/namu112358/factory-orchestrator/issues/2092)) ([00f364d](https://github.com/namu112358/factory-orchestrator/commit/00f364de5e6ebcc55c5b6bb9f81d6d200d149f4d))
* **slack:** 実装の済んだ「作業中」の Issue を人の番にしたら、担当者に知らせる ([#2005](https://github.com/namu112358/factory-orchestrator/issues/2005)) ([c05e5ea](https://github.com/namu112358/factory-orchestrator/commit/c05e5ea2e08a29b944a42cad9d7538ae407e3ba5))
* **telemetry:** 登録されたフックの出来事と出所を D1 に残す ([#1977](https://github.com/namu112358/factory-orchestrator/issues/1977)) ([b7830e6](https://github.com/namu112358/factory-orchestrator/commit/b7830e686dfcf241df548b9776342db814e7ccc0)), closes [#1970](https://github.com/namu112358/factory-orchestrator/issues/1970)


### 直したこと

* **director:** 直しの回の問いに人が答えたら、同じ commit でも直しを続ける ([#1960](https://github.com/namu112358/factory-orchestrator/issues/1960)) ([25e08e2](https://github.com/namu112358/factory-orchestrator/commit/25e08e269d41097794b99193ecd4a91e5c5ac06b))
* **dispatch:** 分割でできた子に、着手の合図と担当者を付けてから始める ([#1990](https://github.com/namu112358/factory-orchestrator/issues/1990)) ([7374a27](https://github.com/namu112358/factory-orchestrator/commit/7374a27cebd5eb4ccc0de273d933156bdc041fbb))
* **dispatch:** 絵文字や全角の字のある文で、ふつうの語を途中から伏せない ([#1894](https://github.com/namu112358/factory-orchestrator/issues/1894)) ([8a48b38](https://github.com/namu112358/factory-orchestrator/commit/8a48b38c6984fb476697fa942c05e6ed1e6283ce))
* **github:** App のインストールが 100 件を越えても、次のページまで読む ([#1917](https://github.com/namu112358/factory-orchestrator/issues/1917)) ([94b891d](https://github.com/namu112358/factory-orchestrator/commit/94b891d81ba540a34b6db11e3a6d08476b571fbe))
* **github:** Socket の検査が neutral でも、土台との衝突を読んで直しの回に回す ([#2004](https://github.com/namu112358/factory-orchestrator/issues/2004)) ([615f1ff](https://github.com/namu112358/factory-orchestrator/commit/615f1ffd08a7419b95956ae11809cfcaf9bb7fc2))
* **github:** 実装の済んだ Issue に残った「作業中」を、AI に渡さず人の番にする ([#1973](https://github.com/namu112358/factory-orchestrator/issues/1973)) ([8c8e7a9](https://github.com/namu112358/factory-orchestrator/commit/8c8e7a926b3c686aaa990bd419ffe07acf47528c))
* **hooks:** push の前の検査が終わらなかったとき、通さずに断る ([#2039](https://github.com/namu112358/factory-orchestrator/issues/2039)) ([7c90e1e](https://github.com/namu112358/factory-orchestrator/commit/7c90e1ec20b6ad5182302cd14c57a5766984b7e0))
* **hooks:** レビュー役の名前を factory-prereview に変え、ほかのリポジトリの役と分ける ([#1996](https://github.com/namu112358/factory-orchestrator/issues/1996)) ([ec8c290](https://github.com/namu112358/factory-orchestrator/commit/ec8c2906505f606306d29446a6612d3f7252f920))
* **hooks:** 時間切れの push を断る理由に、検査ごとの秒数を出す ([#2058](https://github.com/namu112358/factory-orchestrator/issues/2058)) ([bb4286e](https://github.com/namu112358/factory-orchestrator/commit/bb4286e3f62a834670e5b02df1f5a8ccc1f2b929))
* **hooks:** 長くて省いた検査の記録を、書いたことにせず次に書く ([#2068](https://github.com/namu112358/factory-orchestrator/issues/2068)) ([576fd8c](https://github.com/namu112358/factory-orchestrator/commit/576fd8c1acd4a8d639ab63d09cde35e49a2ce49a))
* **ingest:** よそのアカウントに入った App の出来事を受けない ([#1887](https://github.com/namu112358/factory-orchestrator/issues/1887)) ([29f31df](https://github.com/namu112358/factory-orchestrator/commit/29f31df425e47077c1a81f0fb9662e753c56f66f))
* **ingest:** 写せなかった方針の案と、順が入れ替わった編集を、GitHub を読み直して直す ([#1884](https://github.com/namu112358/factory-orchestrator/issues/1884)) ([791003d](https://github.com/namu112358/factory-orchestrator/commit/791003d9adedd0c5610a164c14c2137442b5726b))

## [0.28.0](https://github.com/namu112358/factory-orchestrator/compare/v0.27.0...v0.28.0) (2026-12-30)


### 足したこと

* **console:** PR のトレースで、レビューの役目と、時刻で結んだ古い記録を見分ける ([#1871](https://github.com/namu112358/factory-orchestrator/issues/1871)) ([673dd26](https://github.com/namu112358/factory-orchestrator/commit/673dd26ec270adaed07b46434805ce764e4aeb45)), closes [#1767](https://github.com/namu112358/factory-orchestrator/issues/1767)
* **console:** PR のトレースに、回・エージェント・AI の呼び出しと費用を入れる ([#1806](https://github.com/namu112358/factory-orchestrator/issues/1806)) ([b70f4ac](https://github.com/namu112358/factory-orchestrator/commit/b70f4ac0b426ad7f1e1b73624e7b5ae4a1b9f36d))
* **console:** トレースのエージェントと費用の計算を、API につなぐ前に先に入れる ([#1846](https://github.com/namu112358/factory-orchestrator/issues/1846)) ([9fc1639](https://github.com/namu112358/factory-orchestrator/commit/9fc1639c1e7583bb93991b43966b53d5f4ca6f6c)), closes [#1841](https://github.com/namu112358/factory-orchestrator/issues/1841)
* **console:** ホームに、今の枠・自動化の成績・始まらない理由を出す ([#1849](https://github.com/namu112358/factory-orchestrator/issues/1849)) ([26ae7ca](https://github.com/namu112358/factory-orchestrator/commit/26ae7ca25bea12e848456797fc6d32381bbac063))
* **console:** 設定を「このリポジトリ」と「アカウント全体」に分ける ([#1812](https://github.com/namu112358/factory-orchestrator/issues/1812)) ([597cdc6](https://github.com/namu112358/factory-orchestrator/commit/597cdc6a937e322484f05888134ec767b03fd086))
* **console:** 起動・マージ・切り替えを時刻の順に見る「動きの記録」を作る ([#1862](https://github.com/namu112358/factory-orchestrator/issues/1862)) ([fe60936](https://github.com/namu112358/factory-orchestrator/commit/fe6093612c560b0389444ba939d51bc70121106d))
* **d1:** 人と進めた PR の費用に、どう結び付けたか（根拠）を付ける ([#1858](https://github.com/namu112358/factory-orchestrator/issues/1858)) ([73c9ef4](https://github.com/namu112358/factory-orchestrator/commit/73c9ef4f31f17cbf713f9784700a8092b45563c7))
* **director:** 土台との衝突の直しを 3 回の上限に数えず、1 時間に 1 回までにする ([#1851](https://github.com/namu112358/factory-orchestrator/issues/1851)) ([7d7d226](https://github.com/namu112358/factory-orchestrator/commit/7d7d226644cb7efbd802d7cb587746cc1bafa4a0))
* **dispatch:** 人が明示的に入れた担当者を優先し、回の持ち主を担当者に合わせる ([#1810](https://github.com/namu112358/factory-orchestrator/issues/1810)) ([eb394f8](https://github.com/namu112358/factory-orchestrator/commit/eb394f8eca61a2308d6de9ba99647b414b50336d))
* **dispatch:** 第三者役の判定をスレッドに返信し、片付いていれば閉じる ([#1855](https://github.com/namu112358/factory-orchestrator/issues/1855)) ([9420bf6](https://github.com/namu112358/factory-orchestrator/commit/9420bf64d531f01364667a29611073a4fc9577f2))
* **dispatch:** 開いている Issue の担当者が空なら、ラベルに関わらず入れる ([#1861](https://github.com/namu112358/factory-orchestrator/issues/1861)) ([66ac24b](https://github.com/namu112358/factory-orchestrator/commit/66ac24b2cf2cfc7d86a551c6c4af9b3c0f7b237a))
* **hooks:** factory-pull のプラグインに版の番号を入れ、リリースごとに自動で上げる ([#1813](https://github.com/namu112358/factory-orchestrator/issues/1813)) ([f0d2b34](https://github.com/namu112358/factory-orchestrator/commit/f0d2b34421768007835d9d8c4f6498b5c706ce8f)), closes [#1807](https://github.com/namu112358/factory-orchestrator/issues/1807)
* **hooks:** オーケストレーターの入ったリポジトリのスレッドでも、settings.json のフックを動かす ([#1763](https://github.com/namu112358/factory-orchestrator/issues/1763)) ([a0b94d6](https://github.com/namu112358/factory-orchestrator/commit/a0b94d689ac5cdee2235e8f2f01ba3d14a36b449))
* **hooks:** サブエージェントの役目とコマンドの種類を、手元で語に直して PR のコメントに残す ([#1860](https://github.com/namu112358/factory-orchestrator/issues/1860)) ([a471afc](https://github.com/namu112358/factory-orchestrator/commit/a471afc7b4325d90fdd8ca4b0edf1e26980c9a2e))
* **ingest:** サブエージェントの役とコマンドの種類の記録を、D1 に写す ([#1787](https://github.com/namu112358/factory-orchestrator/issues/1787)) ([fc297f4](https://github.com/namu112358/factory-orchestrator/commit/fc297f4e7d5c970b76b15a15d85dd92df352fda7))
* **jobs:** 実装の見本を、テストと検査で採点する ([#1830](https://github.com/namu112358/factory-orchestrator/issues/1830)) ([bb6a886](https://github.com/namu112358/factory-orchestrator/commit/bb6a88602414922b01efabf9476ba3ac784df8f9))
* **jobs:** 目的が 2 つ以上ある Issue を、小さくてもリファインメントで分ける ([#1834](https://github.com/namu112358/factory-orchestrator/issues/1834)) ([424a739](https://github.com/namu112358/factory-orchestrator/commit/424a7399128913f066e6a65e221bf71e59ce523a)), closes [#1826](https://github.com/namu112358/factory-orchestrator/issues/1826)
* **jobs:** 確かめる・区分を決める・コードを書く役のサブエージェントを定義する ([#1793](https://github.com/namu112358/factory-orchestrator/issues/1793)) ([d2f0601](https://github.com/namu112358/factory-orchestrator/commit/d2f0601092b52ab53b9db7cbfca5d93b8ca10b73))
* **telemetry:** PR のトレースと費用の問い合わせに、役とコマンドの種類を出す ([#1844](https://github.com/namu112358/factory-orchestrator/issues/1844)) ([691b065](https://github.com/namu112358/factory-orchestrator/commit/691b0657d25a4b9e0a0cc6bc109e6d0a94011188)), closes [#1774](https://github.com/namu112358/factory-orchestrator/issues/1774)


### 直したこと

* **director:** GitHub で読めなくなった Issue が、待ちの先頭に残り続けないようにする ([#1805](https://github.com/namu112358/factory-orchestrator/issues/1805)) ([9a4de5b](https://github.com/namu112358/factory-orchestrator/commit/9a4de5bb4688179f572c83844923d85e6d2bc1f4))
* **dispatch:** Routine の答えを待つ間に止めても、Issue のラベル付けが取りこぼされないようにする ([#1790](https://github.com/namu112358/factory-orchestrator/issues/1790)) ([56e26fd](https://github.com/namu112358/factory-orchestrator/commit/56e26fd254e58b866b7909e4035f501707844d79))

## [0.27.0](https://github.com/namu112358/factory-orchestrator/compare/v0.26.0...v0.27.0) (2026-12-30)


### 足したこと

* **console:** PR のトレースの API を足し、push・検査・マージの列を返す ([#1791](https://github.com/namu112358/factory-orchestrator/issues/1791)) ([21e6da4](https://github.com/namu112358/factory-orchestrator/commit/21e6da4d5fba6a32949867ccbf30912163706ba2)), closes [#1765](https://github.com/namu112358/factory-orchestrator/issues/1765)
* **console:** 個人のアカウントのコラボレーターが、自分の起動用 API を登録できるようにする ([#1728](https://github.com/namu112358/factory-orchestrator/issues/1728)) ([9e321c9](https://github.com/namu112358/factory-orchestrator/commit/9e321c945d5ce4af2befd2d0acac1cfe811e6324))
* **console:** 右上でリポジトリを切り替え、選んだ 1 つを見られるようにする ([#1746](https://github.com/namu112358/factory-orchestrator/issues/1746)) ([a5cafe7](https://github.com/namu112358/factory-orchestrator/commit/a5cafe75613bd9cbf97d0eae6dfb1112e02de310)), closes [#1731](https://github.com/namu112358/factory-orchestrator/issues/1731)
* **console:** 期間ごとの自動化の成績と、始まらない理由の種類を API で返す ([#1737](https://github.com/namu112358/factory-orchestrator/issues/1737)) ([4200397](https://github.com/namu112358/factory-orchestrator/commit/4200397a7f2e2cb73e964c397f32d52a21702369))
* **dispatch:** レビューのスレッドを第三者役の AI に判定させ、結果を記録する ([#1760](https://github.com/namu112358/factory-orchestrator/issues/1760)) ([46ffa87](https://github.com/namu112358/factory-orchestrator/commit/46ffa87106fbef960f66c2ddc64e46c127b1667c))
* **hooks:** 宣言した検査を手元で並べて流し、commit ごとに結果を残すスクリプトを足す ([#1747](https://github.com/namu112358/factory-orchestrator/issues/1747)) ([f794f98](https://github.com/namu112358/factory-orchestrator/commit/f794f98ae704712c910e50b4e93b2a1569ae9f06))
* **ingest:** draft の PR では、設定に無いチェックの完了でも見直す ([#1718](https://github.com/namu112358/factory-orchestrator/issues/1718)) ([85bc690](https://github.com/namu112358/factory-orchestrator/commit/85bc69026fcb90dbd4a7462d2e7c1ba87c17a4d5))
* **telemetry:** モデルごとの通過率と突き返し率を数える SQL を足す ([#1792](https://github.com/namu112358/factory-orchestrator/issues/1792)) ([7acf0a7](https://github.com/namu112358/factory-orchestrator/commit/7acf0a72913a7ca33c49fee9db95c2d63ccfdd07))


### 直したこと

* **console:** 休みのアカウントの表示が、端末の時計や消した登録で実際と食い違わないようにする ([#1736](https://github.com/namu112358/factory-orchestrator/issues/1736)) ([6985a07](https://github.com/namu112358/factory-orchestrator/commit/6985a076747a5a665ef9fffe6aeee77ba7307f12))
* **console:** 休みのアカウントの表示を、サーバーの時刻と今も使う口で決める ([6985a07](https://github.com/namu112358/factory-orchestrator/commit/6985a076747a5a665ef9fffe6aeee77ba7307f12)), closes [#1726](https://github.com/namu112358/factory-orchestrator/issues/1726)
* **director:** 始まらずに終わった直しを、人が人待ちを解いたら頼み直す ([#1723](https://github.com/namu112358/factory-orchestrator/issues/1723)) ([c77c278](https://github.com/namu112358/factory-orchestrator/commit/c77c2788a112a5c33b288a208600ccb24c6472c4))
* **director:** 覚えた門のチェックが欠けている間は、PR を Ready にしない ([#1719](https://github.com/namu112358/factory-orchestrator/issues/1719)) ([90b00b0](https://github.com/namu112358/factory-orchestrator/commit/90b00b0eb926b4009916f282f3ab5d209b4db890))
* **dispatch:** 非公開のリポジトリで、PR を Ready にするトークンに Contents の書き込みを頼む ([#1751](https://github.com/namu112358/factory-orchestrator/issues/1751)) ([564727b](https://github.com/namu112358/factory-orchestrator/commit/564727bd332d5699fa23ba7b86d332a816bb1f87))
* **github:** PR の頭の commit のチェックを、101 件目より後も読む ([#1716](https://github.com/namu112358/factory-orchestrator/issues/1716)) ([f844e6a](https://github.com/namu112358/factory-orchestrator/commit/f844e6a02fafdfa57ac898e88d64a8225db25548))
* **jobs:** 人が見ながら変えるファイルの一覧に、全 Routine が取る手順（entry.md）を足す ([#1717](https://github.com/namu112358/factory-orchestrator/issues/1717)) ([e386921](https://github.com/namu112358/factory-orchestrator/commit/e386921b521df2dddab41e970b9dfe4d04446233))

## [0.26.0](https://github.com/namu112358/factory-orchestrator/compare/v0.25.0...v0.26.0) (2026-12-30)


### 足したこと

* **console:** Axiom の設定を画面から登録し、テスト送信で確かめられるようにする ([#1520](https://github.com/namu112358/factory-orchestrator/issues/1520)) ([059af01](https://github.com/namu112358/factory-orchestrator/commit/059af019bcaec019263afde527a4f3e409346319))
* **dispatch:** AI の回に変えさせないファイルを、リポジトリごとに決めて止める ([#1605](https://github.com/namu112358/factory-orchestrator/issues/1605)) ([648a6f8](https://github.com/namu112358/factory-orchestrator/commit/648a6f89803a395cc70e441574ec69e2a1bdfafb))
* **dispatch:** Issue のラベル付けを Routine でし、使えないときだけ Claude API に回す ([#1685](https://github.com/namu112358/factory-orchestrator/issues/1685)) ([ff0d5bd](https://github.com/namu112358/factory-orchestrator/commit/ff0d5bd1d8bab0f13c9fe07cf77bf2119433ad3e))
* **dispatch:** PR の危なさの判定を Routine でし、使えないときだけ Claude API に回す ([#1644](https://github.com/namu112358/factory-orchestrator/issues/1644)) ([d83bc1d](https://github.com/namu112358/factory-orchestrator/commit/d83bc1d2bb74a38187acf4d340c5cf3aeff9bcc6))
* **dispatch:** 休みに入った起動を、管理画面の「今すぐ再開」で再開できるようにする ([#1681](https://github.com/namu112358/factory-orchestrator/issues/1681)) ([6033474](https://github.com/namu112358/factory-orchestrator/commit/6033474546cdb2ee771a358c169de4a6cc04a13f))
* **dispatch:** 第三者役の判定が要るレビューのスレッドを見つけて記録する ([#1673](https://github.com/namu112358/factory-orchestrator/issues/1673)) ([1712d03](https://github.com/namu112358/factory-orchestrator/commit/1712d033538b5d6f6ca6df76675565e37876f428))
* **jobs:** draft のレビューを切ったリポジトリで、AI のセッションがレビューを頼む ([#1672](https://github.com/namu112358/factory-orchestrator/issues/1672)) ([539a3cc](https://github.com/namu112358/factory-orchestrator/commit/539a3ccfdab9eb7ad19d3ddac2c4c8807929d723))
* **release:** bot の名義でない PR を main に入れない ([#1563](https://github.com/namu112358/factory-orchestrator/issues/1563)) ([b46cfa7](https://github.com/namu112358/factory-orchestrator/commit/b46cfa740d66eb39c007e8ffe9065e740ea7de89))


### 直したこと

* **director:** 個人の読み取りトークンに倒れた後も、読みの枠が尽きたら見直しを止める ([#1620](https://github.com/namu112358/factory-orchestrator/issues/1620)) ([0d40174](https://github.com/namu112358/factory-orchestrator/commit/0d40174a18ffbc5120b0e98eadf6dd0eb88c1cc4)), closes [#1453](https://github.com/namu112358/factory-orchestrator/issues/1453)
* **director:** 列のテストで落ちて頼む直しも無い PR を、すぐ人に知らせる ([#1677](https://github.com/namu112358/factory-orchestrator/issues/1677)) ([1ed5d42](https://github.com/namu112358/factory-orchestrator/commit/1ed5d42d96dfe7bda25c53c6e27f9c4fa2ce12e0))
* **dispatch:** PR の危なさの判定から、こちらの側の回数と費用の上限を外す ([#1684](https://github.com/namu112358/factory-orchestrator/issues/1684)) ([21de17b](https://github.com/namu112358/factory-orchestrator/commit/21de17babd0655595e5f8fd0e9b60c92326b5776)), closes [#1645](https://github.com/namu112358/factory-orchestrator/issues/1645)
* **dispatch:** 会話で進めた PR に、状態のラベルを付けられるようにする ([#1675](https://github.com/namu112358/factory-orchestrator/issues/1675)) ([f3b44f9](https://github.com/namu112358/factory-orchestrator/commit/f3b44f98e6d42e04b1aa9a66ef35f60367c8f776)), closes [#1632](https://github.com/namu112358/factory-orchestrator/issues/1632)
* **dispatch:** 変えさせないファイルで待つ PR のレビューを、持ち主に頼む ([#1689](https://github.com/namu112358/factory-orchestrator/issues/1689)) ([82e3378](https://github.com/namu112358/factory-orchestrator/commit/82e33780c91e0db1e556bf5cbb6b3b51534f505a))
* **dispatch:** 止めている間に届いた /claim も、取れなかったものとして記録する ([1f193b3](https://github.com/namu112358/factory-orchestrator/commit/1f193b3cac92295f8532b9d0199f40d8823cd1fd)), closes [#1618](https://github.com/namu112358/factory-orchestrator/issues/1618)
* **dispatch:** 止めている間に届いた /claim も記録し、管理画面の誤った案内を無くす ([#1680](https://github.com/namu112358/factory-orchestrator/issues/1680)) ([1f193b3](https://github.com/namu112358/factory-orchestrator/commit/1f193b3cac92295f8532b9d0199f40d8823cd1fd))
* **dispatch:** 非公開のリポジトリで、PR を Ready にするトークンが中身を読めるようにする ([#1691](https://github.com/namu112358/factory-orchestrator/issues/1691)) ([e95e997](https://github.com/namu112358/factory-orchestrator/commit/e95e9970860aed3c3c499362d83406302c28e2ed)), closes [#1679](https://github.com/namu112358/factory-orchestrator/issues/1679)
* **github:** 必須の CI のチェックが付く前に、PR を Ready にしない ([#1650](https://github.com/namu112358/factory-orchestrator/issues/1650)) ([d0e0740](https://github.com/namu112358/factory-orchestrator/commit/d0e07402d97ed2a13ec7b65d592ee7a5fabdf34d))

## [0.25.0](https://github.com/namu112358/factory-orchestrator/compare/v0.24.0...v0.25.0) (2026-12-29)


### 足したこと

* **console:** Slack のトークンを、管理画面から登録できるようにする ([#1505](https://github.com/namu112358/factory-orchestrator/issues/1505)) ([bd1c83c](https://github.com/namu112358/factory-orchestrator/commit/bd1c83cc14ae05d36144c276637ea5b3c6bb2b0d))
* **console:** Slack の宛先を画面から登録し、テスト送信で確かめられるようにする ([#1518](https://github.com/namu112358/factory-orchestrator/issues/1518)) ([fe94ad8](https://github.com/namu112358/factory-orchestrator/commit/fe94ad858c2fd60cd7db943a9b9957cbabdbd3f9))
* **dispatch:** Routine の手順を Worker から取らせ、指示文の貼り直しをなくす ([#1612](https://github.com/namu112358/factory-orchestrator/issues/1612)) ([925df9a](https://github.com/namu112358/factory-orchestrator/commit/925df9a5d3510ca70e5b16feab350c66e483eb07)), closes [#1603](https://github.com/namu112358/factory-orchestrator/issues/1603)

## [0.24.0](https://github.com/namu112358/factory-orchestrator/compare/v0.23.0...v0.24.0) (2026-12-29)


### 足したこと

* **console:** GitHub で Admin の人が、そのリポジトリの設定を変えられるようにする ([#1480](https://github.com/namu112358/factory-orchestrator/issues/1480)) ([f3d6c58](https://github.com/namu112358/factory-orchestrator/commit/f3d6c5871816b278b016fac7e9d3fc94cff216f6))
* **console:** 起動したのに仕事を取らなかった Routine を見分けられるようにする ([#1604](https://github.com/namu112358/factory-orchestrator/issues/1604)) ([06df144](https://github.com/namu112358/factory-orchestrator/commit/06df14408dc69d4213287e22402becb49849103f)), closes [#1602](https://github.com/namu112358/factory-orchestrator/issues/1602)
* **console:** 起動用 API の一覧を、登録した人ごとにまとめる ([#1598](https://github.com/namu112358/factory-orchestrator/issues/1598)) ([df399d6](https://github.com/namu112358/factory-orchestrator/commit/df399d6fbfcae56ae50b7d32f55a44a3b5817686))
* **director:** 検査が通った会話の draft の PR を自動で Ready にする ([#1601](https://github.com/namu112358/factory-orchestrator/issues/1601)) ([98cdb38](https://github.com/namu112358/factory-orchestrator/commit/98cdb3892ea6ae949eac93d3c10da454fcb4a8a9))
* **dispatch:** PR の危なさを Worker でも判定し、D1 に残す ([#1570](https://github.com/namu112358/factory-orchestrator/issues/1570)) ([102c859](https://github.com/namu112358/factory-orchestrator/commit/102c8598f679c1009585a3eccdd1be02a8c3027c))
* **github:** Codacy と CodeScene の検査に通っていない PR を、マージしない ([#1490](https://github.com/namu112358/factory-orchestrator/issues/1490)) ([bc95dc2](https://github.com/namu112358/factory-orchestrator/commit/bc95dc2f4eeb20dbd1aad57e6e1c3b49ae54be00))


### 直したこと

* **dispatch:** 非公開のリポジトリでも、AI の回の PR を作れるようにする ([#1611](https://github.com/namu112358/factory-orchestrator/issues/1611)) ([2470c8b](https://github.com/namu112358/factory-orchestrator/commit/2470c8b3bade901a16811c91a6e552e33700452a))
* **hooks:** 環境の URL にリポジトリの頭まで入っていても、bot の名前で PR を作る ([#1619](https://github.com/namu112358/factory-orchestrator/issues/1619)) ([e201417](https://github.com/namu112358/factory-orchestrator/commit/e201417da10b88a0d6d7cebc0ee08254fea37d8f)), closes [#1191](https://github.com/namu112358/factory-orchestrator/issues/1191)

## [0.23.0](https://github.com/namu112358/factory-orchestrator/compare/v0.22.0...v0.23.0) (2026-12-28)


### 足したこと

* **console:** 「リポジトリを追加」から、GitHub App のリポジトリを選ぶ画面を開く ([#1586](https://github.com/namu112358/factory-orchestrator/issues/1586)) ([e77f1db](https://github.com/namu112358/factory-orchestrator/commit/e77f1db07914f0ba4ffeb8695176607068b5ed46))
* **console:** 左下のユーザのメニューからログアウトできるようにする ([#1578](https://github.com/namu112358/factory-orchestrator/issues/1578)) ([fb568aa](https://github.com/namu112358/factory-orchestrator/commit/fb568aa82e89366a58d99df8a3102b2657af01ae))
* **slack:** 危なさの判定のチェックが止まったら Slack に知らせる ([#1560](https://github.com/namu112358/factory-orchestrator/issues/1560)) ([2886a34](https://github.com/namu112358/factory-orchestrator/commit/2886a34d02389303ae745163bb0e51d26d5a50a8))


### 直したこと

* **console:** App を入れたリポジトリを、ログインし直さなくても一覧に出す ([#1576](https://github.com/namu112358/factory-orchestrator/issues/1576)) ([7e25b69](https://github.com/namu112358/factory-orchestrator/commit/7e25b69a123689c4001db4acd0f97b2e6ffe8678))
* **dispatch:** GitHub が一時的に断った PR の証拠を、置き直す ([#1583](https://github.com/namu112358/factory-orchestrator/issues/1583)) ([9df49d3](https://github.com/namu112358/factory-orchestrator/commit/9df49d31cf1ff74eefc255b7f02c18763cac7049))
* **reconcile:** 指摘の記録が、PR の増える速さに追いつくようにする ([#1471](https://github.com/namu112358/factory-orchestrator/issues/1471)) ([1d13b67](https://github.com/namu112358/factory-orchestrator/commit/1d13b673bb87d859e68897a6ad448e935c732d5c))

## [0.22.0](https://github.com/namu112358/factory-orchestrator/compare/v0.21.0...v0.22.0) (2026-12-28)


### 足したこと

* **console:** Trunk Auto Merge とマージの列を、管理画面でリポジトリごとに選べるようにする ([#1337](https://github.com/namu112358/factory-orchestrator/issues/1337)) ([228f2bd](https://github.com/namu112358/factory-orchestrator/commit/228f2bddaf6b71009164bbc46c9ef21a90779aff))
* **console:** Trunk Merge Protection を、管理画面でリポジトリごとに入・切できるようにする ([#1327](https://github.com/namu112358/factory-orchestrator/issues/1327)) ([d7cb624](https://github.com/namu112358/factory-orchestrator/commit/d7cb6249239551a411042a54104fdc3dbbe8f40f))
* **console:** 保存する前のラベル付けの指示とモデルを、過去の Issue で試せるようにする ([#1188](https://github.com/namu112358/factory-orchestrator/issues/1188)) ([2321af0](https://github.com/namu112358/factory-orchestrator/commit/2321af06e7f96c6ccd69224b6e075d13bb22800a))
* **console:** 動かし方の名前を shadow・running・stop にし、それぞれの説明を添える ([#1272](https://github.com/namu112358/factory-orchestrator/issues/1272)) ([e33e50e](https://github.com/namu112358/factory-orchestrator/commit/e33e50e606382b45f56f9f48034e4665333c934b))
* **console:** 同時に進める Issue の数を、ユーザごとに選べるようにする ([#1415](https://github.com/namu112358/factory-orchestrator/issues/1415)) ([a130e3e](https://github.com/namu112358/factory-orchestrator/commit/a130e3e791d5f472575173b630f3650f443c61be))
* **console:** 登録済みの起動用 API の名前だけを変えられるようにする ([#1288](https://github.com/namu112358/factory-orchestrator/issues/1288)) ([4b6ee26](https://github.com/namu112358/factory-orchestrator/commit/4b6ee26fb25761996f7a3543e3b49c476b1374a3))
* **deploy:** 配りが落ちたら Issue を作り、直ったら配り直しを頼む ([#1207](https://github.com/namu112358/factory-orchestrator/issues/1207)) ([8966b95](https://github.com/namu112358/factory-orchestrator/commit/8966b95e17e86b496461638e4d8915b65fe14345))
* **director:** 会話で進めた PR が土台と衝突したら、直しの回が解く ([#1326](https://github.com/namu112358/factory-orchestrator/issues/1326)) ([cff8cc9](https://github.com/namu112358/factory-orchestrator/commit/cff8cc9fe49ad9558d4c5e9ab18304c8c6a892df))
* **director:** 見直しが全部止まっていることを、管理画面の「今の状況」に出す ([#1358](https://github.com/namu112358/factory-orchestrator/issues/1358)) ([2f7b493](https://github.com/namu112358/factory-orchestrator/commit/2f7b4932406eb43e544c200d1d74e9b3f385c8b4)), closes [#1330](https://github.com/namu112358/factory-orchestrator/issues/1330)
* **dispatch:** bot が作る PR の担当者に、push した人を入れる ([#1205](https://github.com/namu112358/factory-orchestrator/issues/1205)) ([13f13e3](https://github.com/namu112358/factory-orchestrator/commit/13f13e3925d1c6791cfe5e7e815c84909366e2d1))
* **dispatch:** Claude API のキーを複数登録し、上限や残高不足で使えないときに次のキーで聞く ([#1187](https://github.com/namu112358/factory-orchestrator/issues/1187)) ([92ca185](https://github.com/namu112358/factory-orchestrator/commit/92ca185522821cfb53b91bb3fd9e3399290359b1))
* **dispatch:** Claude API を呼ぶ回数の、こちらで付けた 1 日の上限を外す ([#1287](https://github.com/namu112358/factory-orchestrator/issues/1287)) ([2d20797](https://github.com/namu112358/factory-orchestrator/commit/2d2079789419e7b495175f17248f49dd7cbf8f88))
* **dispatch:** リファインメントの後に、ラベル付けの AI にも見立てさせ、食い違えば重いほうを採る ([#1186](https://github.com/namu112358/factory-orchestrator/issues/1186)) ([07eb31b](https://github.com/namu112358/factory-orchestrator/commit/07eb31bc1fff32d7bfed3bb0b50ab62f49180603))
* **dispatch:** 作業中の Issue を、担当者が空のまま進めない ([#1233](https://github.com/namu112358/factory-orchestrator/issues/1233)) ([0831b10](https://github.com/namu112358/factory-orchestrator/commit/0831b101b7757b3d409b1397b4dc02ec2f18d109))
* **github:** .mergify.yml のマージの決まりを、Mergify が無くても判定できるようにする ([#1178](https://github.com/namu112358/factory-orchestrator/issues/1178)) ([980f6dc](https://github.com/namu112358/factory-orchestrator/commit/980f6dca3212a524fa765e5d2ddbacdb882324a6))
* **github:** .mergify.yml の決まりの合否を、App のチェック Trunk Merge Protection に書く ([#1278](https://github.com/namu112358/factory-orchestrator/issues/1278)) ([9ade0fd](https://github.com/namu112358/factory-orchestrator/commit/9ade0fd5eccd663cfd0f13bcadcc199f7c8cdda5))
* **github:** 決まりを満たした PR を、自分で Trunk の列に入れる ([#1325](https://github.com/namu112358/factory-orchestrator/issues/1325)) ([d708264](https://github.com/namu112358/factory-orchestrator/commit/d7082645c1ba23a55f62c165e9a1b265059fbdf3))
* **github:** 自分で Trunk の列に入れるはずの PR を、チェックの中身に出す ([#1296](https://github.com/namu112358/factory-orchestrator/issues/1296)) ([d1487c4](https://github.com/namu112358/factory-orchestrator/commit/d1487c4f71ea3cb50f1d5536b1e18b04a559af4e))
* **hooks:** bot の名前で PR を作るプラグインを、オーケストレーターの入ったリポジトリだけで効かせる ([#1268](https://github.com/namu112358/factory-orchestrator/issues/1268)) ([545c17f](https://github.com/namu112358/factory-orchestrator/commit/545c17fb528486351168764f4401ff2b4ffc5bea))
* **hooks:** どのリポジトリでも bot の名前で PR を作るプラグインを足す（試し） ([#1194](https://github.com/namu112358/factory-orchestrator/issues/1194)) ([dd317de](https://github.com/namu112358/factory-orchestrator/commit/dd317dedc0ae0321b711e7638b056b911ab1f0ec))
* **jobs:** 手間の小さい実装と、動かして確かめる役を、Sonnet のサブエージェントに任せる ([#1545](https://github.com/namu112358/factory-orchestrator/issues/1545)) ([d59334e](https://github.com/namu112358/factory-orchestrator/commit/d59334e2b652f18597cbb3d49d97bae4040f0353))
* **release:** Worker のテストの結果を Trunk に送り、不安定なテストを見つける ([#1259](https://github.com/namu112358/factory-orchestrator/issues/1259)) ([28e8fca](https://github.com/namu112358/factory-orchestrator/commit/28e8fcabb139e0785ac4e0c60f5a55edbd067c1d))


### 直したこと

* **console:** 「ラベル付け」の項目名と値の位置をそろえ、説明を畳む ([#1511](https://github.com/namu112358/factory-orchestrator/issues/1511)) ([5bee16d](https://github.com/namu112358/factory-orchestrator/commit/5bee16db1bc52ca11a712194d3ea32ba7b1bab88))
* **console:** リポジトリの一覧を、枠と色を減らした 2 行にそろえる ([#1476](https://github.com/namu112358/factory-orchestrator/issues/1476)) ([fefce22](https://github.com/namu112358/factory-orchestrator/commit/fefce225a6d50cdd6f20179ab12a8ea4b48c4a76))
* **console:** 一覧の「起動用 API なし」を、見ている人の分と分かる文言に戻す ([#1500](https://github.com/namu112358/factory-orchestrator/issues/1500)) ([920c8e1](https://github.com/namu112358/factory-orchestrator/commit/920c8e1d679c15ff12d7f4d1311e2278dc6d4c85)), closes [#1494](https://github.com/namu112358/factory-orchestrator/issues/1494)
* **console:** 月の上限は、キーでなく組織か workspace に付けると示す ([#1303](https://github.com/namu112358/factory-orchestrator/issues/1303)) ([c106ae8](https://github.com/namu112358/factory-orchestrator/commit/c106ae8459c18ae91d15c1a0a02d4a978161a3a0))
* **console:** 管理画面のログインの前に、アカウントを選べるようにする ([#1410](https://github.com/namu112358/factory-orchestrator/issues/1410)) ([240787b](https://github.com/namu112358/factory-orchestrator/commit/240787be382f8dfa9e84e6f21c6a56428a827c6c))
* **console:** 見出しの語を空白で分け、文字列の型を明示する ([#1295](https://github.com/namu112358/factory-orchestrator/issues/1295)) ([090650c](https://github.com/namu112358/factory-orchestrator/commit/090650c0f97ec8c67258d367bd7edb77e9286474)), closes [#1208](https://github.com/namu112358/factory-orchestrator/issues/1208)
* **director:** 控えの行が無い間に止まった見直しも、毎時の控えの後に管理画面へ出す ([#1566](https://github.com/namu112358/factory-orchestrator/issues/1566)) ([0ba763e](https://github.com/namu112358/factory-orchestrator/commit/0ba763e4d515c7b6722d1c276dbbb15be3f6156f))
* **director:** 本文だけを直した後に同じ commit でほかが落ちたら、待たずに直しの回を動かす ([eba438f](https://github.com/namu112358/factory-orchestrator/commit/eba438f2dc80120e712d04c2e47b299535184bcd)), closes [#1112](https://github.com/namu112358/factory-orchestrator/issues/1112)
* **director:** 本文だけを直した後に同じ commit でほかが落ちたら、待たずに直す ([#1519](https://github.com/namu112358/factory-orchestrator/issues/1519)) ([eba438f](https://github.com/namu112358/factory-orchestrator/commit/eba438f2dc80120e712d04c2e47b299535184bcd))
* **director:** 枠が空いたときに見直す待ちを、空きに入るものだけにする ([#1357](https://github.com/namu112358/factory-orchestrator/issues/1357)) ([c9685ae](https://github.com/namu112358/factory-orchestrator/commit/c9685aef266dd9a8c1468862e2d30c183144a40d))
* **director:** 見直しを止める条件を、GitHub の読みの本物の残りに替える ([#1355](https://github.com/namu112358/factory-orchestrator/issues/1355)) ([c057f6d](https://github.com/namu112358/factory-orchestrator/commit/c057f6db8709b3a6e1c2fd3bff2c296bca0aab8d)), closes [#1348](https://github.com/namu112358/factory-orchestrator/issues/1348)
* **dispatch:** 開いている PR を、担当者が空のまま残さない ([#1542](https://github.com/namu112358/factory-orchestrator/issues/1542)) ([57a8cf0](https://github.com/namu112358/factory-orchestrator/commit/57a8cf0ec2e5a8e3ddf49b649e79d81211f5d91d))
* **github:** 設定を変える PR がマージされたら、マージの決まりを判定し直す ([#1334](https://github.com/namu112358/factory-orchestrator/issues/1334)) ([a048033](https://github.com/namu112358/factory-orchestrator/commit/a048033c617a647fc6cca70880f292be7b310ecf))
* **jobs:** 分けた後に直された Issue の本文を、黙って案に戻さず人に聞く ([#1185](https://github.com/namu112358/factory-orchestrator/issues/1185)) ([bc90f97](https://github.com/namu112358/factory-orchestrator/commit/bc90f972a8617fb1fae383db2a94124309bd655d))
* **release:** CI の検査をジョブに分けて並べ、待ち時間を縮める ([#1182](https://github.com/namu112358/factory-orchestrator/issues/1182)) ([1d27398](https://github.com/namu112358/factory-orchestrator/commit/1d2739822f8422229e12a1ae5fbf83eacfee15cf))
* **release:** マイグレーションの見積もりに session_pulls の行数を渡す ([#1200](https://github.com/namu112358/factory-orchestrator/issues/1200)) ([4181eec](https://github.com/namu112358/factory-orchestrator/commit/4181eec4af9f7081a4bc24c1e4d97fb8f8c100d4)), closes [#1198](https://github.com/namu112358/factory-orchestrator/issues/1198)
* **release:** 変更履歴に載らない変更だけが main に入っても、版の PR を作り直す ([#1481](https://github.com/namu112358/factory-orchestrator/issues/1481)) ([1d736ee](https://github.com/namu112358/factory-orchestrator/commit/1d736eea7bbc6acd628664e6bd22c70c1a4c6e6d))

## [0.21.0](https://github.com/namu112358/factory-orchestrator/compare/v0.20.0...v0.21.0) (2026-12-27)


### 足したこと

* **console:** 「起動先」を「起動用 API」、「見るだけ」を「shadow モード」と書く ([#1051](https://github.com/namu112358/factory-orchestrator/issues/1051)) ([5b38e7c](https://github.com/namu112358/factory-orchestrator/commit/5b38e7c7b90a0983ac92d558837a2c738d8b6ced))
* **console:** Merge Mode を管理画面で選べるようにする ([#1157](https://github.com/namu112358/factory-orchestrator/issues/1157)) ([ad66971](https://github.com/namu112358/factory-orchestrator/commit/ad66971615cba8307d1be3434376e8a265d80378))
* **console:** PR ごとの費用と、マージの後の結果を見る画面を足す ([#1004](https://github.com/namu112358/factory-orchestrator/issues/1004)) ([957c9cd](https://github.com/namu112358/factory-orchestrator/commit/957c9cd109563f72e648033feff34346abc4b76e))
* **console:** ラベル付けの指示とモデルを、リポジトリごとに画面で変えられるようにする ([#1059](https://github.com/namu112358/factory-orchestrator/issues/1059)) ([c0bb1f4](https://github.com/namu112358/factory-orchestrator/commit/c0bb1f49fc4c6a134e588bf9c387b0a2319faab5))
* **console:** ラベル付けの画面に Pullfrog の有無を出し、切り替える前に Pullfrog を切るよう案内する ([#1040](https://github.com/namu112358/factory-orchestrator/issues/1040)) ([3e18e2c](https://github.com/namu112358/factory-orchestrator/commit/3e18e2c8a68a45417f4904f30d6b2cd4ac0c7056))
* **console:** リポジトリを、左の一覧と右の詳細に分けて出す ([#1026](https://github.com/namu112358/factory-orchestrator/issues/1026)) ([3c0d39e](https://github.com/namu112358/factory-orchestrator/commit/3c0d39ecde17a9be60075f6688433a7c941bf21f))
* **console:** 分析の画面をやめ、費用と KPI を問い合わせで出せるようにする ([#1084](https://github.com/namu112358/factory-orchestrator/issues/1084)) ([a980737](https://github.com/namu112358/factory-orchestrator/commit/a980737020b664f548f1c61a3353a9142c16b933))
* **console:** 同時に進める Issue の数を、リポジトリごとに画面で変える ([#1036](https://github.com/namu112358/factory-orchestrator/issues/1036)) ([43d00af](https://github.com/namu112358/factory-orchestrator/commit/43d00affb4fb6aa1162714e0fbcff0099dec8319))
* **console:** 推奨するツールが動いているかを、リポジトリごとに出す ([#987](https://github.com/namu112358/factory-orchestrator/issues/987)) ([9731870](https://github.com/namu112358/factory-orchestrator/commit/97318703a08de7da9ff2cb77504902cd88ede17a))
* **console:** 自動マージ率などの KPI を、ダッシュボードで見られるようにする ([#1041](https://github.com/namu112358/factory-orchestrator/issues/1041)) ([91ed421](https://github.com/namu112358/factory-orchestrator/commit/91ed421f6d032db40ab81a75778330aad9376f2a))
* **console:** 起動先の Claude のアカウントに、メールアドレスも入れられるようにする ([#1034](https://github.com/namu112358/factory-orchestrator/issues/1034)) ([d5ac743](https://github.com/namu112358/factory-orchestrator/commit/d5ac74340acaebcfc995d9a8ec493de0a118a22d))
* **d1:** PR ごとの段階の時間と費用を出す問い合わせを足す ([#1130](https://github.com/namu112358/factory-orchestrator/issues/1130)) ([8ed6fdc](https://github.com/namu112358/factory-orchestrator/commit/8ed6fdca5ca8fd9836ea70fbed7a57af2db5f162))
* **d1:** PR を本文の結びから Issue に結び、始める前の見立てと実際を比べられるようにする ([#1150](https://github.com/namu112358/factory-orchestrator/issues/1150)) ([e6f94c1](https://github.com/namu112358/factory-orchestrator/commit/e6f94c1dce3b551547377e5dca8326c0a2e1c6f3))
* **director:** next:human を、人が決めるか手を動かす Issue だけに付ける ([#1141](https://github.com/namu112358/factory-orchestrator/issues/1141)) ([0dd2746](https://github.com/namu112358/factory-orchestrator/commit/0dd27462920b9d251f30b64658a41646ce685786))
* **director:** リファインメントの枠を、優先度と自動の範囲の 2 つの列に分ける ([#1012](https://github.com/namu112358/factory-orchestrator/issues/1012)) ([60b4eac](https://github.com/namu112358/factory-orchestrator/commit/60b4eac0e7c35fde7e1cb089fd0abb6e55cb0cce))
* **director:** 人が付けた priority:p0 を、直しの次に、枠を 1 本だけ超えて進める ([#1038](https://github.com/namu112358/factory-orchestrator/issues/1038)) ([93164ea](https://github.com/namu112358/factory-orchestrator/commit/93164ea5d7c759145eb540271b6825381a5ab453))
* **director:** 見立てが自動の範囲の外なら、整えの回が実装に回しても人に渡す ([#1033](https://github.com/namu112358/factory-orchestrator/issues/1033)) ([4feeb40](https://github.com/namu112358/factory-orchestrator/commit/4feeb408d7237b9f01dbfe56bab23418c12158ca)), closes [#614](https://github.com/namu112358/factory-orchestrator/issues/614)
* **dispatch:** AI の回が範囲の外にした仕事を、Issue のコメントで担当者に知らせる ([#1080](https://github.com/namu112358/factory-orchestrator/issues/1080)) ([1b6fdfe](https://github.com/namu112358/factory-orchestrator/commit/1b6fdfebaa33c8f2bca21e170f02ecd43cac5dba))
* **dispatch:** 危険度が高い判断を、3 体の案と別の 1 体の選び方で決め、PR に記録する ([#1021](https://github.com/namu112358/factory-orchestrator/issues/1021)) ([2f77ae0](https://github.com/namu112358/factory-orchestrator/commit/2f77ae0e191b347b54203db8df3b6c1ada771999))
* **dispatch:** 変更の区分を、書いた本人ではない目が決め、PR に 1 行で残す ([#1039](https://github.com/namu112358/factory-orchestrator/issues/1039)) ([1ed351c](https://github.com/namu112358/factory-orchestrator/commit/1ed351c9afacb8289f75f2fce4149ab0108c3492))
* **dispatch:** 実装の回が、見立てより重いと分かったら止まって聞く ([#1019](https://github.com/namu112358/factory-orchestrator/issues/1019)) ([87f1baa](https://github.com/namu112358/factory-orchestrator/commit/87f1baa9c84a1365d210b3c8ebdb240cfd478d76)), closes [#614](https://github.com/namu112358/factory-orchestrator/issues/614)
* **dispatch:** 払うお金を増やす変更を、いちばん高い危険度に入れる ([#1032](https://github.com/namu112358/factory-orchestrator/issues/1032)) ([b568a61](https://github.com/namu112358/factory-orchestrator/commit/b568a619b87e5ed712442bee7f56ef513c3fcfa4))
* **dispatch:** 承認の要否を本体の Worker で判定し、App のチェックに書く ([#1151](https://github.com/namu112358/factory-orchestrator/issues/1151)) ([76efc16](https://github.com/namu112358/factory-orchestrator/commit/76efc16e0a15128cb7978c0c42f39bf719e45e56))
* **dispatch:** 担当者でない人が着手の札を付けたら、担当者をその人に替える ([#1013](https://github.com/namu112358/factory-orchestrator/issues/1013)) ([2543d94](https://github.com/namu112358/factory-orchestrator/commit/2543d94e8863e8da2c2faea4d17f9e8b489c94db))
* **dispatch:** 指定した起動先がどれも使えないとき、フォールバックの起動先で起動する ([#1046](https://github.com/namu112358/factory-orchestrator/issues/1046)) ([7e67b00](https://github.com/namu112358/factory-orchestrator/commit/7e67b00da5919d7f944af3c76ea5dc21593eb269))
* **dispatch:** 画面の動きがある変更に、動く証拠を付ける ([#988](https://github.com/namu112358/factory-orchestrator/issues/988)) ([b5ca50c](https://github.com/namu112358/factory-orchestrator/commit/b5ca50c7b41980c17033851a1b8c9c0d9b76d890))
* **dispatch:** 画面の証拠を切り替えて見比べ、承認を待つ PR の先頭に決めてほしいことを出す ([#1068](https://github.com/namu112358/factory-orchestrator/issues/1068)) ([ad3e8a4](https://github.com/namu112358/factory-orchestrator/commit/ad3e8a403df976f6f75415b60c5a364ac4555c46))
* **dispatch:** 証拠が今のコードのものでなくなったら、証拠の先頭に印を出す ([#1044](https://github.com/namu112358/factory-orchestrator/issues/1044)) ([1ff7cde](https://github.com/namu112358/factory-orchestrator/commit/1ff7cded2f138d87c4570d66afd1f08466ed3941))
* **dispatch:** 起動の口の宛先が合わないとき、15 分を待たずに人待ちにする ([#1010](https://github.com/namu112358/factory-orchestrator/issues/1010)) ([c4ed052](https://github.com/namu112358/factory-orchestrator/commit/c4ed052952bcbe4bcdee83aeed05d7042493485f))
* **ingest:** push の前の検査にかかった時間を D1 に残す ([#1114](https://github.com/namu112358/factory-orchestrator/issues/1114)) ([0e69ef0](https://github.com/namu112358/factory-orchestrator/commit/0e69ef0d8c88c916e1ac93297aa6b47ed93e3807))
* **jobs:** 400 行を目安に Issue を分け、自動の範囲なら承認を待たない ([#1107](https://github.com/namu112358/factory-orchestrator/issues/1107)) ([1dbfa41](https://github.com/namu112358/factory-orchestrator/commit/1dbfa41743a0ea0915140dcef9e6851c6d89958c))
* **jobs:** push の前のレビューの見せ直しを減らす ([#1121](https://github.com/namu112358/factory-orchestrator/issues/1121)) ([acf9bfb](https://github.com/namu112358/factory-orchestrator/commit/acf9bfb1308f36592f3a56ef026af7a03c69896b)), closes [#1116](https://github.com/namu112358/factory-orchestrator/issues/1116)
* **jobs:** 人と進める仕事で、作る前に疑問が無くなるまで人に質問する ([#1113](https://github.com/namu112358/factory-orchestrator/issues/1113)) ([1a018ef](https://github.com/namu112358/factory-orchestrator/commit/1a018ef921d3967fcd05193638ccbe1637ae55de))
* **jobs:** 手順書の 2 つの版を、過去の Issue の見本で比べるスクリプトを足す ([#1011](https://github.com/namu112358/factory-orchestrator/issues/1011)) ([3404bf9](https://github.com/namu112358/factory-orchestrator/commit/3404bf92f0bdd61a6f7a04819e8e659aa0beb91b))
* **jobs:** 自律型のリファインメントで、迷いを AI が決めて Issue に残す ([#1134](https://github.com/namu112358/factory-orchestrator/issues/1134)) ([7abbd30](https://github.com/namu112358/factory-orchestrator/commit/7abbd30f741ceb09da7a5b014e34501d39766dc3))
* **reconcile:** 検査とレビューの指摘を、種類と場所だけ D1 に残す ([#1146](https://github.com/namu112358/factory-orchestrator/issues/1146)) ([4d992a7](https://github.com/namu112358/factory-orchestrator/commit/4d992a74ac87b60bb1b7f74a2abf3b4f193c0893))
* **reconcile:** 配った後に失敗が増えたら Slack に知らせる ([#1006](https://github.com/namu112358/factory-orchestrator/issues/1006)) ([4170dcf](https://github.com/namu112358/factory-orchestrator/commit/4170dcf46a27e297be7d3cd788c73704d0078ed9))
* **release:** PR が、目的と受入条件のある Issue に結ばれているかを確かめる ([#1094](https://github.com/namu112358/factory-orchestrator/issues/1094)) ([54024a9](https://github.com/namu112358/factory-orchestrator/commit/54024a94fbfad73ab79e265c2890b62238cd18e7))
* **release:** マージの前の承認を、変更の区分で決める ([#1086](https://github.com/namu112358/factory-orchestrator/issues/1086)) ([431c604](https://github.com/namu112358/factory-orchestrator/commit/431c6045529d0e713d14b22900434d9198baf309))
* **release:** 人を待たせる PR を、慎重型と自律型の 2 つから選べるようにする ([#1129](https://github.com/namu112358/factory-orchestrator/issues/1129)) ([362135d](https://github.com/namu112358/factory-orchestrator/commit/362135d26f03ffc3d70e8743abd9fb4d3c11d025))
* **release:** 待つ PR では問いを 1 つ見せ、版を配る前の一覧に全部の PR を並べる ([#1163](https://github.com/namu112358/factory-orchestrator/issues/1163)) ([d946833](https://github.com/namu112358/factory-orchestrator/commit/d9468339259a8eb296fbb22913f6cbe062932cb3))
* **release:** 版を配る前に見る変更の一覧を、版の PR のコメントに出す ([#1048](https://github.com/namu112358/factory-orchestrator/issues/1048)) ([da4fd57](https://github.com/namu112358/factory-orchestrator/commit/da4fd57022a64030b88302e464b4379318558006))
* **release:** 触ったファイルではなく、守りを弱めるかで承認を待つ ([#1119](https://github.com/namu112358/factory-orchestrator/issues/1119)) ([51ed26a](https://github.com/namu112358/factory-orchestrator/commit/51ed26a97659a9271e89d8e21e06bd95bb6437bf))
* **telemetry:** 人と進めるセッションの OTel の記録を、リポジトリごとに分ける ([#1159](https://github.com/namu112358/factory-orchestrator/issues/1159)) ([d58206c](https://github.com/namu112358/factory-orchestrator/commit/d58206c1fe09cea4695520559a6b0ddfb45b861b))


### 直したこと

* **console:** リポジトリと今の状況の情報を、縦 1 列にそろえて減らす ([#1057](https://github.com/namu112358/factory-orchestrator/issues/1057)) ([66833ce](https://github.com/namu112358/factory-orchestrator/commit/66833ce499475ab169165f51c7d58cd7cdf44fc8))
* **console:** 動かし方を切り替えてすぐほかの画面に戻っても、切り替えた後の姿を出す ([#997](https://github.com/namu112358/factory-orchestrator/issues/997)) ([f3c0060](https://github.com/namu112358/factory-orchestrator/commit/f3c006073b41db16f742e04ab487ebdc122c6db7))
* **console:** 開いたままの画面が、いつの内容かを伝える ([#1023](https://github.com/namu112358/factory-orchestrator/issues/1023)) ([331fc82](https://github.com/namu112358/factory-orchestrator/commit/331fc82bce5e5f3a2ea08dbe674d59e3bb05dabf))
* **director:** 例として書いた Closes #N で Issue の着手を止めない ([#1098](https://github.com/namu112358/factory-orchestrator/issues/1098)) ([77db67e](https://github.com/namu112358/factory-orchestrator/commit/77db67e411aa0c5c9259cf31cf1ce17352022758)), closes [#1092](https://github.com/namu112358/factory-orchestrator/issues/1092)
* **director:** 宛先違いで断られたレビューの起こし直しを、回数に数えない ([#1015](https://github.com/namu112358/factory-orchestrator/issues/1015)) ([5932cdb](https://github.com/namu112358/factory-orchestrator/commit/5932cdb9cd774465a2bb6eabfd7e304f07e848d9))
* **director:** 整えの回が付けた next:human が残っていても、next:refine だけで整え直す ([#999](https://github.com/namu112358/factory-orchestrator/issues/999)) ([9ca8dbc](https://github.com/namu112358/factory-orchestrator/commit/9ca8dbcc313cb441fe3706d5eb2064cac1b0ba8c))
* **dispatch:** 人の PR を Issue のブランチから作れるようにし、AI が進めている間だけ断る ([#973](https://github.com/namu112358/factory-orchestrator/issues/973)) ([803ecb3](https://github.com/namu112358/factory-orchestrator/commit/803ecb38a7a455f414a859584b4dd7394e72b998))
* **dispatch:** 証拠の 40 字の SHA が、後ろに並ぶ数字に押し出されないようにする ([#1081](https://github.com/namu112358/factory-orchestrator/issues/1081)) ([f43fe79](https://github.com/namu112358/factory-orchestrator/commit/f43fe790177a557c78af6abe5237a539ad8d9f89)), closes [#1077](https://github.com/namu112358/factory-orchestrator/issues/1077)
* **jobs:** AI の決定が人の答えと合ったかを、後から数えられるように残す ([#1149](https://github.com/namu112358/factory-orchestrator/issues/1149)) ([07a15f2](https://github.com/namu112358/factory-orchestrator/commit/07a15f2e6680cefbdf3396ed9e33e93dc56d6792))
* **reconcile:** App に Webhook が無いとき、落とした配達を数えられない理由を正しく出す ([#1063](https://github.com/namu112358/factory-orchestrator/issues/1063)) ([542a4de](https://github.com/namu112358/factory-orchestrator/commit/542a4de39145df5d72a121f2548cc3d199f7980f))
* **reconcile:** 毎時の仕事で、別の Worker が受け持つリポジトリを回さない ([#1008](https://github.com/namu112358/factory-orchestrator/issues/1008)) ([6ba4408](https://github.com/namu112358/factory-orchestrator/commit/6ba440861b8d411dc1b3bf8d4d039eab185bb11f))
* **slack:** 囲みと隠しコメントを行の順に読み、後ろの問いをコードに入れない ([#1131](https://github.com/namu112358/factory-orchestrator/issues/1131)) ([c30b9a8](https://github.com/namu112358/factory-orchestrator/commit/c30b9a8a637cfa2efb5e2a107b1e465c54103350)), closes [#1126](https://github.com/namu112358/factory-orchestrator/issues/1126)
* **slack:** 閉じていない &lt;!-- の後ろの問いが DM から消えないようにする ([#1170](https://github.com/namu112358/factory-orchestrator/issues/1170)) ([784b1f4](https://github.com/namu112358/factory-orchestrator/commit/784b1f42895efd8b00af0d283a4ad04920d4746b)), closes [#1161](https://github.com/namu112358/factory-orchestrator/issues/1161)

## [0.20.0](https://github.com/namu112358/factory-orchestrator/compare/v0.19.0...v0.20.0) (2026-12-26)


### 足したこと

* **console:** アカウントの切り替えを、メニューの一番上に移す ([#975](https://github.com/namu112358/factory-orchestrator/issues/975)) ([b8c1956](https://github.com/namu112358/factory-orchestrator/commit/b8c195680176a9488bc63b1eac2bb4b166daaf5c))
* **console:** 見立てのラベルを GitHub に付けるかを、管理画面から切り替えられるようにする ([#976](https://github.com/namu112358/factory-orchestrator/issues/976)) ([6168563](https://github.com/namu112358/factory-orchestrator/commit/616856313c6552497892c87b70a727257b476762))
* **director:** 必須のチェックが付かない PR を、間隔を延ばしながら動かし直し続ける ([#980](https://github.com/namu112358/factory-orchestrator/issues/980)) ([5ae8dc0](https://github.com/namu112358/factory-orchestrator/commit/5ae8dc0f0119616117e2b14216d0692ee39a9827))


### 直したこと

* **ingest:** 台帳に、費用の記録が無い回の数を出す ([#979](https://github.com/namu112358/factory-orchestrator/issues/979)) ([6614b73](https://github.com/namu112358/factory-orchestrator/commit/6614b73156b585e733a41533736287250ee9ec7e))

## [0.19.0](https://github.com/namu112358/factory-orchestrator/compare/v0.18.0...v0.19.0) (2026-12-26)


### 足したこと

* **console:** どの Issue がどこで止まり、なぜ自動に回らないかを出す ([#950](https://github.com/namu112358/factory-orchestrator/issues/950)) ([c84d0e0](https://github.com/namu112358/factory-orchestrator/commit/c84d0e0147e2c874349f9e984ed9bd968ec656bc))
* **console:** 管理画面を shadcn/ui のダッシュボードの見た目にする ([#955](https://github.com/namu112358/factory-orchestrator/issues/955)) ([ed39ae0](https://github.com/namu112358/factory-orchestrator/commit/ed39ae0363fd186e1222537e4c6ff9ef1d788bf1))
* **console:** 管理画面を TanStack Start と shadcn/ui で作り直す ([#918](https://github.com/namu112358/factory-orchestrator/issues/918)) ([de9a23c](https://github.com/namu112358/factory-orchestrator/commit/de9a23c4218eef677ff65457235b1c7df0c5fc79))
* **console:** 見本のデータで動く管理画面を足す ([#951](https://github.com/namu112358/factory-orchestrator/issues/951)) ([27ccb0a](https://github.com/namu112358/factory-orchestrator/commit/27ccb0aca45ccc6e57849ea69c611aa980c626b8))
* **director:** リファインメントの見立てを /done で受け、指揮がラベルに書いて確定する ([#907](https://github.com/namu112358/factory-orchestrator/issues/907)) ([33b2576](https://github.com/namu112358/factory-orchestrator/commit/33b25762f9f9c4aa79678c6a2915df46d8850f25))
* **director:** 人が next:refine で整え直しを頼んだら、見立ての確定を解く ([#920](https://github.com/namu112358/factory-orchestrator/issues/920)) ([dd7bb51](https://github.com/namu112358/factory-orchestrator/commit/dd7bb513798a28077281135928fdbfa60f8d9a0b))
* **director:** 門のチェックが付かないまま止まった係の PR に土台の取り込みを頼む ([#889](https://github.com/namu112358/factory-orchestrator/issues/889)) ([a17f34e](https://github.com/namu112358/factory-orchestrator/commit/a17f34ea4c163d7b41c157f2f22c3b8a71258e7a))
* **dispatch:** Issue の見立てのラベルを Claude API で付ける ([#919](https://github.com/namu112358/factory-orchestrator/issues/919)) ([8597031](https://github.com/namu112358/factory-orchestrator/commit/85970314de3285c1087810da32c47effaf7ec826))
* **dispatch:** 人と進めるセッションの PR も bot の名前で作り、費用を PR に結ぶ ([#953](https://github.com/namu112358/factory-orchestrator/issues/953)) ([025fa3d](https://github.com/namu112358/factory-orchestrator/commit/025fa3d36c5243b5cdf24bd80798c19ce489a6b5))
* **dispatch:** 別の AI が変更前と変更後を動かして、PR に証拠を付ける ([#967](https://github.com/namu112358/factory-orchestrator/issues/967)) ([c943fb6](https://github.com/namu112358/factory-orchestrator/commit/c943fb61908d3160c8bf9f19ebf163e431e92a80))
* **dispatch:** 大きい Issue を分ける案を出し、人が認めたら子の Issue を作る ([#917](https://github.com/namu112358/factory-orchestrator/issues/917)) ([3be288b](https://github.com/namu112358/factory-orchestrator/commit/3be288b34a23e4b0067e36f230da0dd1f108ecd8))
* **dispatch:** 自動の回の PR にも、画像の証拠を Artifacts のタブに置く ([#941](https://github.com/namu112358/factory-orchestrator/issues/941)) ([3e4b4bd](https://github.com/namu112358/factory-orchestrator/commit/3e4b4bd7d9855477de00f48c8cac90ea53a02271))
* **ingest:** PR ごとの費用・直しの回数・マージの後を並べる台帳を足す ([#965](https://github.com/namu112358/factory-orchestrator/issues/965)) ([80c72bd](https://github.com/namu112358/factory-orchestrator/commit/80c72bda94a61f1cc8698cff36dad43a8583459d))
* **ingest:** push の前に手元で突き返された記録を、D1 に写して PR をまたいで数えられるようにする ([#899](https://github.com/namu112358/factory-orchestrator/issues/899)) ([a35373e](https://github.com/namu112358/factory-orchestrator/commit/a35373e51350e40724135adfe88f4f5a9b5b13e5))
* **ingest:** マージした PR が、戻された・直しを生んだことを D1 に残す ([#944](https://github.com/namu112358/factory-orchestrator/issues/944)) ([e6dff6a](https://github.com/namu112358/factory-orchestrator/commit/e6dff6a38a4991d6a08cca27d4d825a7d7afc446))
* **repository:** マージの列の読み方を 1 か所に集め、「使わない」を選べるようにする ([#943](https://github.com/namu112358/factory-orchestrator/issues/943)) ([93e5dff](https://github.com/namu112358/factory-orchestrator/commit/93e5dff00d9e2db664a0bfc584b5cb867fc88472))
* **repository:** レビューの合否のチェックを、リポジトリごとの設定にする ([#932](https://github.com/namu112358/factory-orchestrator/issues/932)) ([4090dfd](https://github.com/namu112358/factory-orchestrator/commit/4090dfd3d29a1002efe13ccd01beed3a870117fc))


### 直したこと

* **console:** 台帳の綴りの大文字・小文字が違っても、今の状況の控えを見つける ([#956](https://github.com/namu112358/factory-orchestrator/issues/956)) ([e197b11](https://github.com/namu112358/factory-orchestrator/commit/e197b11ef01e1f9b2f8e04f1f4a8e24c6c326994))
* **console:** 管理画面に出すリポジトリを、本人が GitHub で見られるものだけに絞る ([#915](https://github.com/namu112358/factory-orchestrator/issues/915)) ([886bd6b](https://github.com/namu112358/factory-orchestrator/commit/886bd6bbf7bb7591bccca9a2f45d692f9ef32e05)), closes [#896](https://github.com/namu112358/factory-orchestrator/issues/896)
* **dispatch:** レビューを飛ばした回でも、動かして確かめる ([#970](https://github.com/namu112358/factory-orchestrator/issues/970)) ([95fc88a](https://github.com/namu112358/factory-orchestrator/commit/95fc88afca152c359d2891816bf1c7b1bbafb3cc))
* **dispatch:** 分割で作った子の Issue を、Claude API でのラベル付けから外す ([#926](https://github.com/namu112358/factory-orchestrator/issues/926)) ([64497eb](https://github.com/namu112358/factory-orchestrator/commit/64497ebb480a1b2bf778a202d20b65474cf48be6))
* **hooks:** プロジェクトのスレッドでも、settings.json のフックをすべて動かす ([#940](https://github.com/namu112358/factory-orchestrator/issues/940)) ([5aaaf3a](https://github.com/namu112358/factory-orchestrator/commit/5aaaf3ab25efa3779f66f0f2767b1bcfa6cc08cc))
* **hooks:** プロジェクトのスレッドでも、レビュー役の合格を記録する ([#927](https://github.com/namu112358/factory-orchestrator/issues/927)) ([d0337ef](https://github.com/namu112358/factory-orchestrator/commit/d0337ef184d72c6cef231959a2daf67b7cb88e28))

## [0.18.0](https://github.com/namu112358/factory-orchestrator/compare/v0.17.0...v0.18.0) (2026-12-25)


### 足したこと

* **console:** リポジトリの動かし方を、管理画面から切り替える ([#905](https://github.com/namu112358/factory-orchestrator/issues/905)) ([84e2b6e](https://github.com/namu112358/factory-orchestrator/commit/84e2b6e205bcfb9f0d15d628bc8903bbcf38f69b))
* **console:** 口を登録する API を、管理画面の Worker に作る ([#895](https://github.com/namu112358/factory-orchestrator/issues/895)) ([b7bf4cd](https://github.com/namu112358/factory-orchestrator/commit/b7bf4cdec320b166d856bf1f9087d62a9b639388))
* **console:** 口を登録する画面と、管理画面の Worker の配りを作る ([#904](https://github.com/namu112358/factory-orchestrator/issues/904)) ([994f196](https://github.com/namu112358/factory-orchestrator/commit/994f1965012e53d603f23bb669b0bdb3bd616c8d))
* **console:** 管理画面から、GitHub App を App Manifest で作れるようにする ([#909](https://github.com/namu112358/factory-orchestrator/issues/909)) ([edde9a9](https://github.com/namu112358/factory-orchestrator/commit/edde9a9c696dda573206b8f1d7f630ba4334afe9))
* **director:** 外の人が書いた Issue を、自動のリファインメントで拾わない ([#794](https://github.com/namu112358/factory-orchestrator/issues/794)) ([1b48cb1](https://github.com/namu112358/factory-orchestrator/commit/1b48cb13958fb663062ded7aeb4ed45bdcf5443a))
* **director:** 実装しない種類（Epic・Spike・Kaizen）に、合図があってもリファインメントと実装を起動しない ([#812](https://github.com/namu112358/factory-orchestrator/issues/812)) ([981cdb3](https://github.com/namu112358/factory-orchestrator/commit/981cdb37dfba8b3aaa579ec3d6894e6cd537a8b3))
* **director:** 枝の形に合わない人の PR が閉じる言葉で指す Issue の実装を起動しない ([#872](https://github.com/namu112358/factory-orchestrator/issues/872)) ([3289b55](https://github.com/namu112358/factory-orchestrator/commit/3289b55d1e3b88217b91c7e43331c18bab5e9838))
* **dispatch:** 係の PR に担当者を付け、危険度の高い PR は実装した人にレビューを頼む ([#813](https://github.com/namu112358/factory-orchestrator/issues/813)) ([ca5c5d1](https://github.com/namu112358/factory-orchestrator/commit/ca5c5d15325c9df75e22dcdfca459ecc1fa84404))
* **dispatch:** 起動の口を、D1 に暗号で登録できるようにする ([#892](https://github.com/namu112358/factory-orchestrator/issues/892)) ([c46a70c](https://github.com/namu112358/factory-orchestrator/commit/c46a70c02016e05e8898c2d7b37eac67c6b8f052))
* **dispatch:** 起動の文にリポジトリを入れ、Routine の環境を Worker ごとに 1 つで済ませる ([#887](https://github.com/namu112358/factory-orchestrator/issues/887)) ([a1f66ce](https://github.com/namu112358/factory-orchestrator/commit/a1f66cea01daef0025ab17ed341df6cb25f6cee0))
* **hooks:** 知らせのフック（notify.mjs）を settings.json に足す ([#869](https://github.com/namu112358/factory-orchestrator/issues/869)) ([f1393c0](https://github.com/namu112358/factory-orchestrator/commit/f1393c0e2bb2876ead524844d57182f73b4a52e3))
* **release:** CODEOWNERS に当たる係の PR は持ち主の Approve を待つ ([#873](https://github.com/namu112358/factory-orchestrator/issues/873)) ([1883abe](https://github.com/namu112358/factory-orchestrator/commit/1883abe450654e1733da0ce14c5cfaa4b3b30e3a))
* **release:** push の前にレビュー役の合格を求め、手元で突き返された記録を PR に残す ([#874](https://github.com/namu112358/factory-orchestrator/issues/874)) ([9f7a550](https://github.com/namu112358/factory-orchestrator/commit/9f7a550b455e0d4603f19f61440ca1d413277f3e))


### 直したこと

* **github:** 籍を非公開にした内の人の答えのコメントを、書き込みの権限で確かめて数える ([#788](https://github.com/namu112358/factory-orchestrator/issues/788)) ([e5df71f](https://github.com/namu112358/factory-orchestrator/commit/e5df71f3563edb9514e32403af3c1f791228bd1f))
* **release:** Aikido を、マージの必須のチェックから外す ([#897](https://github.com/namu112358/factory-orchestrator/issues/897)) ([b61e4b8](https://github.com/namu112358/factory-orchestrator/commit/b61e4b85c5d61e48ac1018b3189389595a530610))
* **release:** CodeQL を、マージの必須のチェックから外す ([#877](https://github.com/namu112358/factory-orchestrator/issues/877)) ([e87f2b5](https://github.com/namu112358/factory-orchestrator/commit/e87f2b537c626ab80ecd2d77ef9bb2931805dc65))

## [0.17.0](https://github.com/namu112358/factory-orchestrator/compare/v0.16.0...v0.17.0) (2026-12-22)


### 足したこと

* **dispatch:** GitHub App が 1 つあれば、係の PR もその App で作る ([#844](https://github.com/namu112358/factory-orchestrator/issues/844)) ([dfd2a95](https://github.com/namu112358/factory-orchestrator/commit/dfd2a9555355e7bb7ffb7832292fd2779a95f141))
* **ingest:** 環境の値のリポジトリを置かなくても、GitHub App を入れたリポジトリで動く ([#840](https://github.com/namu112358/factory-orchestrator/issues/840)) ([0a65c75](https://github.com/namu112358/factory-orchestrator/commit/0a65c753ae3a6ecc824c1c2d4da9675a442cf987))

## [0.16.0](https://github.com/namu112358/factory-orchestrator/compare/v0.15.0...v0.16.0) (2026-12-21)


### 足したこと

* **director:** 空から始まる指揮が、D1 にある回の番号の上から数える ([#826](https://github.com/namu112358/factory-orchestrator/issues/826)) ([49c625b](https://github.com/namu112358/factory-orchestrator/commit/49c625bf4b7162dc1a307b704e97da7d442d28be)), closes [#818](https://github.com/namu112358/factory-orchestrator/issues/818)
* **dispatch:** /claim と /owner を、起動ごとの使い捨ての札で確かめる ([#793](https://github.com/namu112358/factory-orchestrator/issues/793)) ([49bf0b1](https://github.com/namu112358/factory-orchestrator/commit/49bf0b1eb9311b64a60af9ae45c10f4d232c54a8))
* **dispatch:** 起動の口を、口の値の repository でリポジトリごとに分ける ([#828](https://github.com/namu112358/factory-orchestrator/issues/828)) ([8af4c1f](https://github.com/namu112358/factory-orchestrator/commit/8af4c1f64a7f71fffc10f36346d4b21479c48f5a))
* **dispatch:** 閉じた親の Issue に開いた子ができたら、係が閉じた親を開け直す ([#789](https://github.com/namu112358/factory-orchestrator/issues/789)) ([75153e8](https://github.com/namu112358/factory-orchestrator/commit/75153e8c679d508e3ae1c48c76ffb8c52ab64a15))
* **ingest:** GitHub App のインストールの出来事で、台帳にリポジトリを足し、ラベルを作る ([#831](https://github.com/namu112358/factory-orchestrator/issues/831)) ([b3a73bc](https://github.com/namu112358/factory-orchestrator/commit/b3a73bce3bdf08ec51a19591d205ea3be17fc155))
* **ingest:** 受け口が出来事ごとにリポジトリを決める（Webhook の本文・パスの頭） ([#816](https://github.com/namu112358/factory-orchestrator/issues/816)) ([6516717](https://github.com/namu112358/factory-orchestrator/commit/6516717dc770718296d4809c5985859055369f7a))
* **reconcile:** GitHub App で受ける Worker でも、落とした配達を数える ([#837](https://github.com/namu112358/factory-orchestrator/issues/837)) ([31cf6ca](https://github.com/namu112358/factory-orchestrator/commit/31cf6caafd16a744caea172ff83ff52c106c6800)), closes [#835](https://github.com/namu112358/factory-orchestrator/issues/835)
* **reconcile:** 毎時の仕事を、係が見るリポジトリごとに回す ([#822](https://github.com/namu112358/factory-orchestrator/issues/822)) ([48e768b](https://github.com/namu112358/factory-orchestrator/commit/48e768bfc94407fa701d15adb1225f699dc79b8f))
* **repository:** 係が見るリポジトリの台帳を D1 に持ち、リポジトリごとの設定を置く ([#807](https://github.com/namu112358/factory-orchestrator/issues/807)) ([2ea6f6d](https://github.com/namu112358/factory-orchestrator/commit/2ea6f6dff3751664b7c632930609ec6fd33b7fa0))
* **slack:** 相談のボタンを、知らせに入れたリポジトリの指揮と GitHub で確かめる ([#820](https://github.com/namu112358/factory-orchestrator/issues/820)) ([d810d98](https://github.com/namu112358/factory-orchestrator/commit/d810d987b9ea5395d0e67bf02fc3f3c3455b96b1))

## [0.15.0](https://github.com/namu112358/factory-orchestrator/compare/v0.14.0...v0.15.0) (2026-12-21)


### 足したこと

* **director:** 前提の Issue（Blocked by）が開いている間は着手しない ([#767](https://github.com/namu112358/factory-orchestrator/issues/767)) ([fb39979](https://github.com/namu112358/factory-orchestrator/commit/fb399799cac83c5baa233169ade029a5f0ed673c))
* **director:** 直しが上限に達したら、人の番の前に AI の見直しを挟む ([#765](https://github.com/namu112358/factory-orchestrator/issues/765)) ([a46bcc4](https://github.com/namu112358/factory-orchestrator/commit/a46bcc48bbcd20140b63c87ad69a07df5eeb130f))
* **director:** 触るファイルが重なる仕事が動いている間は、実装に着手しない ([#766](https://github.com/namu112358/factory-orchestrator/issues/766)) ([4f2f2dd](https://github.com/namu112358/factory-orchestrator/commit/4f2f2dd1ffc0a1f5e3ef7f48d48e25165960acd7))
* **dispatch:** 配り直さずに係を止める止め札（DIRECTOR_MODE=paused）を足す ([#787](https://github.com/namu112358/factory-orchestrator/issues/787)) ([837a1d4](https://github.com/namu112358/factory-orchestrator/commit/837a1d4a2200a171af6e77d5cc977e142d014bd1))


### 直したこと

* **dispatch:** 係の PR の作者の名前を、実際の App の bot の名前に合わせる ([#796](https://github.com/namu112358/factory-orchestrator/issues/796)) ([dea1f3f](https://github.com/namu112358/factory-orchestrator/commit/dea1f3f8210124396a67590d6c58c3a9b25d7d06)), closes [#746](https://github.com/namu112358/factory-orchestrator/issues/746)

## [0.14.0](https://github.com/namu112358/factory-orchestrator/compare/v0.13.0...v0.14.0) (2026-12-21)


### 足したこと

* **dispatch:** 個人の書くトークン無しで配れるようにし、PR を作る App を 1 つにまとめられるようにする ([#774](https://github.com/namu112358/factory-orchestrator/issues/774)) ([8f739c4](https://github.com/namu112358/factory-orchestrator/commit/8f739c46ccea6602e0921cfefc127993a4309649))
* **dispatch:** 子の Issue がすべて閉じたら親の Issue を閉じる ([#775](https://github.com/namu112358/factory-orchestrator/issues/775)) ([121f616](https://github.com/namu112358/factory-orchestrator/commit/121f616c076ff72759d77a84feba246c0884233e)), closes [#771](https://github.com/namu112358/factory-orchestrator/issues/771)


### 直したこと

* **telemetry:** ダッシュボードの道具が wrangler に渡す D1 の名前を、流す先にある D1 の一覧から選ぶ（Sonar S8705） ([#744](https://github.com/namu112358/factory-orchestrator/issues/744)) ([f4db335](https://github.com/namu112358/factory-orchestrator/commit/f4db33542a7f7e7fe69b4f07619282c2c6c67b1e))

## [0.13.0](https://github.com/namu112358/factory-orchestrator/compare/v0.12.0...v0.13.0) (2026-12-21)


### 足したこと

* **dispatch:** 係の書き込みを GitHub App のインストールのトークンにする ([#761](https://github.com/namu112358/factory-orchestrator/issues/761)) ([faf2a8e](https://github.com/namu112358/factory-orchestrator/commit/faf2a8e680f6488d16ba752b3473260c3a44e755))
* **telemetry:** Fallow Cloud に、Worker の誤りとルートの数を送る ([#750](https://github.com/namu112358/factory-orchestrator/issues/750)) ([2ec093f](https://github.com/namu112358/factory-orchestrator/commit/2ec093f6ee377db70823f046f2272c2860728e33))
* **telemetry:** Fallow Cloud に、束ねた Worker に入った npm パッケージを送る ([#757](https://github.com/namu112358/factory-orchestrator/issues/757)) ([83ee8c0](https://github.com/namu112358/factory-orchestrator/commit/83ee8c01af86acbea49f0aa9fb65b2d644bae926))
* **telemetry:** Fallow Cloud に、関数ごとの時間を送る ([#759](https://github.com/namu112358/factory-orchestrator/issues/759)) ([1dc2599](https://github.com/namu112358/factory-orchestrator/commit/1dc259919a76452374e9413c003cdec7f4de36c8))


### 直したこと

* **d1:** 書く行数の見積もりの道具が、今のディレクトリの外を読まない（Sonar S8707） ([#732](https://github.com/namu112358/factory-orchestrator/issues/732)) ([8a097bf](https://github.com/namu112358/factory-orchestrator/commit/8a097bf9a8177ac000f3dca64d61689fc26a4af7))
* **deploy:** 書く先のパスを、確かめてからシンボリックリンクかを見る（Sonar S8707） ([#731](https://github.com/namu112358/factory-orchestrator/issues/731)) ([a085c5f](https://github.com/namu112358/factory-orchestrator/commit/a085c5f47a03db0d6acb5a668bca3cc640295e45))
* **github:** 書き直された main の CI の Issue を見つけ、重ねて作らない ([#730](https://github.com/namu112358/factory-orchestrator/issues/730)) ([facda62](https://github.com/namu112358/factory-orchestrator/commit/facda62ba042ee2149bd3db92378bc737061be24))
* **telemetry:** ダッシュボードの道具が wrangler に渡す値を、引数と読まれない形にする（Sonar S8705） ([#736](https://github.com/namu112358/factory-orchestrator/issues/736)) ([7e087b1](https://github.com/namu112358/factory-orchestrator/commit/7e087b1918cd95f513c1c3dcd0adf5d2560c66ac))
* **telemetry:** ダッシュボードの道具が、今のディレクトリの外に書かない（Sonar S8707） ([#735](https://github.com/namu112358/factory-orchestrator/issues/735)) ([9446307](https://github.com/namu112358/factory-orchestrator/commit/94463078eee96eb52f62015544b5115dd75bd6c9))

## [0.12.0](https://github.com/namu112358/factory-orchestrator/compare/v0.11.0...v0.12.0) (2026-12-21)


### 足したこと

* **telemetry:** Fallow Cloud に実行時カバレッジを送る ([#709](https://github.com/namu112358/factory-orchestrator/issues/709)) ([39928a9](https://github.com/namu112358/factory-orchestrator/commit/39928a97d6039bb3d546b845c0ef98810b9e0957))


### 直したこと

* **deploy:** タグ付けの道具が今のディレクトリの外の設定を読まない（Sonar S8707） ([#676](https://github.com/namu112358/factory-orchestrator/issues/676)) ([3807197](https://github.com/namu112358/factory-orchestrator/commit/3807197ce09766fec8510c5016ca5caea08ab8d6))
* **deploy:** 配りの道具が、引数のパスとコマンドに渡す名前を使う前に確かめる ([#683](https://github.com/namu112358/factory-orchestrator/issues/683)) ([73f08ac](https://github.com/namu112358/factory-orchestrator/commit/73f08ac6f6c50b6360ac98e42e273bd1ac7554ae))

## [0.11.0](https://github.com/namu112358/factory-orchestrator/compare/v0.10.0...v0.11.0) (2026-12-21)


### 足したこと

* **deploy:** 配った物に Cloudflare のタグ（managed-by・target-repository）を付ける ([#607](https://github.com/namu112358/factory-orchestrator/issues/607)) ([7439058](https://github.com/namu112358/factory-orchestrator/commit/74390583df69d245d9ccdab43c226b1292236bac))
* **director:** 人待ちを、人のコメントで再開する ([#627](https://github.com/namu112358/factory-orchestrator/issues/627)) ([d032b90](https://github.com/namu112358/factory-orchestrator/commit/d032b904ade13e96c0d20925835c6cb67eaeab77))
* **dispatch:** 係の PR を指揮の GitHub App が作れるようにする ([#657](https://github.com/namu112358/factory-orchestrator/issues/657)) ([5f1f577](https://github.com/namu112358/factory-orchestrator/commit/5f1f577925d0ccc7d9cff49016d767b56ec49d5b))
* **github:** GitHub を読むトークンに、GitHub App のインストールのトークンを使えるようにする ([#631](https://github.com/namu112358/factory-orchestrator/issues/631)) ([1d21f48](https://github.com/namu112358/factory-orchestrator/commit/1d21f48d71ac0d75936d644497a2b4b4baceccb6))
* **hooks:** push の前に typecheck・format:check・lint をフックで流す ([#660](https://github.com/namu112358/factory-orchestrator/issues/660)) ([25c547b](https://github.com/namu112358/factory-orchestrator/commit/25c547bd240bfa28625e1e0c6fe05a36f73e02ff))
* **reconcile:** main の CI の失敗を priority:p1 の Issue にする ([#620](https://github.com/namu112358/factory-orchestrator/issues/620)) ([b5ee9fb](https://github.com/namu112358/factory-orchestrator/commit/b5ee9fb9c2431aacbc860ca872da589dc7bace36)), closes [#617](https://github.com/namu112358/factory-orchestrator/issues/617)
* **release:** Aikido の PR の検査を main の必須チェックに足す ([#649](https://github.com/namu112358/factory-orchestrator/issues/649)) ([64570e3](https://github.com/namu112358/factory-orchestrator/commit/64570e30f30a192cdca76db76acc110f2948a482))
* **release:** CI・SonarQube Cloud・Socket を main の必須チェックにする（Mergify の merge_protections と係の判定） ([#639](https://github.com/namu112358/factory-orchestrator/issues/639)) ([edc4dc6](https://github.com/namu112358/factory-orchestrator/commit/edc4dc6b5b48b1832f98431b7719848245f26f73))
* **release:** CodeQL を main の必須チェックに足す ([#642](https://github.com/namu112358/factory-orchestrator/issues/642)) ([53e29d4](https://github.com/namu112358/factory-orchestrator/commit/53e29d4e56f2ef08deedc26a14171db2f5979137))
* **release:** Mergify が自動でマージする PR の作者を係の bot だけにする ([#665](https://github.com/namu112358/factory-orchestrator/issues/665)) ([13fa782](https://github.com/namu112358/factory-orchestrator/commit/13fa78253bb75f2be4705e51d0a2589e189c8538))
* **release:** Pullfrog が Issue に見立てのラベル（priority・risk・effort）を付ける指示を足す ([#626](https://github.com/namu112358/factory-orchestrator/issues/626)) ([7ad5a3e](https://github.com/namu112358/factory-orchestrator/commit/7ad5a3e8dca2c72957a118ede8944338bfdbbe88)), closes [#612](https://github.com/namu112358/factory-orchestrator/issues/612)
* **release:** risk の段を「戻せるか・気付けるか」で決め、CODEOWNERS を段から外す ([#630](https://github.com/namu112358/factory-orchestrator/issues/630)) ([d1b31a9](https://github.com/namu112358/factory-orchestrator/commit/d1b31a96b60148c5c2eac613c1334b2db8fb894b))
* **release:** 版の PR を持ち主の [@mergifyio](https://github.com/mergifyio) queue のコメントで Mergify がマージする ([#667](https://github.com/namu112358/factory-orchestrator/issues/667)) ([23fd54c](https://github.com/namu112358/factory-orchestrator/commit/23fd54ced7b7bbe62a629835396fc0834bd91cee))
* **release:** 門が通った PR は、ブランチを問わず Mergify が自動でマージする ([#644](https://github.com/namu112358/factory-orchestrator/issues/644)) ([17ae1a8](https://github.com/namu112358/factory-orchestrator/commit/17ae1a85d8dbebb1b999f7dcdb9ff103e9e1eefd))


### 直したこと

* **director:** 1 回のアラームで GitHub を読む回数を、外への呼び出しの上限の手前で切り上げる ([#629](https://github.com/namu112358/factory-orchestrator/issues/629)) ([d0a121b](https://github.com/namu112358/factory-orchestrator/commit/d0a121ba84e162f9659655916dee68d023306843))
* **hooks:** owner-guard が gh stack の push・submit などの書き込みも外へ送るコマンドとして見る ([#638](https://github.com/namu112358/factory-orchestrator/issues/638)) ([898f3cd](https://github.com/namu112358/factory-orchestrator/commit/898f3cd9a0d7d2c6f1ff415e37a1dedbe9283e0d))
* **jobs:** 相談で「まだ続けない」ときは、答えのコメントを書かない ([#655](https://github.com/namu112358/factory-orchestrator/issues/655)) ([aea27fe](https://github.com/namu112358/factory-orchestrator/commit/aea27fed1a6145ba5878209633c7e5da4e87d689))
* **release:** Mergify の列の試しの PR では Pullfrog の合否を求めない ([#625](https://github.com/namu112358/factory-orchestrator/issues/625)) ([259458e](https://github.com/namu112358/factory-orchestrator/commit/259458e62618306f7cc922420428c1bd33e31027))
* **release:** 列の試しの PR で CodeQL の途中の neutral に外されないよう、列にいる間は App のチェックの規則を当てない ([#650](https://github.com/namu112358/factory-orchestrator/issues/650)) ([e158355](https://github.com/namu112358/factory-orchestrator/commit/e1583551a4e2b1287e0539869fcaa41a93f10db8))

## [0.10.0](https://github.com/namu112358/factory-orchestrator/compare/v0.9.0...v0.10.0) (2026-12-18)


### 足したこと

* **deploy:** Worker の URL と D1 の値を、無ければ配りが Cloudflare から引く ([#606](https://github.com/namu112358/factory-orchestrator/issues/606)) ([d0869a2](https://github.com/namu112358/factory-orchestrator/commit/d0869a2aaf89c1d2030ca18f6bc7ab62916e7f2f))
* **deploy:** Worker の名前とキューの頭を、無ければ環境の名前にする ([#604](https://github.com/namu112358/factory-orchestrator/issues/604)) ([7d26041](https://github.com/namu112358/factory-orchestrator/commit/7d2604184fbf6cda8c304b70f2d7b611a794f28b))
* **deploy:** 既定の口と DIRECTOR_MODE を、置かなくても配れるようにする ([#605](https://github.com/namu112358/factory-orchestrator/issues/605)) ([053ed93](https://github.com/namu112358/factory-orchestrator/commit/053ed93307400d24db206abcce73a772eb253674))
* **deploy:** 空の D1 に配れるようにし、別の Cloudflare アカウントへ引っ越す手順を足す ([#598](https://github.com/namu112358/factory-orchestrator/issues/598)) ([c279ed4](https://github.com/namu112358/factory-orchestrator/commit/c279ed434ffb158aea7b7d26b94e503a08ffe6aa))
* **telemetry:** Axiom へ流す記録にリポジトリの属性 factory.repository を足す ([#596](https://github.com/namu112358/factory-orchestrator/issues/596)) ([4d0ac03](https://github.com/namu112358/factory-orchestrator/commit/4d0ac035801bf2729f7d322edd74d08b18520450))

## [0.9.0](https://github.com/namu112358/poc-routines-metrics-20261215/compare/v0.8.0...v0.9.0) (2026-12-18)


### 足したこと

* **director:** 流れのラベルを指示の next:* と表示の state:* の 2 つにまとめる ([#593](https://github.com/namu112358/poc-routines-metrics-20261215/issues/593)) ([9e8ffcf](https://github.com/namu112358/poc-routines-metrics-20261215/commit/9e8ffcfba348c808da1b4137daec8dc581f53289))

## [0.8.0](https://github.com/namu112358/poc-routines-metrics-20261215/compare/v0.7.0...v0.8.0) (2026-12-18)


### 足したこと

* **director:** 優先度を priority:p0〜p3、手間を effort:* にし、ラベルの語の被りをなくす ([#587](https://github.com/namu112358/poc-routines-metrics-20261215/issues/587)) ([e193819](https://github.com/namu112358/poc-routines-metrics-20261215/commit/e1938191370399458e237c0ae4a3e4f5bd44ffb2))
* **dispatch:** 指示文を短くし、回の進め方を /claim の答えで渡す ([#591](https://github.com/namu112358/poc-routines-metrics-20261215/issues/591)) ([f0a4ea3](https://github.com/namu112358/poc-routines-metrics-20261215/commit/f0a4ea3e6b9ee6095dcff8b3b096bf40393dc178))


### 直したこと

* **dispatch:** 回を取ったセッションの /claim の呼び直しを、取れたものとして答える ([#590](https://github.com/namu112358/poc-routines-metrics-20261215/issues/590)) ([af9780d](https://github.com/namu112358/poc-routines-metrics-20261215/commit/af9780d6c5bd355cb307a9ff488cd2a2aaec647a))

## [0.7.0](https://github.com/namu112358/poc-routines-metrics-20261215/compare/v0.6.0...v0.7.0) (2026-12-18)


### 足したこと

* **director:** PR を作った実装の回が /done を送らないとき、5 分の猶予で係が引き取る ([#545](https://github.com/namu112358/poc-routines-metrics-20261215/issues/545)) ([e57103f](https://github.com/namu112358/poc-routines-metrics-20261215/commit/e57103f49d9a5400a0f143522e6760c5ee2b480d)), closes [#541](https://github.com/namu112358/poc-routines-metrics-20261215/issues/541)
* **director:** 優先度のラベルがある Issue を自動でリファインメントの待ちに入れる ([#559](https://github.com/namu112358/poc-routines-metrics-20261215/issues/559)) ([4a7d448](https://github.com/namu112358/poc-routines-metrics-20261215/commit/4a7d4482274b326b99ce8d8ea70a346afe617c44))
* **dispatch:** 仕事の手順の文を、係が /claim の答えと相談の文で渡す ([#586](https://github.com/namu112358/poc-routines-metrics-20261215/issues/586)) ([b82826e](https://github.com/namu112358/poc-routines-metrics-20261215/commit/b82826e831d6dd7acc2daacd4ba75d30dc9b9307))
* **slack:** 「答える」「答えた・続ける」の古い押しを断り、受け口と受け手を消す ([#582](https://github.com/namu112358/poc-routines-metrics-20261215/issues/582)) ([58998c5](https://github.com/namu112358/poc-routines-metrics-20261215/commit/58998c59d57f31ec5bca7cf1415e430b0cf8db42))
* **slack:** DM に「答える」「答えた・続ける」のボタンを出さない ([#578](https://github.com/namu112358/poc-routines-metrics-20261215/issues/578)) ([6026795](https://github.com/namu112358/poc-routines-metrics-20261215/commit/602679507a36a4d80475654088704f40e8aae35d))


### 直したこと

* **slack:** DM の問いの文を Slack の書き方に直し、並びを整える ([#561](https://github.com/namu112358/poc-routines-metrics-20261215/issues/561)) ([9678f93](https://github.com/namu112358/poc-routines-metrics-20261215/commit/9678f935f63f2ef02b116fafc5094733e24d508e)), closes [#553](https://github.com/namu112358/poc-routines-metrics-20261215/issues/553)


### 速くしたこと

* **director:** 指揮の書き込みを減らす（読まないチェックを通さない・送り待ちの印を積むときに付ける） ([#585](https://github.com/namu112358/poc-routines-metrics-20261215/issues/585)) ([77fdc36](https://github.com/namu112358/poc-routines-metrics-20261215/commit/77fdc366bd95cc905770d5b3ba03d3009c5ced3b)), closes [#584](https://github.com/namu112358/poc-routines-metrics-20261215/issues/584)

## [0.6.0](https://github.com/namu112358/poc-routines-metrics-20261215/compare/v0.5.0...v0.6.0) (2026-12-18)


### 足したこと

* **director:** 列から外れたが頭の commit は合格の係の PR を、main の取り込みで列に戻す ([#471](https://github.com/namu112358/poc-routines-metrics-20261215/issues/471)) ([03daf9b](https://github.com/namu112358/poc-routines-metrics-20261215/commit/03daf9b6fa8b86c123f0834d27970aa89b2b5e1c)), closes [#460](https://github.com/namu112358/poc-routines-metrics-20261215/issues/460)
* **slack:** 「答える」を送ったら、そのまま needs:answer を外して続けさせる ([#503](https://github.com/namu112358/poc-routines-metrics-20261215/issues/503)) ([abb2732](https://github.com/namu112358/poc-routines-metrics-20261215/commit/abb27322ce83936743fc8a605fcc11e1a9ff97e3)), closes [#501](https://github.com/namu112358/poc-routines-metrics-20261215/issues/501)
* **slack:** DM の Issue の番号をリンクにする ([#531](https://github.com/namu112358/poc-routines-metrics-20261215/issues/531)) ([a04cc28](https://github.com/namu112358/poc-routines-metrics-20261215/commit/a04cc28a00d3ffe77e07ceb8bff05fefb3e37bc8)), closes [#525](https://github.com/namu112358/poc-routines-metrics-20261215/issues/525)
* **slack:** 答え待ちの DM に「相談の文を出す」のボタンを足す ([#535](https://github.com/namu112358/poc-routines-metrics-20261215/issues/535)) ([b6f27fe](https://github.com/namu112358/poc-routines-metrics-20261215/commit/b6f27fe5ab4ca52813848454b2ebbdddb135be51)), closes [#527](https://github.com/namu112358/poc-routines-metrics-20261215/issues/527)
* **telemetry:** Axiom へは、キューを通さず受け口から直に送る ([#511](https://github.com/namu112358/poc-routines-metrics-20261215/issues/511)) ([26a4b8e](https://github.com/namu112358/poc-routines-metrics-20261215/commit/26a4b8e9c80b34b6e771580525956d510c4b7516)), closes [#500](https://github.com/namu112358/poc-routines-metrics-20261215/issues/500)

## [0.5.0](https://github.com/namu112358/poc-routines-metrics-20261215/compare/v0.4.0...v0.5.0) (2026-12-17)


### 足したこと

* **slack:** DM の「答える」で入力欄を開き、答えを Issue のコメントにする ([#444](https://github.com/namu112358/poc-routines-metrics-20261215/issues/444)) ([1eee374](https://github.com/namu112358/poc-routines-metrics-20261215/commit/1eee37429565db96e1fb4cb442c3bda2d0fc6260))
* **slack:** Slack の受け口を足し、DM の「答えた・続ける」のボタンで needs:* を外す ([#440](https://github.com/namu112358/poc-routines-metrics-20261215/issues/440)) ([c836e2b](https://github.com/namu112358/poc-routines-metrics-20261215/commit/c836e2b7d8530f55b248131961d3cfc04d8379c3))
* **slack:** 人の番の DM の channel と ts を残し、押しの鍵の表を作る ([#434](https://github.com/namu112358/poc-routines-metrics-20261215/issues/434)) ([b54a495](https://github.com/namu112358/poc-routines-metrics-20261215/commit/b54a49533e3bc6d2efcc236f8d308d3ac688f5a1))
* **slack:** 答え待ちの人の番の DM に、問いのコメントの文を出す ([#418](https://github.com/namu112358/poc-routines-metrics-20261215/issues/418)) ([b6e33e7](https://github.com/namu112358/poc-routines-metrics-20261215/commit/b6e33e7ec7faed8289a02971521a4d827e35a345)), closes [#403](https://github.com/namu112358/poc-routines-metrics-20261215/issues/403)

## [0.4.0](https://github.com/namu112358/poc-routines-metrics-20261215/compare/v0.3.0...v0.4.0) (2026-12-17)


### 足したこと

* **deploy:** Worker のログとトレースを Cloudflare に残す ([#419](https://github.com/namu112358/poc-routines-metrics-20261215/issues/419)) ([346350a](https://github.com/namu112358/poc-routines-metrics-20261215/commit/346350a4d497359d94aed8a0d974807006c78205))

## [0.3.0](https://github.com/namu112358/poc-routines-metrics-20261215/compare/v0.2.0...v0.3.0) (2026-12-17)


### 足したこと

* **release:** Release の本文に機能の絵文字を付け、種類を型で出し、PR のリンクを PR の URL にする ([#408](https://github.com/namu112358/poc-routines-metrics-20261215/issues/408)) ([cd11596](https://github.com/namu112358/poc-routines-metrics-20261215/commit/cd11596e73a376c3c938a937e0787bec0423b2a6)), closes [#406](https://github.com/namu112358/poc-routines-metrics-20261215/issues/406)
* **slack:** 人の番の DM を Block Kit にし、Issue と PR をリンクのボタンにする ([#407](https://github.com/namu112358/poc-routines-metrics-20261215/issues/407)) ([627a00d](https://github.com/namu112358/poc-routines-metrics-20261215/commit/627a00da8b335dd96fb41c5972db7770c46065af)), closes [#402](https://github.com/namu112358/poc-routines-metrics-20261215/issues/402)


### 直したこと

* **release:** release-please の行の末尾の closes を読み、閉じた Issue を Issue の列に出す ([#413](https://github.com/namu112358/poc-routines-metrics-20261215/issues/413)) ([e35111b](https://github.com/namu112358/poc-routines-metrics-20261215/commit/e35111bff5f58d92168141ea0e6a4003d0b9fea1)), closes [#406](https://github.com/namu112358/poc-routines-metrics-20261215/issues/406)

## [0.2.0](https://github.com/namu112358/poc-routines-metrics-20261215/compare/v0.1.0...v0.2.0) (2026-12-17)


### 足したこと

* release-please を入れ、版（Release）を作ったときに配る ([#378](https://github.com/namu112358/poc-routines-metrics-20261215/issues/378)) ([545f643](https://github.com/namu112358/poc-routines-metrics-20261215/commit/545f6438af2cb22ee7495326d9e43f32a0d6c37f))
* **release:** release ノートを機能ごとに括る ([#392](https://github.com/namu112358/poc-routines-metrics-20261215/issues/392)) ([97b31e9](https://github.com/namu112358/poc-routines-metrics-20261215/commit/97b31e9981e87c8529c6424e7b7039ae7b9a7521))


### 直したこと

* Mergify の列の試しの PR では題の検査を飛ばす ([#386](https://github.com/namu112358/poc-routines-metrics-20261215/issues/386)) ([ab4e888](https://github.com/namu112358/poc-routines-metrics-20261215/commit/ab4e8881ad3ae72fe74cb78cf487b70094033335))
