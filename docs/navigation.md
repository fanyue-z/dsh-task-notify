# 提醒卡导航修复：置前目标与关闭顺序

本文记录 v0.3 原生提醒卡“点正文/主操作却去了浏览器或错误窗口”相关的 R1、R2 定向修复、可复核的离线证据与残余验证项。修复只涉及导航和窗口归属，不修改卡片视觉、尺寸、布局、按钮、数量、文案、语言或 `locale/`。

## 根因与修复边界

1. **置前目标取错（R1）**：旧辅助进程只看 `DeepSeek Harness` 各进程的单个主窗口句柄。调查中同一 DSH 进程的可执行文件版本记录里，该句柄曾从有标题的主窗变成无标题的瞬态顶层窗，进程窗口数量仍为 1，于是旧代码可能对一个没有标题的瞬时窗口调用恢复/置前，而不是 DSH 的主窗口。`MainWindowHandle` 只是操作系统对“主窗口”的提示，并不保证它是用户可识别的 DSH 主界面。
2. **先关卡、后请求置前（R2）**：旧 `Primary` 先把卡片从布局表移除并关闭/清理窗口，再请求辅助进程置前。关闭 helper 窗口会销毁当时所属的输入/前台关系，请求可能因此落空或短暂切回其他窗口；旧注释关于“所有者 renderer 会自己聚焦”的兜底并不能保证原生置前。这里不主张“关闭 helper 后任何 Windows 版本都必定无法置前”这一过强结论；可确定的是，从仍然存活的被点卡发起请求，比先销毁它再请求更稳健，且能用无窗口探针直接调用 `Primary`、在 `FocusHook` 记录其置前/清理顺序。
3. **不是通过浏览器或重复点击绕过**：没有改浏览器设置，没有添加“再点一次”、打开 URL、刷新页面、延时补 focus 或系统 Toast 兜底。真实卡的主操作仍通过 Host 事件回到生成它的 renderer，由其调用 DSH 的会话打开 API；演示卡仍只操作自己的提醒。

## 实现

### R1：按窗口实际属性选择唯一置前目标

`helper/DshNotifyHelper.cs:25-39` 增加 Win32 枚举/读取接口；`:47-77` 是候选规则：

- 取 `Process.GetProcessesByName("DeepSeek Harness")` 的进程 ID 集合，不再读取任一 `.MainWindowHandle` 或第一个句柄。
- `EnumWindows` 遍历顶层窗，`GetWindowThreadProcessId` 只保留属于上述 DSH 进程的窗。
- `IsWindowVisible` 必须可见；`GetWindow(hwnd, GW_OWNER)` 必须为零（无 owner）；`WS_EX_TOOLWINDOW` 必须未设置；`GetWindowTextLength/GetWindowText` 读取的标题去空白后必须非空。
- `IsFocusCandidate` 与 `SelectSoleCandidate` 为纯判定：列表为 null、零个或多个候选都返回零句柄，不按顺序、Z 序或“当前前台”猜测。
- `FocusDsh`（`:79-122`）保留 `knownOwners > 1` 提前返回与测试专用 `FocusHook`；真实路径只有恰好一个候选时，才执行 `ShowWindow(SW_RESTORE/SW_SHOW)` → `BringWindowToTop` → `SetForegroundWindow`。最小化主窗可恢复；零/多候选直接返回。

### R2：在卡片仍登记、仍存活时发出置前请求

真实点击入口 `CardWindow.OnCardClicked`（`helper/DshNotifyHelper.cs:285-292`）先设置 `e.Handled`；若尚未 `Leaving`，则置 `Leaving = true`、停止 `timer`，然后同步调用 `Controller.Primary(this)`。`Primary`（`:970-992`）的顺序为：

1. `Emit("primary", id, cw.Spec)`：先发出带类型、id、owner、sessionId 的事件；renderer 的打开动作是本次点击的唯一导航路径。
2. 对非演示卡，用当前仍在 `cards` 中的卡计算不同 owner：以被点卡的 owner 起始，跳过被点卡自身（否则单卡会把自己误计成两个 owner），并入其他仍在册卡的不同 owner；然后调用 `Native.FocusDsh(owners.Count)`。
3. `Native.FocusDsh` 返回后才调用 `RemoveInternal`：它先从 `cards`、`order` 移除该卡，调用 `CloseWindow` → `Cleanup`（置 `cleaned = true`、置 `Leaving = true`、停止计时器、解绑处理器并释放视觉树）并关闭窗口，最后重排剩余卡片。因此按源码顺序，真实点击到达置前门时，被点卡仍在 `cards`、仍在 `order`、`cleaned = false`、窗口 Content 仍在；由于入口已先设置 `Leaving = true` 并停表，此时并非“未 Leaving”或“计时器仍运行”。置前请求返回后，它才被移除、清理和关闭。
4. 演示卡跳过 `FocusDsh`，只关闭自己的提醒；不会因预览而把 DSH 或另一窗口置前。

上述真实点击入口的状态来自对当前 `helper/DshNotifyHelper.cs` 的只读源码核对，不是本轮执行了真实点击。`test/native-contract.probe.cs` 不调用 `OnCardClicked`、不注入输入、不显示窗口；R2 通过反射直接调用 `Primary`，因此绕过入口的 `Leaving = true` 与停表。探针在 `FocusHook` 看到的 `Leaving = false`、计时器启用等只是这个直接调用场景的观察值，不能作为真实点击行为或真实入口已被测试的证据。

单张非演示卡的不同 owner 数为 1；其他窗口的卡属于不同 owner 时计数大于 1，辅助进程不做系统级猜测，仍由收到该动作的 owner renderer 对自己的窗口尝试 `window.focus()` 并按其 `sessionId` 打开会话。Host 动作带 owner、run/generation、seq 等归属字段；现有 `lib/client.js` 的 `acceptsHostAction` 会拒绝不匹配或重复序号的动作。因此浏览器页面（包括同时打开的 Web GUI）、其他 DSH 页面或旧运行实例不能仅凭“看到一条 open 事件”消费不属于它的原生卡动作。此次定向修复未改 `lib/client.js` 或 `lib/index.js`。

## 离线验证

所有下列验证都不显示提醒卡、不启动新的 DSH、不注入鼠标/键盘：

```powershell
# 在插件仓库根目录执行
node --test test/engine.test.cjs test/host.test.cjs test/model.test.cjs test/package.test.cjs
powershell -NoProfile -ExecutionPolicy Bypass -File helper/build.ps1
node --test test/native-contract.test.cjs
```

- engine/host/model/package：18 项通过，0 失败（其中含四个固定种子模型与两次真实 `npm pack` 校验）。
- native-contract：2 项通过，0 失败。第一项为源码契约，防回退到 `Process.MainWindowHandle` 并核对实际枚举 API；第二项编译隔离 WPF 探针、加载新 EXE，输出 **162 条 PASS、0 条 FAIL**，核对原有布局/资源释放/owner 行为与本次新增判定。R2 的顺序观察来自对 `Primary` 的直接反射调用，不是真实点击探针。
- 新增判定：7 条纯候选规则（有效候选，以及隐藏、有 owner、空标题、空白标题、null 标题、工具窗拒绝）、4 条单一候选选择（null、零候选、唯一候选、多候选不猜）和 2 条策略方法存在性检查，共 13 条新增候选/选择 PASS。R2 的 10 条观察来自直接反射调用 `Primary`（不经过 `OnCardClicked`），分别覆盖“多 owner”和“单张非演示卡、owner 数为 1”：两条路径的 `FocusHook` 各记录 5 条，包括被直接调用的目标卡仍在 `cards`、仍在 `order`、`cleaned = false` 且 `Leaving = false`（这是绕过点击入口后的直接调用观察值）、窗口 Content 仍在、计时器仍启用（同为直接调用观察值）。真实点击入口的 `Leaving = true`、已停表状态见上文源码核对；本探针不测试该入口。演示卡仍不调用置前，双 owner 仍传入 2，单卡仍传入 1。
- 旧实现反证：在修改 helper 前，以当时的隔离探针加载上一版 EXE。其后只修订了探针的注释、字段名与断言显示名，并把原来合并在一个布尔值里的 `cleaned`/`Leaving` 读取拆成两个字段，再以同一个 `&&` 条件断言；检查数量、触发条件和通过条件未变。native-contract 当时以退出码 1 失败：候选策略方法不存在，且直接调用 `Primary` 到达 `FocusHook` 时被点卡已经移除/清理（多 owner 与单卡路径的登记/顺序检查失败）；原有布局、清理、事件等检查继续通过。随后才修改源码并用 `helper/build.ps1` 构建。
- 最终产物：`lib/desktop/DshNotifyHelper.exe`，SHA256 `982F634AD9E0045518C7C0CE73625DD3E79272A183925850BEF042CD2D7EE896`；源码 `helper/DshNotifyHelper.cs` SHA256 `B31EF03763A0B29EF6F786E8FB0F5220794655E509EB40464001DE01D9453AD1`。构建使用仓库脚本和系统 `csc.exe`；仅有既存的 `FocusHook` 仅经反射赋值、`pendingPulse` 未读取两条编译警告。F1/F2 修订只涉及本说明、README 与隔离探针/测试的注释、字段名和断言显示名（`cleaned`/`Leaving` 拆成两个只读字段，仍由同一断言作逻辑与），未改 helper 源码或 EXE；上述哈希保持不变，探针的 162 条 PASS 计数也未变。

### 本轮未作为通过证据的验证

- **真实前台点击/最小化恢复尚未用新 EXE 复测**。`FocusHook` 会提前返回，只证明调用时机与计数，不执行 Win32 枚举/置前；纯规则探针证明候选判定，但不证明当前桌面上的实际焦点结果。按队长要求，本轮没有新弹提醒卡、没有真实鼠标点击、没有停止或重启 DSH。
- `test/native-click.test.cjs` 需要可见探针和真实鼠标输入；本轮明确未将其通过作为验收证据。不要用其现有历史结果替代新 EXE 的受控真机复测。
- 实际桌面验收需在协调好的静默窗口期重启 DSH，让新 helper EXE 生效（已运行实例仍持有旧映像），再在隔离环境验证：单窗口未最小化/最小化主窗、两个 DSH 窗口、多个 owner、仅错误 owner 的动作以及会话切换。该步骤待队长协调，不应由自动化回归擅自触发。

## 已知限制

- 多个可见 DSH 主窗口或多个提醒 owner 时，helper 故意不置前；能否成功聚焦取决于事件所属 renderer 的 `window.focus()`。这是安全的不猜测降级，不保证跨窗口的 OS 级置前。
- `SetForegroundWindow` 的返回值与最终实际前台窗口没有检查；失败原因也没有用户可见提示，helper 的异常仍由既有 `catch` 吞掉。即“保留原卡、原因只写日志”的诊断加强（R3）本轮未实现，当前仍可能静默未置前。若真机确认仍有焦点锁定，应另立诊断增强任务，不应靠增加延时或重复点击掩盖。
- 最终结论以重启后的受控真机复测为准；离线通过不等同于用户桌面已验收。
