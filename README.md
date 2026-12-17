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

每个交互回合首次使用设备时调用 `phone/capabilities` 协商 Deck 版本：必须声明 `androidUseVersion: 1` 且提供全部所需手机工具，否则直接拒绝，老版 Deck 不会收到启动、观察或输入请求。每轮操作使用 `tools/call` 返回的 `structuredContent.androidUse` 作为可信窗口元数据，并在下一次调用时通过 `_meta.androidUse` 携带预期目标和代次；设备端在执行前复核 `displayId > 0`、包名、用户、窗口与代次。

当 Deck 只提供 `phone_observe` 时，截图从该方法读取并严格检查目标窗口的 PNG。专用 `phone_screenshot` 可用时优先使用。缺图、窗口变化或尺寸不符都拒绝返回，不能重试已下发的写操作。

## 支持的方法

提供方只声明并实现以下 CUA 方法：

`getCapabilities`、`listApps`、`findApps`、`getApp`、`launchApp`、`listWindows`、`getState`、`screenshot`、`click`、`scroll`、`setValue`、`pressKey`。

- 只操作已授权应用在当前副屏（`displayId > 0`）上的窗口；设备能力必须声明 `androidUseVersion: 1`，观察结果必须携带真实窗口代次与几何信息。
- Deck Web 组合包使用官方 `ui-cua` 开关和 `cuaEnabled` 生命周期。应用授权由 [DSH CUA](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/computer-use/cua/README.zh.md#permission-controls) 统一询问并按 profile 保存。设备开关不会自动授权应用。普通拒绝只限本次，已保存的允许或拒绝可在「手机连接 → 已保存的应用权限」点「再次询问」。不读写本地授权文件，不使用 `allowedApps` 维护另一套决策。
- `getApp` 只选择应用并返回可信授权元数据；审批通过后由官方 CUA 调用 `launchApp`。显式 `app.launch()` 兼容 `{ dispatched: true }`。
- 截图只接受目标窗口整图（尺寸必须等于窗口 bounds）；受保护页面、错窗、旧代次、旋转或读取中变化的屏幕会被拒绝。
- 输入只支持普通左键点击、单轴滚动、整框替换 `setValue`（空串清空）和 `pressKey('Back')`；不开放 `typeText`、`paste`、组合键、任意手势或系统命令。
- 每个 Agent 独立绑定会话和 NativeChannel；任何动作前先申请本回合手机租约，写动作不自动重试，动作结果需要重新观察确认。
- `mcp__deck_phone__hand_to_user` 沿用同一会话绑定与租约。

## 标准调用与排障

标准预设使用宿主 CUA 的编程入口 `cua_run_code`，程序内的全局 `cua` 对象提供上表的方法。不要显式设置 `agentPreset: false`；只有需要模型直接调用原始 `cua` 工具时才使用它，而且原始调用的 `params` 必须由模型生成 JSON 对象（例如 `{"method":"getCapabilities","params":{}}`）。模型把 `params` 生成为字符串时，宿主会在调用 provider 之前拒绝该调用，这不是 Android 或应用拒绝。

CUA 的 `workspace-write` 程序运行在宿主提供的 Linux 沙箱中。Appine 需要 guest 内可用的 `bwrap`（Alpine `bubblewrap`），探测遵循宿主 Linux 后端：先 Bubblewrap，再 Landlock。沙箱不可用时程序不会启动，错误为 `sandbox-unavailable`，不要改用无隔离 runner 或降低权限来绕过。

排障时先确认宿主 CUA 版本支持当前 DSH，再检查：

- 标准会话的实际工具表应包含 `cua_run_code`，不应直接暴露原始 `cua` 或底层 `phone_*`。
- `bwrap` 探测需要 5 秒内成功；检查 guest 内 `command -v bwrap`、`bwrap --version` 和探测的退出码/耗时。
- 原始模式会记录启动告警；API 或设备调用失败可能发生在 CUA 参数校验、应用授权、会话租约或 Android 执行层，需分别查看宿主错误码和设备能力响应。

### 应用授权等待失败

`getApp` 的授权确认由官方 DSH CUA / User Questions 在提供方返回应用候选之后发起。Android 提供方不伪造、不改写或吞掉审批错误，也不在 `lib/session.js` 或提供方内拦截同轮重复 `getApp`。提供方无法可靠观察审批结果或外层 PTC 超时，因此通过 `getAndroidGuidance` 告知模型：选择应用前简要提示可能出现确认卡；未回答、取消、明确拒绝、授权不可用、外层超时或结果未知时停止该应用操作，不在同轮延长预算、重新申请、扫描应用列表、尝试其他工具或自动打开接管卡；超时或结果未知时说明未确认并等待用户明确要求继续；仅在用户明确要求调试时才排查宿主、环境、配置或源码。普通 PTC API 用法错误可在 CUA 内纠正，不与审批等待或过期快照混同。

目标宿主 0.3.0-rc.3 的公开错误分类：`APP_ACCESS_DENIED`（明确拒绝或取消审批）、`APP_ACCESS_TIMED_OUT`（等待未回答超时）、`APP_APPROVAL_UNAVAILABLE`（无可用审批者或委派任务）、`APP_ACCESS_REVOKED`；审批被外层取消或超时中止时可见 `ASK_ABORTED`（消息为 `ask_user_question was aborted before the user answered`）。`approvalTimeoutMs` 仅在 `ui-cua` 挂载且未被设为 `false` 时生效；未挂载 `cuaInputPreference` 时会等待到外层超时，首次使用说明在同一次调用中被关闭后，后续批准也不设内层超时，因此不能假定默认 30 秒始终生效。

## 测试

插件测试从本包公开入口（`dsh-cua-android`）和 `node_modules` 中的真实宿主包加载：

```bash
cd dsh-cua-android
npm install --ignore-scripts
node --test test/*.test.mjs
```

测试只使用本机临时回环服务和隔离测试替身，不包含真实凭据、设备标识或会话内容。`@deepseek-ai/*` 宿主包只在 `peerDependencies` 与 `devDependencies` 声明，不会随本插件打包。
