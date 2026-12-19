# Changelog

## [0.11.0](https://github.com/namu112358/factory-orchestrator/compare/v0.10.0...v0.11.0) (2026-12-19)


### 足したこと

* **deploy:** 配った物に Cloudflare のタグ（managed-by・target-repository）を付ける ([#607](https://github.com/namu112358/factory-orchestrator/issues/607)) ([7439058](https://github.com/namu112358/factory-orchestrator/commit/74390583df69d245d9ccdab43c226b1292236bac))
* **reconcile:** main の CI の失敗を priority:p1 の Issue にする ([#620](https://github.com/namu112358/factory-orchestrator/issues/620)) ([b5ee9fb](https://github.com/namu112358/factory-orchestrator/commit/b5ee9fb9c2431aacbc860ca872da589dc7bace36)), closes [#617](https://github.com/namu112358/factory-orchestrator/issues/617)
* **release:** Pullfrog が Issue に見立てのラベル（priority・risk・effort）を付ける指示を足す ([#626](https://github.com/namu112358/factory-orchestrator/issues/626)) ([7ad5a3e](https://github.com/namu112358/factory-orchestrator/commit/7ad5a3e8dca2c72957a118ede8944338bfdbbe88)), closes [#612](https://github.com/namu112358/factory-orchestrator/issues/612)
* **release:** risk の段を「戻せるか・気付けるか」で決め、CODEOWNERS を段から外す ([#630](https://github.com/namu112358/factory-orchestrator/issues/630)) ([d1b31a9](https://github.com/namu112358/factory-orchestrator/commit/d1b31a96b60148c5c2eac613c1334b2db8fb894b))


### 直したこと

* **director:** 1 回のアラームで GitHub を読む回数を、外への呼び出しの上限の手前で切り上げる ([#629](https://github.com/namu112358/factory-orchestrator/issues/629)) ([d0a121b](https://github.com/namu112358/factory-orchestrator/commit/d0a121ba84e162f9659655916dee68d023306843))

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
