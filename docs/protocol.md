# Android Use v1 接口约定

执行路径由 DSH 官方 CUA、Android 提供方、Deck 本机 MCP 和 Android 副屏组成。Web 组合包只做装配和界面。模型不能指定连接、身份、授权、回合令牌或目标副屏。

## 代码边界

| 文件 | 入口 | 负责的工作 |
| --- | --- | --- |
| `lib/index.js` | `apply(ctx, config)` | 检查 Web 开关，装配服务并处理卸载 |
| `lib/cua/provider.js` | `installAndroidProvider(ctx, options)` | 从宿主加载 CUA，检查唯一注册位，用 `installCua` 提供 Android 后端 |
| `lib/cua/guidance.js` | `getAndroidGuidance(kind, capabilities)` | 向模型说明 Android 的限制与授权等待失败边界 |
| `lib/session.js` | `createSessionManager(ctx, options)` | 绑定 Agent，在交互回合内申请、保留和释放设备 |
| `lib/cua/channel.js` | `createNativeChannel(binding, dispatch, limits)` | 有长度限制的 JSONL、单条在途请求、取消、关闭 |
| `lib/cua/operations.js` | `createDispatcher(deps)` | 校验操作、选择应用、管理句柄和观察结果 |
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

下行是经过身份校验的回环 HTTP JSON-RPC。每轮使用设备前要求 `phone/capabilities` 返回 `androidUseVersion: 1` 和所需工具。通过 `phone_list_apps` 查找应用。交互回合的应用条目可携带 `cuaIdentity: {id, persistable}`。Deck 由 Android 用户、包名和签名证书摘要派生 ID，不发送证书。无法核验签名时使用临时 ID 并禁用记住选项。旧端缺少该字段时保留会话模式和原设备校验。宿主选中句柄并批准后，提供方将该 ID 附加到签名请求的 `params._meta.cuaApplicationId`。该值仅用于核对应用身份，不是授权令牌，不能从模型参数复制。设备只在可信提供方通道、有效交互令牌、租约和当前目标一致时采用宿主审批，系统命令不适用。

主用户的启动参数仅含 `package`，分身才传 `user`。应用发现和选中均不启动，获得授权后才调用 `phone_launch_app`。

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

输入将预期目标放入 `params._meta.androidUse`。设备必须在下发前复核占用、授权和目标。主屏、错包、错代、错窗和旧快照都要拒绝。状态树优先使用带 `snapshotId` 的控件引用。对像素点击，在原生窗口坐标上加窗口偏移，每轴按 `round(pixel * 999 / (size - 1))` 转整数格。纵向负值查看下方，横向负值查看右侧。对角滚动和组合键直接拒绝。

Web 端没有 `phone_screenshot` 时，截图请求使用 `phone_observe`，在签名的 `params._meta` 中设置 `captureOnly: true` 并提交预期窗口。设备通过不登记节点的只读观察核对目标，裁剪窗口 PNG，响应携带 `snapshotPreserved: true`。仅当响应属于同一应用、窗口和代次且不携带新树或快照时，插件才保留原元素引用。旧设备可能忽略标记，此时仍须重新取树。切换窗口、观察报错或输入下发后不可复用旧引用。验证失败时只读取当前界面，不自动重放点击。

`dispatched` 仅代表已经下发。验证一次点击需要对同一目标重新读取并比对页面状态。接管请求沿用可信 `execution.callId` 作为 JSON-RPC 请求和取消的关联标识，以便 Bridge 卡片找到正确的用户等待请求。

## 应用授权等待与错误边界

`getApp` 的授权询问发生在提供方返回候选应用及其授权元数据之后，由官方 CUA 与 User Questions 处理；提供方不伪造、不改写或吞掉审批超时、取消、拒绝、不可用等错误。`APP_ACCESS_DENIED`、`APP_ACCESS_TIMED_OUT`、`APP_APPROVAL_UNAVAILABLE`、`APP_ACCESS_REVOKED` 及外层取消时的 `ASK_ABORTED` 都属于宿主公开结果。`lib/session.js` 只维护交互回合状态与设备租约，不观察审批结果或外层 PTC 超时，也不拦截同轮重复申请。模型侧停止、等待和禁止擅自排查的行为边界由 `lib/cua/guidance.js` 提供，并应与实际生效的标准预设 persona 一起验证。

## 跟进上游

从宿主解析 peer 依赖。开发环境锁定验证版本。升级时先在干净环境运行 `npm ci --ignore-scripts` 和 `npm test`，再用目标宿主实测提供方注册、授权、取消、截图及坐标。在目标 Deck 设备上重新验证副屏隔离与页面变化。宿主公开接口不兼容时调整适配层并更新 peer 范围，无须维护 DSH 源码分支。
