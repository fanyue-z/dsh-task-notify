# dsh-notify-cards · 任务提醒

DeepSeek Harness（DSH）社区插件：对话运行结束、需要你确认或运行出错时，在 **Windows 桌面右下角**弹出原生提醒卡。提醒窗口不占用 DSH 布局，DSH 最小化或被其他应用遮住时仍然可见。

> 非官方插件，与 DeepSeek 官方无关。提醒卡上的 DeepSeek Harness 鲸鱼标识仅用于说明提醒来自哪个应用。

## v0.3.0：原生桌面提醒卡

- **不再使用页面内浮层或系统 Toast**：提醒由独立的 WPF 辅助进程 `DshNotifyHelper.exe` 绘制，置顶、不抢焦点、不占任务栏；多张卡在桌面工作区右侧自下而上排列。
- **三种提醒仍是三种一眼可分的 UI**（见下表），统一外框 360 × 208，品牌条为鲸鱼标 + “DeepSeek Harness”。
- **60 秒后折叠**为 360 × 46 的紧凑条；紧凑条仍保留状态图标、会话名与主操作，可点击展开（重新计时 60 秒），也可直接关闭。
- **去掉“已读”按钮**：提醒是否消失跟随你真实的阅读行为，而不是靠一个只关本地卡的按钮。
- **真正的已读同步**：DSH 把会话标为已读（进入会话、手动标记已读等）后，该会话的运行结束/异常提醒自动收回。
- **不打扰正在看的会话**：DSH 前台且正在查看该会话时不弹；DSH 最小化、被遮住或正在看别的会话时照常弹。
- **点击卡片/主操作**会唤醒并切回 DSH 的对应会话，并记下这次提醒已处理，不会因为会话仍未读而再次弹出；**×** 只关掉这张卡，不改变 DSH 已读状态。
- DSH 重启或页面刷新不会重放历史完成/异常提醒；仍在等待的确认（包括 AgentTeams 待审方案）会继续提醒。

## 三种提醒

| 类型 | 触发时机 | 视觉 | 主操作 |
|---|---|---|---|
| 运行结束 | 主对话一轮结束且未报告失败（DSH 只公开 `failed` 布尔值，无法区分完成与取消，因此措辞中性） | 绿色圆角卡、圆形对勾徽章 | 查看会话 |
| 需要确认 | DSH 核心待确认交互（工具授权、提问、方案评审），或适配器/AgentTeams 报告有事项等你处理 | 琥珀色卡、顶部色条、呼吸光圈 “?” 徽章 | 去确认 |
| 运行异常 | 主对话一轮以 `error` 结束 | 红色告警卡、左粗红条、三角警告徽章、斜纹角标、入场抖动 | 查看原因 |

共同规则：

- 完成/异常提醒只对**后台或未读会话**弹出；当前前台且可见的会话不弹。
- 启动/重连只静默建立基线，不补发历史完成/异常；正在等待的确认不算历史，会各提醒一次并在同一请求键下跨轮询去重。
- 有核心待确认交互时不会重复弹适配器确认；确认消失后延迟的完成/异常才交付。
- 只通知根对话，忽略 `origin === 'subagent'` 的子代理与团队成员会话。
- 提醒关闭后不会自动重现；同一完成状态重复发布不会生成第二张卡，下一轮结束才会生成新提醒。

## 折叠与关闭

- 卡片出现满 **60 秒**自动折叠为紧凑条（可在设置关闭自动折叠）。折叠不会删除卡，也不会把 DSH 会话标为已读。
- 完整卡右上可手动折叠；手动折叠的卡在被手动展开前不会自动恢复。
- 紧凑条点击展开，重新开始 60 秒计时；主操作和 × 独立响应。
- × 关闭本地提醒：不跳转会话、不修改 DSH 已读或待确认状态，本次提醒不再重弹。
- 主操作/点击卡片：打开对应会话（演示预览除外）；本次提醒标记为已处理，随后 DSH 的已读状态变化不再影响该提醒。
- 切换 DSH 窗口（失焦/最小化）不会立即折叠或清除桌面卡；回到该窗口或点击其任意提醒时会话仍在的桌面卡折成紧凑条，不标已读也不清提醒。卡片只由计时器、手动操作、DSH 已读、后端撤销或 DSH 退出/插件停用来关闭。

## 导航与多窗口

- 点击真实提醒（正文或主操作）时，辅助进程在卡片窗口仍然存活、仍登记于布局时先请求把 DSH 置于前台，之后才关闭该卡并重排；演示卡只关闭自己的提醒，不唤醒或聚焦 DSH。置前后约 1 秒内会分 5 次复核（间隔 120/160/200/240/300 ms）；每次发现前台不是该 DSH 窗口且窗口仍在，就再置前一次，用于抵消关闭辅助卡后前台被下方窗口（Edge、阿里邮箱等）延迟夺回的竞态。每次再置前写入 `guard` 日志，复核结束写入 `guard-done`（含 `reasserts` 次数）。
- 置前目标不再取操作系统给出的单一“主窗口”句柄：辅助进程枚举 DSH 进程的可见、无 owner、有非空标题且非工具窗口的顶层窗，只有恰好一个候选时才恢复/置前它。没有候选、存在多个候选或多个提醒 owner 时，辅助进程不猜测窗口。
- 卡片事件带有生成它的 renderer owner；Host 与 renderer 会核对 owner、运行代次与事件序号，只有对应窗口能消费该动作，并按事件携带的 `sessionId` 打开会话。同时打开浏览器 Web GUI 不会让浏览器消费原生桌面卡动作，也不会把其他 DSH 窗口的会话当成目标。
- DSH 从后台恢复前台/可见时，renderer 立即拉取一次 `/actions`，并在 400ms 后补拉一次，避免 Chromium 对后台 300ms 轮询的节流造成“DSH 已置前但会话未自动切换”。此修复需重启 DSH 加载；只改 `lib/client.js`，不改卡片外观/文案/按钮，也不修改 Host 的 remove/tombstone 规则。
- 导航修复不改变卡片尺寸、布局、按钮、文案、语言或 locale。离线契约与残余的真机验证项见 [docs/navigation.md](docs/navigation.md)。

## 已读判定

引擎订阅 DSH 的 `uiSession.sessionStatus` 与 `status.reading` 快照：

- 未读 = `manualUnread === true`，或 `completedTurn > readTurn`（`readTurn` 为空视为未读）。
- 运行结束的轮次进入“未读”时弹完成/异常卡；该会话随后被 DSH 标为已读（`readTurn` 追上且非手动未读），对应该会话的完成/异常卡立即收回。
- 已经读过才结束的轮次不弹；DSH 前台且 `focused` 的会话不弹，最小化/失焦的会话即使仍是当前查看会话也会弹。
- 点击提醒后 renderer 把该会话本次提醒记作已处理，不依赖改 DSH 的已读记录。
- 没有阅读记录字段的旧版 DSH 退回公开未读标记尽力判断。

## 等待/待确认检测

两条通道归一到同一张琥珀色确认卡：

1. **核心通道（自动）**：`ctx.uiSession.sessionStatus.pendingInteraction`。任何通过 `registerPendingInteraction` 接入的授权、提问、评审等都会自动提醒，无需注册。
2. **只读适配器（显式接入）**：第三方插件用 `window.dshTaskNotify.registerWaitingAdapter(descriptor)` 注册同源只读 GET 路由。内置 `agent-teams` 走此通道，接口 `/plugins/dsh-agent-teams/state?session=<id>&summary=1`。

适配器契约与语义沿用 v0.2：只允许同源相对 GET、禁止 body/自定义 headers；响应按流式字节上限（自定义适配器默认 64 KiB；内置 AgentTeams 快照上限 8 MiB，以容纳运行中团队的真实完整状态；超限立即取消并中止）与超时（默认 2500 ms）约束；首轮成功后用 ETag/If-None-Match 省流。`WaitingSignal.state`：

- `needs-user`：同一 `requestKey` 只提醒一次，新 key 替换旧确认并重新提醒。
- `busy`：处理中/团队运行中/暂停，抑制完成与异常。
- `idle`：清适配器确认，允许完成/异常提醒。
- `unknown`：不凭未知结果清已有卡。自定义适配器在 turn-end 判断中沿用历史 fail-open；内置 AgentTeams 的未知结果（超时、网络/5xx、超限、结构异常等）表示“无法确认已空闲”，未送达的完成/异常提醒保留待投递并继续探测，只有权威 `idle` 才释放，绝不把未知当成空闲。

AgentTeams：`staged + awaiting_review`（或缺省评审态）→ `needs-user`；运行中任务/成员、`awaiting_feedback`、暂停或 `halted` → `busy`；无等待团队 → `idle`。状态快照中列出的团队/成员 id 会记为内部会话；成员行即使没有 `origin='subagent'` 标记或取其他值，也按 id 静默，子会话的嵌套子代理继续按 DSH 的 `origin` 静默。只对用户面向的顶层会话提醒；同名但不同 id 的普通会话不会被误判为成员。从未成功连接过且接口返回 404/410 时视为未安装，普通提醒照常；已安装后的不确定结果按上条保守等待，不用异常冒充空闲。

快速轮询 1.5 s 用于运行中、内置 AgentTeams 有待投递完成、已知忙/等待或屏幕上有确认卡的会话；最近 60 s 活跃过的根会话以 10 s 低频发现；窗口隐藏不再暂停轮询。失败退避 1.5→3→6→12 s。连续 3 次失败后把陈旧等待降级为 `unknown` 并释放待投递完成的兜底只保留给自定义适配器；内置 AgentTeams 不降级已知 `busy`/`needs-user`，也不因失败释放完成，按有界退避持续重试直至权威 `idle` 或信号撤销。已显示的确认卡仍由明确 idle 或撤销信号关闭。核心 pending 存在时不轮询该会话的适配器。

## 设置

`设置 → 通用 → 通知`：

- **任务提醒**：总开关，默认开；关闭会清掉正在显示的桌面卡并停止轮询。
- **提示音**：默认开；三类提醒分别为不同音型，仅静音不影响弹窗。
- **60 秒后自动折叠提醒卡**：默认开；关闭后新卡不自动折叠，已自动折叠的卡恢复为完整卡（手动折叠的保持折叠）。重新开启会给当前展开的卡重新计时。
- **预览**：`运行结束 / 需要确认 / 运行异常` 会在桌面弹出一张对应样式的演示卡；演示卡主操作/关闭只操作提醒，不跳转 DSH 会话。

偏好存于页面 `localStorage` 的 `dsh-notify-cards.prefs.v1`。

## 安装与运行要求

- **系统**：Windows 10/11，内置 .NET Framework 4.8（WPF/WinForms 所需程序集随系统提供）。
- **DSH**：支持插件 Host/Client 两半的桌面版（开发验证版本 0.3.0-rc.x）。
- **从 npm 安装/更新**（包名 `dsh-notify-cards`）：
  ```sh
  dsh plugin --profile desktop add dsh-notify-cards
  ```
- **本地安装/更新**：把插件目录链接或复制到 DSH profile 的 `node_modules/dsh-notify-cards` 并在插件管理启用；安装或更新后需**重启整个 DSH**，使新的 Host 路由和 `lib/index.js` 加载，不能只刷新页面。辅助进程路径为 `lib/desktop/DshNotifyHelper.exe`，Host 会在启用时自动启动它。

## 验证

```powershell
node --check lib/client.js
node --check lib/index.js
node --test test/engine.test.cjs
node --test test/host.test.cjs
node --test test/model.test.cjs
node --test test/native-contract.test.cjs
node --test test/native-click.test.cjs
node --test test/package.test.cjs
powershell -NoProfile -ExecutionPolicy Bypass -File helper/build.ps1
npm pack --dry-run --json --ignore-scripts
```

- `test/engine.test.cjs`（53 个场景，无浏览器依赖，使用假时钟与模拟 Host）：启动 reset/prefs、三类卡、聚焦抑制与最小化可见、DSH 已读同步收回、点击后不重弹、预览不跳转、核心待确认与 AgentTeams 待审、隐藏时轮询、Host 离线恢复、禁用清卡、去重与后续新轮次、延迟基线响应不复活已移除会话、焦点恢复后立即消费已排队点击动作（不等待被节流的 300ms 轮询），以及 AgentTeams 大快照/超限/非法响应/真实超时/持续 5xx 保守等待、真正空闲后恰好一张 done/error、未安装 404 保持普通提醒、嵌套成员与同名不同 id 的回归。
- `test/host.test.cjs`（11 个场景，真实 Host 路由与假辅助进程）：首卡只写一次、启动失败退避与恢复、真实客户端重试不打穿 Host 退避、多窗口 owner 隔离与点击/关闭/折叠路由、异步派生的失败/拒绝与退出时不留下新的 helper、stdout 分帧与异常输入、重复 show、过期 run/generation 与 owner 不匹配的事件不会复活或误路由。
- `test/model.test.cjs`（4 个固定种子随机模型，虚拟时钟）：512 个会话/主窗/失焦/已读/操作轨迹（11361 步）验证状态机不变量；96 个待确认/焦点往返/新 key/取消场景（1700 步）；64 个公开自定义 waiting adapter 的等待/忙碌/空闲/焦点/操作/移除场景（1376 步）；64 个 AgentTeams 混合模型场景（512 步、76 次成员回合完成），随机交错运行/空闲快照、成员完成与失败、HTTP 503/恢复、焦点往返，验证成员永不单独出卡、运行中主会话不弹、最终只一张正确的 done/error 且不重复。
- `test/native-contract.test.cjs`（2 项测试，不显示窗口、不注入鼠标/键盘）：源码契约确认置前不再取 `MainWindowHandle`，而是按进程枚举并筛选顶层窗口；隔离探针加载新构建的 EXE，核对 1080p/768p 布局、各关闭路径资源释放、事件 owner、置前候选筛选与单一候选规则（含可见候选、隐藏到托盘时的 `Chrome_WidgetWin_1` 回退、有 owner、空/空白标题、工具窗口及零/多候选），并核对演示卡不触发置前、单张非演示卡且只有 1 个 owner 时只请求一次置前，以及直接调用 `Primary` 时目标卡仍在 `cards`/`order`、`cleaned = false`、窗口 Content 仍在的置前/清理顺序。这里的 R2 观察是探针通过反射直接调用 `Primary` 所得，不经过真实点击入口 `CardWindow.OnCardClicked`；探针不弹卡、不点击、不执行 Win32 置前，`FocusHook` 中看到 `Leaving = false`、计时器启用只是绕过点击入口后的直接调用观察值，不能当作真实点击证据。真实点击入口的状态与探针边界见 [docs/navigation.md](docs/navigation.md)。探针共 176 条 PASS。
- `test/native-click.test.cjs`（1 个隔离探针，8 次真实鼠标输入）：每次点击逐事件核对类型/id/owner/session/demo 与次数；点击正文/空白/主按钮/折叠条正文必须恰好触发对应 primary，折叠与展开必须真正改变可视状态且不触发操作，× 只触发 close。指针被外部移动或前台被夺时探针会失败，不会把不稳定输入当成通过；运行时需未锁定的静默桌面，会临时移动鼠标。
- `test/package.test.cjs`（2 个打包检查）：对 `npm pack --dry-run --json --ignore-scripts` 断言只包含一个最新 EXE 和构建输入、不包含 `helper/obj` 或测试探针；并真实打包解包，核对 EXE 字节一致、发布包中的 Host bridge 可加载。
- `helper/build.ps1` 用系统 `csc.exe` 重新编译辅助进程；产物提交在 `lib/desktop/DshNotifyHelper.exe`（C# 源码 `helper/DshNotifyHelper.cs`、清单 `helper/app.manifest`）。
- 真机验收还需要在真实桌面验证三类原生窗口的显示、点击唤醒、最小化可见与已读收回；发布说明与最终交付会按实际结果记录。

## 结构

| 文件 | 作用 |
|---|---|
| `lib/index.js` | Host 插件：注册鉴权路由 `/plugins/dsh-notify-cards/command`（POST）与 `/plugins/dsh-notify-cards/actions`（GET），启动/回收 WPF 辅助进程，转发卡片事件给 renderer |
| `lib/client.js` | Renderer 插件：设置行、提醒引擎、已读判定、等待适配器、Host 桥、声音与演示预览 |
| `lib/desktop/DshNotifyHelper.exe` | 预编译原生桌面辅助进程 |
| `helper/DshNotifyHelper.cs` | 辅助进程 C# 源码：WPF 窗口、三种卡片/紧凑条、点击/关闭、置顶定位 |
| `helper/build.ps1` | 重新编译辅助进程；`helper/obj/` 仅是本机构建暂存，不随包发布 |
| `assets/deepseek-harness.svg` | 品牌图标（与 DSH 前端 favicon 同源，仅作来源标识） |
| `icon.svg` / `locale/*.json` | 插件图标与中英文标题/描述 |
| `test/engine.test.cjs` | v0.3 引擎测试 |
| `test/host.test.cjs` | Host 路由、辅助进程生命周期与多 owner 回归 |
| `test/model.test.cjs` | 固定种子的虚拟时钟状态机与自定义 waiting adapter 回归 |
| `test/native-contract.test.cjs` / `test/native-click.test.cjs` | 原生契约与真实鼠标命中回归 |
| `test/package.test.cjs` | npm 打包内容回归 |
| `cordis.patch.yml` | 将插件条目插入 Host profile |

## 已知限制

- 文案按 `navigator.language` 内置中英双语，不读取 `locale/*.json`。
- DSH 的公开结束信息只有 `failed` 布尔值；取消、中断等场景仍以中性“运行已结束”呈现。
- 旧版 DSH 缺少阅读记录字段时只能按公开未读信息尽力提醒。
- 适配器只覆盖接入了核心 `pendingInteraction` 或显式注册的插件；仅在私有路由维护状态的插件需自行注册适配器。
- 多个 DSH 窗口各自运行引擎，适配器需在各窗口注册；桌面辅助进程由 Host 单例托管。
- 若 DSH 被强制结束而辅助进程残留，需要结束 `DshNotifyHelper.exe` 或重启系统；禁用插件/正常退出会清理。
- 仅支持 Windows 桌面原生窗口。

## 许可与图标

- 插件代码以 MIT 许可提供，见 `LICENSE`。
- DeepSeek Harness 鲸鱼图标取自 DSH 自带前端 favicon，仅用于标识提醒来源；DeepSeek、DeepSeek Harness 及其标识归其权利人所有，再分发前请确认使用权。
- 插件图标 `icon.svg` 的铃铛轮廓取自 [Lucide 的 `bell` 图标](https://lucide.dev/icons/bell)（`lucide-static` 1.96.0，ISC 许可，Copyright (c) 2026 Lucide Icons and Contributors）。本项目保留其两段路径几何并放大、适度加粗描边、重新着色为瓷白渐变，另加淡霜填充；靛蓝圆角底板、光感层、边缘高光与珊瑚色提醒点为原创设计，不包含 DeepSeek 官方商标。`docs/icon-preview.png` 是 `icon.svg` 的 512 × 512 透明背景渲染预览。
- Lucide 的 ISC 许可要求随副本保留以下版权与许可声明：

  ```text
  ISC License

  Copyright (c) 2026 Lucide Icons and Contributors

  Permission to use, copy, modify, and/or distribute this software for any
  purpose with or without fee is hereby granted, provided that the above
  copyright notice and this permission notice appear in all copies.

  THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
  WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
  MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY
  SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
  WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION
  OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN
  CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
  ```
