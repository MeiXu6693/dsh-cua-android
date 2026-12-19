# Android Use v3 接口约定

执行路径由 DSH 官方 CUA、Android 提供方、Deck 本机 MCP 和 Android 副屏组成。Web 组合包只做装配和界面。模型不能指定连接、身份、授权、回合令牌或目标副屏。

协议 v3 与 Deck 的 `androidUseVersion: 3` 配套发布；插件和 APP 协同升级，不兼容 v1/v2。版本不匹配时插件在调用任何手机工具前直接拒绝（`ANDROID_USE_UNSUPPORTED`），Deck 对旧版本请求返回 `invalid_arguments`，不静默降级、不调用设备。

## 代码边界

| 文件 | 入口 | 负责的工作 |
| --- | --- | --- |
| `lib/index.js` | `apply(ctx, config)` | 检查 Web 开关，装配服务并处理卸载 |
| `lib/cua/provider.js` | `installAndroidProvider(ctx, options)` | 从宿主加载 CUA，检查唯一注册位，用 `installCua` 提供 Android 后端 |
| `lib/cua/guidance.js` | `getAndroidGuidance(kind, capabilities)` | 向模型说明 Android 的限制和错误恢复方式 |
| `lib/session.js` | `createSessionManager(ctx, options)` | 绑定 Agent，在交互回合内申请、保留和释放设备 |
| `lib/cua/channel.js` | `createNativeChannel(binding, dispatch, limits)` | 有长度限制的 JSONL、单条在途请求、取消、关闭 |
| `lib/cua/operations.js` | `createDispatcher(deps)` | 校验操作、选择应用、管理连接句柄和观察结果 |
| `lib/cua/observation.js` | `decodeObservation(payload, target)` 和 `decodeScreenshot(payload, target)` | 复核目标，返回官方状态与 PNG 截图结构 |
| `lib/cua/input.js` | `mapInput(method, params, frame)` 和 `toDeckPoint(point, frame)` | 纯函数，转换坐标、控件引用和动作参数 |
| `lib/transport.js` | `createDeckTransport(options)` | 仅此模块访问本机 MCP，负责签名、响应校验和取消 |
| `lib/handoff.js` | `registerHandoff(ctx, options)` | 仅保留 `mcp__deck_phone__hand_to_user`，支持用户接管与取消 |

## 两个会话同时操作同一块副屏

1. 在 `tools/execute` 的调用链内绑定宿主 Agent。每个 Agent 的通道与句柄互相隔离。`runtime-context` 消息只能沿用已有的交互状态。子代理和非交互回合不能申请。
2. 每一轮首次访问发送 `deck/claimTurn`。Android 端必须对同一副屏原子裁决。占用期间其它会话收到忙碌结果，不能下发动作。客户端的异步上下文只能确定调用方，无法代替设备端裁决。
3. 同轮共享申请，模型思考时保留占用。结束时先取消并等待在途请求，再按令牌发送 `deck/releaseTurn`。同一会话下一轮等释放完成后重申。卸载等待清理。
4. 新回合必须重新观察。写操作在发出前消耗观察结果，网络中断后也不能凭老快照补点。

## 协议与坐标

上行每条请求是 `{id, method, params}`，单条回复是 `{id, result}` 或 `{id, error: {code, message}}`。应用授权、工具定义、程序运行、截图附件和截图到窗口的换算由 [DSH CUA](https://github.com/deepseek-ai/deepseek-harness/tree/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/computer-use/cua) 管理。

下行是经过身份校验的回环 HTTP JSON-RPC。每轮使用设备前要求 `phone/capabilities` 返回 `androidUseVersion: 3` 和所需工具。通过 `phone_list_apps` 查找应用并取得 Deck 提供的 `cuaIdentity`；插件把该身份通过受签名的 `_meta.cuaApplicationId` 随工具调用传给 Deck。主用户的启动参数仅含 `package`，分身才传 `user`。应用发现和选中均不启动，获得授权后才调用 `phone_launch_app`（或发现窗口已打开时返回 `dispatched: false`）。

设备为窗口观察返回 `result.structuredContent.androidUse`。以下数据仅示意字段类型。

```json
{
  "package": "org.example.probe",
  "user": 0,
  "displayId": 3,
  "generation": 5,
  "windowId": "window-2",
  "displayWidth": 1080,
  "displayHeight": 2400,
  "bounds": { "x": 0, "y": 0, "width": 1080, "height": 2400 }
}
```

输入将预期目标放入 `params._meta.androidUse`。v3 设备在下发前复核占用、授权、应用和用户；同一已授权应用在当前副屏内替换原生 Accessibility 窗口是正常导航，自动绑定当前窗口，不需要模型重新 `getWindows()`；主屏、错应用、权限变化和显示重置仍拒绝。插件下发的是逻辑窗口句柄（一次会话内稳定）；底层 `windowId`/`generation`/`geometry` 在观察中更新并按应用目标校验。

状态树的 `@eN` 是目标应用会话内的稳定元素身份，由 core 根据端口带来的匿名/有名字元素结构描述（名称形状、上下文标签、祖先角色/资源路径、位置）跨读屏匹配。执行元素动作（点击、输入、清空等）时，core 先对当前界面做一次新鲜内部观察并重新匹配该身份；找不到或有歧义返回 `ref_expired`（对外 `phone_ref_expired`）而不下发输入，不猜测坐标。`snapshotId` 用于观察/审计关联，不再因模型等待或页面重排而单独使稳定身份过期；只有目标会话重置/应用切换/权限变化才清空身份。

对像素点击，在原生窗口坐标上加窗口偏移，每轴按 `round(pixel * 999 / (size - 1))` 转整数格。纵向负值查看下方，横向负值查看右侧。对角滚动和组合键直接拒绝。截图与树共享同一目标状态：`phone_observe` 的截图路径读取当前状态（peek），不清除或替换最近一次树；无根但只有一个可见应用窗口时，仍可返回截图/几何用于坐标操作，树为空。

### 动态内容与错误语义

动态内容（动画、轮播、时钟、倒计时）在读取期间变化是正常现象，不是目标失效：

- `screenChangedDuringRead` 只作诊断信息保留，不使窗口或返回的树失效；插件不会往树里添加“Content changed while reading”前缀，也不要求模型等待整屏静止。
- 只有应用/显示/授权范围真正变化才返回目标类错误：`phone_target_changed`、`phone_permission_changed`、`TARGET_MISMATCH`。恢复正常方式是确认/重新打开授权应用；同一应用换窗不要求重新列窗口。`phone_screen_changed` 仅保留为兼容性错误码。
- 元素在当前界面找不到、有歧义或已消失返回 `ref_expired`/`phone_ref_expired`；应只重新读一次树并使用新的 @e 编号，不能自动改点旧坐标或重放输入。
- 应用尚未就绪返回 `phone_app_not_ready` 或 `phone_metadata_unavailable`：等待后只调用一次 `getState()`（或 `app.launch()` 仅在应用确实未打开时），不再 `getWindows()` 循环。
- 派发前拒绝返回 `dispatched=false`，插件不留下“未确认动作”；只有结果未知（网络中断、超时等）才保留未确认标记，且不自动重放。`task_paused` 表示用户打断或任务暂停，模型应停止输入并等待下一条用户消息。

`dispatched` 仅代表已经下发。验证一次点击需要对同一目标重新读取并比对页面状态。接管请求沿用可信 `execution.callId` 作为 JSON-RPC 请求和取消的关联标识，以便 Bridge 卡片找到正确的用户等待请求。

## 跟进上游

从宿主解析 peer 依赖。开发环境锁定验证版本。升级时先在干净环境运行 `npm ci --ignore-scripts` 和 `npm test`，再用目标宿主实测提供方注册、授权、取消、截图及坐标。在目标 Deck 设备上重新验证副屏隔离与页面变化。宿主公开接口不兼容时调整适配层并更新 peer 范围，无须维护 DSH 源码分支。
