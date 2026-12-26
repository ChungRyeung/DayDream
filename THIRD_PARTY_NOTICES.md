# DayDream · 제3자 소프트웨어 고지

## DayDream 소스 배포본에 포함된 코드

브라우저 터미널은 [xterm.js](https://github.com/xtermjs/xterm.js)와 [FitAddon](https://github.com/xtermjs/xterm.js/tree/master/addons/addon-fit)을 사용합니다. `web/xterm-vendor.js`와 `web/xterm-vendor.css`는 `playwright-core` 1.66.1의 Trace Viewer에 들어 있는 터미널 모듈에서 가져왔습니다. JS 모듈의 외부 도우미를 로컬 CommonJS 로더로 교체하고 스타일 요소에 콘텐츠 보안 정책(CSP)용 nonce를 적용했습니다. 두 파일에 저작권과 MIT 허가 문구가 들어 있습니다.

### xterm.js 및 FitAddon · MIT

[터미널 본체의 라이선스](https://github.com/xtermjs/xterm.js/blob/master/LICENSE)와 [FitAddon 라이선스](https://github.com/xtermjs/xterm.js/blob/master/addons/addon-fit/LICENSE)에 해당하는 고지입니다.

```text
Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) The xterm.js authors
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Playwright Trace Viewer · Apache-2.0

[Playwright](https://github.com/microsoft/playwright)의 터미널 모듈 출처를 확인할 수 있도록 추출에 사용한 패키지의 [LICENSE](third_party/playwright-LICENSE.txt)와 [NOTICE](third_party/playwright-NOTICE.txt)를 함께 제공합니다. 브라우저와 Playwright 실행 환경 자체는 배포본에 포함하지 않습니다.

## 설치 과정에서 받는 패키지

아래는 워크스페이스에 선언한 외부 직접 의존성입니다. 버전은 `pnpm-lock.yaml`에 고정했습니다. 설치된 패키지별 고지와 라이선스는 각 패키지에서 확인할 수 있습니다.

| 구분 | 패키지 | 버전 | 라이선스 |
|---|---|---|---|
| 서버 | fastify | 5.12.10 | MIT |
| 서버 | qrcode | 1.5.4 | MIT |
| 서버 | saxes | 6.0.0 | ISC |
| 공통 | zod | 4.6.7 | MIT |
| 개발 | @types/node | 26.6.12 | MIT |
| 개발 | @types/qrcode | 1.5.6 | MIT |
| 개발 | prettier | 3.6.2 | MIT |
| 개발 | typescript | 7.1.2 | Apache-2.0 |

`node_modules`, 외부 AI 제공사의 CLI, 로컬 추론 서버, 모델 가중치는 소스 배포본에 포함하지 않습니다. 이 고지는 표기된 제3자 구성 요소에 적용되며 DayDream 자체의 배포 조건을 정하지 않습니다.
