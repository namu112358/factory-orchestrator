# Changelog

## [0.21.0](https://github.com/namu112358/factory-orchestrator/compare/v0.20.0...v0.21.0) (2026-12-26)


### 足したこと

* **console:** PR ごとの費用と、マージの後の結果を見る画面を足す ([#1004](https://github.com/namu112358/factory-orchestrator/issues/1004)) ([957c9cd](https://github.com/namu112358/factory-orchestrator/commit/957c9cd109563f72e648033feff34346abc4b76e))
* **console:** 推奨するツールが動いているかを、リポジトリごとに出す ([#987](https://github.com/namu112358/factory-orchestrator/issues/987)) ([9731870](https://github.com/namu112358/factory-orchestrator/commit/97318703a08de7da9ff2cb77504902cd88ede17a))
* **dispatch:** 画面の動きがある変更に、動く証拠を付ける ([#988](https://github.com/namu112358/factory-orchestrator/issues/988)) ([b5ca50c](https://github.com/namu112358/factory-orchestrator/commit/b5ca50c7b41980c17033851a1b8c9c0d9b76d890))


### 直したこと

* **console:** 動かし方を切り替えてすぐほかの画面に戻っても、切り替えた後の姿を出す ([#997](https://github.com/namu112358/factory-orchestrator/issues/997)) ([f3c0060](https://github.com/namu112358/factory-orchestrator/commit/f3c006073b41db16f742e04ab487ebdc122c6db7))
* **director:** 整えの回が付けた next:human が残っていても、next:refine だけで整え直す ([#999](https://github.com/namu112358/factory-orchestrator/issues/999)) ([9ca8dbc](https://github.com/namu112358/factory-orchestrator/commit/9ca8dbcc313cb441fe3706d5eb2064cac1b0ba8c))
* **dispatch:** 人の PR を Issue のブランチから作れるようにし、AI が進めている間だけ断る ([#973](https://github.com/namu112358/factory-orchestrator/issues/973)) ([803ecb3](https://github.com/namu112358/factory-orchestrator/commit/803ecb38a7a455f414a859584b4dd7394e72b998))
* **reconcile:** 毎時の仕事で、別の Worker が受け持つリポジトリを回さない ([#1008](https://github.com/namu112358/factory-orchestrator/issues/1008)) ([6ba4408](https://github.com/namu112358/factory-orchestrator/commit/6ba440861b8d411dc1b3bf8d4d039eab185bb11f))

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
