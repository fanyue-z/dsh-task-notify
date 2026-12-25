# 提醒卡导航修复：置前目标与关闭顺序

本文记录 v0.3 原生提醒卡“点正文/主操作却去了浏览器或错误窗口”相关的 R1、R2 定向修复、可复核的离线证据与残余验证项。修复只涉及导航和窗口归属，不修改卡片视觉、尺寸、布局、按钮、数量、文案、语言或 `locale/`。

## 根因与修复边界

1. **置前目标取错（R1）**：旧辅助进程只看 `DeepSeek Harness` 各进程的单个主窗口句柄。调查中同一 DSH 进程的可执行文件版本记录里，该句柄曾从有标题的主窗变成无标题的瞬态顶层窗，进程窗口数量仍为 1，于是旧代码可能对一个没有标题的瞬时窗口调用恢复/置前，而不是 DSH 的主窗口。`MainWindowHandle` 只是操作系统对“主窗口”的提示，并不保证它是用户可识别的 DSH 主界面。
2. **先关卡、后请求置前（R2）**：旧 `Primary` 先把卡片从布局表移除并关闭/清理窗口，再请求辅助进程置前。关闭 helper 窗口会销毁当时所属的输入/前台关系，请求可能因此落空或短暂切回其他窗口；旧注释关于“所有者 renderer 会自己聚焦”的兜底并不能保证原生置前。这里不主张“关闭 helper 后任何 Windows 版本都必定无法置前”这一过强结论；可确定的是，从仍然存活的被点卡发起请求，比先销毁它再请求更稳健，且能用无窗口探针直接调用 `Primary`、在 `FocusHook` 记录其置前/清理顺序。
3. **不是通过浏览器或重复点击绕过**：没有改浏览器设置，没有添加“再点一次”、打开 URL、刷新页面、延时补 focus 或系统 Toast 兜底。真实卡的主操作仍通过 Host 事件回到生成它的 renderer，由其调用 DSH 的会话打开 API；演示卡仍只操作自己的提醒。

## 实现

### R1：按窗口实际属性选择唯一置前目标

`helper/DshNotifyHelper.cs:25-40` 增加 Win32 枚举/读取/前台接口；`:52-116` 是候选规则：

- 取 `Process.GetProcessesByName("DeepSeek Harness")` 的进程 ID 集合，不再读取任一 `.MainWindowHandle` 或第一个句柄。
- `EnumWindows` 遍历顶层窗，`GetWindowThreadProcessId` 只保留属于上述 DSH 进程的窗。
- 可见候选：`IsWindowVisible` 必须为真；`GetWindow(hwnd, GW_OWNER)` 必须为零（无 owner）；`WS_EX_TOOLWINDOW` 必须未设置；`GetWindowTextLength/GetWindowText` 读取的标题去空白后必须非空。
- 隐藏回退：当且仅当没有任何可见候选时，允许一个隐藏、无 owner、非工具窗、标题非空且类名为 `Chrome_WidgetWin_1` 的 DSH 主窗。`IsHiddenRestoreCandidate` 与 `SelectFocusWindow` 为纯判定：可见候选优先且必须唯一；多个可见候选或多个隐藏候选都返回零句柄，不按顺序、Z 序或“当前前台”猜测；隐藏主窗仅在可见候选为零时作为唯一回退。
- `FocusDsh`（`:131-184`）保留 `knownOwners > 1` 提前返回与测试专用 `FocusHook`；真实路径对唯一目标执行 `ShowWindow(SW_RESTORE/SW_SHOW)` → `BringWindowToTop` → `SetForegroundWindow`，并检查 `GetForegroundWindow()` 是否为该目标；若仍被前台锁拒绝，则通过 `AttachThreadInput` 与当前前台线程/目标线程临时共享输入队列后重试并解绑。最小化主窗与隐藏到托盘的主窗均可恢复；零/多候选直接返回。每次调用都会向 `%TEMP%\dsh-notify-focus.log` 追加一行诊断（owner 数、可见/隐藏候选数、恢复来源、最终前台是否成功），不含窗口标题或会话内容。
- 置前后防回弹（`:186-249`）：`ForceForeground` 封装恢复/置前与前台锁回退；初次置前时若原本前台不是目标窗口，`GuardFocus` 会在约 1 秒内分 5 次复核（间隔 120/160/200/240/300 ms）。每次发现 `IsWindow(found)` 仍为真且当前前台不是目标时，再调用一次 `ForceForeground`，把 `guard owners=… check=N foreground=…` 写入焦点日志；复核结束再写 `guard-done owners=… reasserts=… foreground=…`。复核仅在点击后的短暂窗口内运行，不轮询，也不长期持续抢焦点；它针对的是 14:55 复现时关闭辅助卡后前台延迟切到下方窗口（阿里邮箱）的竞态。

### R2：在卡片仍登记、仍存活时发出置前请求

真实点击入口 `CardWindow.OnCardClicked`（`helper/DshNotifyHelper.cs:412-421`）先设置 `e.Handled`；若尚未 `Leaving`，则置 `Leaving = true`、停止 `timer`，然后同步调用 `Controller.Primary(this)`。`Primary`（`:1097-1125`）的顺序为：

1. `Emit("primary", id, cw.Spec)`：先发出带类型、id、owner、sessionId 的事件；renderer 的打开动作是本次点击的唯一导航路径。
2. 对非演示卡，用当前仍在 `cards` 中的卡计算不同 owner：以被点卡的 owner 起始，跳过被点卡自身（否则单卡会把自己误计成两个 owner），并入其他仍在册卡的不同 owner；然后调用 `Native.FocusDsh(owners.Count)`。
3. `Native.FocusDsh` 返回后才调用 `RemoveInternal`：它先从 `cards`、`order` 移除该卡，调用 `CloseWindow` → `Cleanup`（置 `cleaned = true`、置 `Leaving = true`、停止计时器、解绑处理器并释放视觉树）并关闭窗口，最后重排剩余卡片。因此按源码顺序，真实点击到达置前门时，被点卡仍在 `cards`、仍在 `order`、`cleaned = false`、窗口 Content 仍在；由于入口已先设置 `Leaving = true` 并停表，此时并非“未 Leaving”或“计时器仍运行”。置前请求返回后，它才被移除、清理和关闭。
4. 演示卡跳过 `FocusDsh`，只关闭自己的提醒；不会因预览而把 DSH 或另一窗口置前。

上述真实点击入口的状态来自对当前 `helper/DshNotifyHelper.cs` 的只读源码核对，不是本轮执行了真实点击。`test/native-contract.probe.cs` 不调用 `OnCardClicked`、不注入输入、不显示窗口；R2 通过反射直接调用 `Primary`，因此绕过入口的 `Leaving = true` 与停表。探针在 `FocusHook` 看到的 `Leaving = false`、计时器启用等只是这个直接调用场景的观察值，不能作为真实点击行为或真实入口已被测试的证据。

单张非演示卡的不同 owner 数为 1；其他窗口的卡属于不同 owner 时计数大于 1，辅助进程不做系统级猜测，仍由收到该动作的 owner renderer 对自己的窗口尝试 `window.focus()` 并按其 `sessionId` 打开会话。Host 动作带 owner、run/generation、seq 等归属字段；现有 `lib/client.js` 的 `acceptsHostAction` 会拒绝不匹配或重复序号的动作。因此浏览器页面（包括同时打开的 Web GUI）、其他 DSH 页面或旧运行实例不能仅凭“看到一条 open 事件”消费不属于它的原生卡动作。前置的 R1/R2 修复未改 `lib/client.js` 或 `lib/index.js`；随后针对“DSH 已置前但会话未自动切换”的补充修复只改了 `lib/client.js` 的焦点恢复 poll 与测试，`lib/index.js` 与 helper 未改。

### R3：DSH 回到前台后立即拉取点击动作

14:59:55.694 helper 已将 DSH 主窗置前，宿主日志 `owners=1 visible=1 hidden=0 restored=visible foreground=True`，无提示失败；但 DSH 会话标题直到 14:59:56.300 才变化，且用户明确表示“不是自动切，是我自己点进去的”。原实现只靠每 300ms 一次的 `/actions` 定时轮询；后台 Chromium renderer 的 timer 可能被节流，导致窗口已回到前台、点击动作尚未被消费，用户在这段空窗里再次点击会话后误以为“点了没反应”。

修复在 `lib/client.js:626-638` 新增 `kickHostActionsForFocus()`，并在 `onBecameVisible()`（`:2858-2872`）末尾调用：恢复可见/聚焦时立即调用 `pollHostActions()`，并在 400ms 后再补拉一次，覆盖“聚焦瞬间已有一轮请求在途”的窗口；`stopHostActions` 后定时器为 null 时不会继续拉取。它不改变动作归属、`sessionId`、卡片 UI/文案/按钮，也不改变 Host 的 remove/tombstone 规则（`test/host.test.cjs` t14-C 已固定这些规则）。回归测试见 `test/engine.test.cjs` 第 53 项：在虚拟时钟不前进、窗口从失焦状态收到 helper 动作后触发 focus，断言立即打开目标会话且常规轮询不会重放。

## 离线验证

所有下列验证都不显示提醒卡、不启动新的 DSH、不注入鼠标/键盘：

```powershell
# 在插件仓库根目录执行
node --test test/engine.test.cjs test/host.test.cjs test/model.test.cjs test/package.test.cjs
powershell -NoProfile -ExecutionPolicy Bypass -File helper/build.ps1
node --test test/native-contract.test.cjs
```

- engine/host/model/package：全量顶层 20 项通过、0 失败；其中 engine 的 53 个场景全部通过（含新增第 53 项 focus 即时拉取），并含四个固定种子模型与两次真实 `npm pack` 校验。
- native-contract：2 项通过，0 失败。第一项为源码契约，防回退到 `Process.MainWindowHandle` 并核对实际枚举/前台 API；第二项编译隔离 WPF 探针、加载新 EXE，输出 **176 条 PASS、0 条 FAIL**，核对原有布局/资源释放/owner 行为与本次新增判定。R2 的顺序观察来自对 `Primary` 的直接反射调用，不是真实点击探针。
- 新增判定：7 条纯候选规则（有效候选，以及隐藏、有 owner、空标题、空白标题、null 标题、工具窗拒绝）、4 条单一候选选择（null、零候选、唯一候选、多候选不猜）和 2 条策略方法存在性检查，共 13 条新增候选/选择 PASS。R2 的 10 条观察来自直接反射调用 `Primary`（不经过 `OnCardClicked`），分别覆盖“多 owner”和“单张非演示卡、owner 数为 1”：两条路径的 `FocusHook` 各记录 5 条，包括被直接调用的目标卡仍在 `cards`、仍在 `order`、`cleaned = false` 且 `Leaving = false`（这是绕过点击入口后的直接调用观察值）、窗口 Content 仍在、计时器仍启用（同为直接调用观察值）。真实点击入口的 `Leaving = true`、已停表状态见上文源码核对；本探针不测试该入口。演示卡仍不调用置前，双 owner 仍传入 2，单卡仍传入 1。
- 旧实现反证：在修改 helper 前，以当时的隔离探针加载上一版 EXE。其后只修订了探针的注释、字段名与断言显示名，并把原来合并在一个布尔值里的 `cleaned`/`Leaving` 读取拆成两个字段，再以同一个 `&&` 条件断言；检查数量、触发条件和通过条件未变。native-contract 当时以退出码 1 失败：候选策略方法不存在，且直接调用 `Primary` 到达 `FocusHook` 时被点卡已经移除/清理（多 owner 与单卡路径的登记/顺序检查失败）；原有布局、清理、事件等检查继续通过。随后才修改源码并用 `helper/build.ps1` 构建。
- 2026-12-25 托盘/隐藏主窗修复后的产物：`lib/desktop/DshNotifyHelper.exe`，SHA256 `17AAD1B0AF9BF49ACA62658F3E19DA8C6265396DA2960ECFC5ED2BEA9D1407C3`；源码 `helper/DshNotifyHelper.cs` SHA256 `9AE8DF3A4165419E18F36ED42A1D27F0D41ECC8667BF8CF5B2A5215AEB890D7E`。构建使用仓库脚本和系统 `csc.exe`；仅有既存的 `FocusHook` 仅经反射赋值、`pendingPulse` 未读取两条编译警告。
- 2026-12-25 14:17 防回弹复核后的产物：`lib/desktop/DshNotifyHelper.exe`，SHA256 `4ED878D3485CF23A87414D9CA66E182CAC99C3AD5719A62DE70F890AEC3775E4`；源码 `helper/DshNotifyHelper.cs` SHA256 `91BACB11C5B260D9791D6A8433C61550ACCD135E83A8EAFE449F1337A5132447`。重新运行 `node --test test/engine.test.cjs test/host.test.cjs test/model.test.cjs test/package.test.cjs test/native-contract.test.cjs`，20 项全部通过；复测时旧 helper PID 16780 已停止，未显示或点击真实提醒卡。
- 2026-12-25 14:57 多轮防回弹复核后的产物：`lib/desktop/DshNotifyHelper.exe`，SHA256 `FC8240B0710A756A5D15616630B6C75BDC1ABCA6CAF426CCAB5E8AB50612B7C0`；源码 `helper/DshNotifyHelper.cs` SHA256 `1263BDB015B92EC22C83F5DEBB9E469136C5ABB2DCFBCD93E4D963B3C059B9CC`。全量 20 项测试再次通过（20/20，engine 52/52，native 契约 176 PASS）。构建前确认 helper PID 31012 没有可见提醒卡窗口后停止；未弹卡、未注入鼠标键盘。
- 2026-12-25 15:10 R3 客户端焦点补拉：`lib/client.js` 改为 SHA256 `3C2555A91B5CFDE3B1CF220F9C8FE51D9ECBB2CA39BF12F86881217070F6662B`；新增 engine 第 53 项回归，全量顶层 20/20、engine 53/53、native contract 2/2（176 PASS），`node --check lib/client.js` 通过。此修复只改 renderer；必须重启 DSH 才会加载新 `lib/client.js`，重启不需要重建 helper。

### 本轮未作为通过证据的验证

- **隐藏主窗恢复已做一次真机验证（未弹提醒卡）**：2026-12-25 14:07:58 在用户授权下临时隐藏当前 DSH 主窗，再通过反射直接调用新 EXE 的 `FocusDsh(1)`；探针记录 `HIDDEN_OK` → `visible=True foreground=True`，进程退出 0，焦点日志记录 `visible=0 hidden=1 restored=hidden foreground=True`，并在 `finally` 中确认窗口可见且前台。该验证证明“隐藏到后台的主窗可被新 helper 恢复置前”，不替代真实卡片正文/按钮点击的端到端验收；`FocusHook` 仍会提前返回，纯规则探针也不执行 Win32 置前。
- `test/native-click.test.cjs` 需要可见探针和真实鼠标输入；本轮明确未将其通过作为验收证据。不要用其现有历史结果替代新 EXE 的受控真机复测。
- 旧 helper 已在确认没有提醒卡窗口时停止，未重启 DSH；host 在下一张提醒到达时会自动启动新 EXE。真实卡片正文/按钮点击、多窗口/多 owner 以及会话切换仍以自然复现或另行授权的受控验收为准，自动化回归不应擅自触发。

## 已知限制

- 多个可见 DSH 主窗口或多个提醒 owner 时，helper 故意不置前；能否成功聚焦取决于事件所属 renderer 的 `window.focus()`。这是安全的不猜测降级，不保证跨窗口的 OS 级置前。
- 现已检查 `SetForegroundWindow` 返回值与最终实际前台窗口，并在被前台锁拒绝时使用 `AttachThreadInput` 回退一次；另外在置前后约 1 秒内分 5 次复核，若前台回弹到非目标窗口且目标仍存在，则再置前一次。该约 1 秒窗口是有意限制的防回弹；它不用于掩盖持续失败，若多次点击仍回弹，应依据 `%TEMP%\dsh-notify-focus.log` 中的 `guard`/`guard-done` 行与前台监控继续定位。用户界面仍没有可见提示，helper 的其他异常仍由既有 `catch` 吞掉。
- 若点击后 DSH 已置前但目标会话仍不自动切换，先确认 DSH 已重启加载含 R3 的 `lib/client.js`；若仍复现，则需要临时诊断 Host 的 `/actions` 下发、客户端 `handleHostAction`/`acceptsHostAction` 与 `openSession` 的返回值，现有日志只能证明 helper 置前成功，不能证明动作已送达或被执行。
- 最终结论以重启后的受控真机复测为准；离线通过不等同于用户桌面已验收。
