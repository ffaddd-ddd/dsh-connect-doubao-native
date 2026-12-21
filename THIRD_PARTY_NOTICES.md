# Third-Party Notices / 第三方开源声明

本项目 `dsh-connect-doubao-native` 采用 MIT License（见 `LICENSE`）。

本项目的插件形态、登录/凭据缓存思路与协议实现参考了以下开源项目；它们的许可均为宽松的开源协议（MIT / MIT OR Apache-2.0），本仓库保留其版权与许可声明如下：

## dsh-connect-workbuddy

- Repository: https://github.com/dingminhua/dsh-connect-workbuddy
- License: MIT
- Copyright: Copyright (c) 2026 LaoDing

用途：参考其 DSH bundle 插件形态、插件自有凭据缓存与 CLI（status / doctor / logout）的设计思路。本项目没有使用 WorkBuddy 的服务端接口或协议，也未复制其源码文件。

## dsh-connect-doubao

- Repository: https://github.com/Wahwayhale/dsh-connect-doubao
- License: MIT
- Copyright: Copyright (c) 2026 Wahwayhale

用途：参考其对豆包 `/chat/completion` 请求体、SSE 帧格式和 `doubao-tool` 文本围栏工具调用协议的研究。

## switch-protocol（Lyco-team/lilyco-switch）

- Repository: https://github.com/Lyco-team/lilyco-switch
- Crate: https://crates.io/crates/switch-protocol
- License: MIT OR Apache-2.0

用途：参考其公开的豆包 Passport 扫码登录协议流程（`csrf_token` → `get_qrcode` → `check_qrconnect` → 跟随 `redirect_url` 取得 cookie）；仅按协议事实用 JavaScript 独立实现，未复制 Rust 源码。

---

## MIT License (applies to dsh-connect-workbuddy and dsh-connect-doubao)

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.