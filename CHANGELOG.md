# Changelog

## [0.3.52](https://github.com/blaxel-ai/sdk-typescript/compare/v0.3.51...v0.3.52) (2026-12-30)


### Bug Fixes

* **image:** create the build temp folder with mkdtemp ([#575](https://github.com/blaxel-ai/sdk-typescript/issues/575)) ([80aa2b4](https://github.com/blaxel-ai/sdk-typescript/commit/80aa2b4fe14f1e1131e10015d72d107d9e20c0a1))

## [0.3.51](https://github.com/blaxel-ai/sdk-typescript/compare/v0.3.50...v0.3.51) (2026-12-28)


### Features

* **proxy:** manage dedicated agent proxies ([#573](https://github.com/blaxel-ai/sdk-typescript/issues/573)) ([7be15a6](https://github.com/blaxel-ai/sdk-typescript/commit/7be15a66c91bb255970bfe8831a616eace24e1f4))

## [0.3.50](https://github.com/blaxel-ai/sdk-typescript/compare/v0.3.49...v0.3.50) (2026-12-24)


### Bug Fixes

* **sandbox:** stop queuing writeBinary behind the HTTP/2 upload limit ([#571](https://github.com/blaxel-ai/sdk-typescript/issues/571)) ([d04759a](https://github.com/blaxel-ai/sdk-typescript/commit/d04759a5dd7f5c63c85f5bdefc0a311a1f4b3d6b))

## [0.3.49](https://github.com/blaxel-ai/sdk-typescript/compare/v0.3.48...v0.3.49) (2026-12-23)


### Bug Fixes

* **core:** wait for the response after a graceful HTTP/2 GOAWAY ([#569](https://github.com/blaxel-ai/sdk-typescript/issues/569)) ([46cb55d](https://github.com/blaxel-ai/sdk-typescript/commit/46cb55dfd02802eeacd0bf1b0cfa8679270ac7c3))

## [0.3.48](https://github.com/blaxel-ai/sdk-typescript/compare/v0.3.47...v0.3.48) (2026-12-18)


### Features

* **sandbox:** return whole process output past 64 KB and stream file reads ([#564](https://github.com/blaxel-ai/sdk-typescript/issues/564)) ([8f66f9b](https://github.com/blaxel-ai/sdk-typescript/commit/8f66f9b56dbb53c8ed09936840d9c4a18ea96228))


### Bug Fixes

* **core:** skip all intentional typed SDK errors in unhandled-exception telemetry ([#537](https://github.com/blaxel-ai/sdk-typescript/issues/537)) ([91dbf53](https://github.com/blaxel-ai/sdk-typescript/commit/91dbf53238f3d5d95d6d339a3747a60c7188488b))
* **core:** stop masking model lookup failures as 'not found' ([#482](https://github.com/blaxel-ai/sdk-typescript/issues/482)) ([2f3682c](https://github.com/blaxel-ai/sdk-typescript/commit/2f3682cc1880332f6236b516a2e1dc7ba4585032))
* **core:** stop reporting deterministic unsupported-body H2 fallback to Sentry ([#463](https://github.com/blaxel-ai/sdk-typescript/issues/463)) ([88fe773](https://github.com/blaxel-ai/sdk-typescript/commit/88fe773b89dc6652f5dc843f1d4169bac92beacf))
* **h2:** cut and triage H2 "establish-failure" degradation (SDK-JS-5J) ([#493](https://github.com/blaxel-ai/sdk-typescript/issues/493)) ([b905616](https://github.com/blaxel-ai/sdk-typescript/commit/b905616b7de7c3b11d71d1ff57e1b853dd7a43a4))
* **h2:** don't report speculative warm establish failures as Sentry degradations ([#490](https://github.com/blaxel-ai/sdk-typescript/issues/490)) ([8f7014b](https://github.com/blaxel-ai/sdk-typescript/commit/8f7014be22826d286f19263205c1cc923e9355a9))
* **image:** load archiver lazily to avoid readable-stream/passthrough crash on import ([#534](https://github.com/blaxel-ai/sdk-typescript/issues/534)) ([7949868](https://github.com/blaxel-ai/sdk-typescript/commit/794986830450c102e07fc316745e85d7f4d58d2b))
* **sandbox:** accept port number/numeric-string shorthand in normalizePorts ([#532](https://github.com/blaxel-ai/sdk-typescript/issues/532)) ([1757406](https://github.com/blaxel-ai/sdk-typescript/commit/17574060296c1d4fcbab1215048b19587997e53b))
* use streaming multipart upload for files &gt; 2 GiB in writeBinary ([#310](https://github.com/blaxel-ai/sdk-typescript/issues/310)) ([946afff](https://github.com/blaxel-ai/sdk-typescript/commit/946afff60d9ff121a7583c94bdb92dd7d3c268cd))

## [0.3.47](https://github.com/blaxel-ai/sdk-typescript/compare/v0.3.46...v0.3.47) (2026-12-16)


### Features

* **errors:** add WORKLOAD_DELETED to the gateway error codes ([#553](https://github.com/blaxel-ai/sdk-typescript/issues/553)) ([e5177b2](https://github.com/blaxel-ai/sdk-typescript/commit/e5177b26f9cc3c8728f05615c50ff73fd0146488))
* **errors:** recognize FEATURE_NOT_ENABLED and name the disabled feature ([#540](https://github.com/blaxel-ai/sdk-typescript/issues/540)) ([e014063](https://github.com/blaxel-ai/sdk-typescript/commit/e01406358b8551482c526117e711a805f10caa81))
* **sandbox:** set an exit webhook on process exec, with a typed payload ([#549](https://github.com/blaxel-ai/sdk-typescript/issues/549)) ([c6f02e9](https://github.com/blaxel-ai/sdk-typescript/commit/c6f02e9bb851ddc459924e393b695e962d5e92a7))


### Bug Fixes

* **polling:** back off with jitter while waiting for builds and archives ([#539](https://github.com/blaxel-ai/sdk-typescript/issues/539)) ([f58aad8](https://github.com/blaxel-ai/sdk-typescript/commit/f58aad86b3878415197c2bfd17f0a1e558a38ac8))
