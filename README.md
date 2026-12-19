# dsh-cua-android（Android Use）

`dsh-cua-android` 是 DSH Computer Use 的 Android 提供方插件。它通过本机已认证的 Deck `/mcp` 端点，将官方 CUA 的应用、窗口、观察和输入调用转发到 Android 副屏，并复用宿主的审批、工具注册、截图附件和坐标处理。

[架构、函数签名和协议](docs/protocol.md)

本仓库提供开发预览。联调需要支持 Android Use v1 的 Deck 和上游 DSH 0.3.0-rc.3，不能用旧版 Deck 或同名 npm 占位包替代。

## 依赖与加载

插件不内嵌官方 CUA。运行环境需要由宿主提供：

- `@deepseek-ai/dsh-cua`（`0.3.0-rc.3` 系列）
- `@deepseek-ai/dsh-computer-use`
- `@deepseek-ai/dsh-mcp-client`

以上均为 `peerDependencies`，由宿主的安装位置解析；测试环境可注入真实宿主模块实例，不会打包第二份 CUA。

## 启用配置与 Deck 版本协商

插件只有在 `DECK_WEB_PHONE_BINDING=1` 且配置完整时启用；默认缺省、`enabled: false`、`webBinding: false` 或配置不完整时不会访问设备，也不注册工具。支持通过环境变量或插件配置传入：

- `DECK_WEB_PHONE_BINDING=1`：显式开启 Android Use（缺省不开启）
- `DECK_PHONE_MCP_URL` / `url`：`http://127.0.0.1:<port>/mcp` 或 loopback 地址
- `DECK_PHONE_MCP_AUTH` / `authorization`：Deck 端点 Bearer 授权
- `DECK_WEB_HOST_ID` / `webHost`：受信 Web Host 标识
- 可选 `cua`：传给宿主 `CuaConfig` 的配置
- 可选 `handoffTool`：预先发现的原 `hand_to_user` 工具描述

配置与密钥只存在于 Node 侧，不会暴露给前端。

每个交互回合首次使用设备时调用 `phone/capabilities` 协商 Deck 版本：必须声明 `androidUseVersion: 3` 且提供全部所需手机工具，否则直接拒绝。每轮操作使用 `tools/call` 返回的 `structuredContent.androidUse` 作为可信窗口元数据，并在下一次调用时通过 `_meta.androidUse` 携带目标元数据；v3 设备端以应用/用户/会话为主绑定，同一应用在当前副屏内替换原生窗口（同样的前台应用）时自动跟随，不要求模型重新列窗口；跨应用、权限撤销和显示重置仍拒绝。

当 Deck 只提供 `phone_observe` 时，截图从该方法读取并严格检查目标窗口的 PNG；专用 `phone_screenshot` 可用时优先使用。截图只读取当前目标状态（peek），不会清空或作废最近一次元素树；截图与树共享同一授权应用目标。无无障碍根但只有一个可见应用窗口时，目标元数据仍可用于截图/坐标操作，树为空并提示加载。缺图、尺寸不符或目标改变仍拒绝返回，不能重试已下发的写操作。

## 支持的方法

提供方只声明并实现以下 CUA 方法：

`getCapabilities`、`listApps`、`findApps`、`getApp`、`launchApp`、`listWindows`、`getState`、`screenshot`、`click`、`scroll`、`setValue`、`pressKey`。

- 只操作已授权应用在当前副屏（`displayId > 0`）上的窗口；设备能力必须声明 `androidUseVersion: 3`，观察结果携带可信窗口几何。对外窗口句柄是该应用会话的逻辑句柄，不因底层 Accessibility 窗口重建而失效。
- `getApp` 只选择应用并返回可信授权元数据；审批通过后由官方 CUA 调用 `launchApp`。显式 `app.launch()` 兼容 `{ dispatched: true }`。
- 截图只接受目标窗口整图（尺寸必须等于窗口 bounds）；受保护页面、错窗口/应用、尺寸不符会被拒绝；读取期间动画或时钟变化不影响截图和目标；截图不会让已有树或元素身份失效。
- 元素 id 是稳定身份，匿名图标由设备侧的结构路径/上下文/位置证据在动作时对新鲜界面重新解析；插件不做本地坐标猜测或长时重试。树里找不到元素时返回 `ref_expired`，不会派发或改点坐标。
- 输入只支持普通左键点击、单轴滚动、整框替换 `setValue`（空串清空）和 `pressKey('Back')`；不开放 `typeText`、`paste`、组合键、任意手势或系统命令。一次输入派发后，需要成功观察（树或截图）才能发送下一次输入，避免在未确认状态上重放。
- 每个 Agent 独立绑定会话和 NativeChannel；任何动作前先申请本回合手机租约，写动作不自动重试，动作结果需要重新观察确认。
- `mcp__deck_phone__hand_to_user` 沿用同一会话绑定与租约。

## 标准调用与排障

标准预设使用宿主 CUA 的编程入口 `cua_run_code`，程序内的全局 `cua` 对象提供上表的方法。不要显式设置 `agentPreset: false`；只有需要模型直接调用原始 `cua` 工具时才使用它，而且原始调用的 `params` 必须由模型生成 JSON 对象（例如 `{"method":"getCapabilities","params":{}}`）。模型把 `params` 生成为字符串时，宿主会在调用 provider 之前拒绝该调用，这不是 Android 或应用拒绝。

CUA 的 `workspace-write` 程序运行在宿主提供的 Linux 沙箱中。Appine 需要 guest 内可用的 `bwrap`（Alpine `bubblewrap`），探测遵循宿主 Linux 后端：先 Bubblewrap，再 Landlock。沙箱不可用时程序不会启动，错误为 `sandbox-unavailable`，不要改用无隔离 runner 或降低权限来绕过。

排障时先确认宿主 CUA 版本支持当前 DSH，再检查：

- 标准会话的实际工具表应包含 `cua_run_code`，不应直接暴露原始 `cua` 或底层 `phone_*`。
- `bwrap` 探测需要 5 秒内成功；检查 guest 内 `command -v bwrap`、`bwrap --version` 和探测的退出码/耗时。
- 原始模式会记录启动告警；API 或设备调用失败可能发生在 CUA 参数校验、应用授权、会话租约或 Android 执行层，需分别查看宿主错误码和设备能力响应。

## 测试

插件测试从本包公开入口（`dsh-cua-android`）和 `node_modules` 中的真实宿主包加载：

```bash
cd dsh-cua-android
npm install --ignore-scripts
node --test test/*.test.mjs
```

测试只使用本机临时回环服务和隔离测试替身，不包含真实凭据、设备标识或会话内容。`@deepseek-ai/*` 宿主包只在 `peerDependencies` 与 `devDependencies` 声明，不会随本插件打包。
