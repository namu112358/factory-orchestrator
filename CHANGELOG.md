# Changelog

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
