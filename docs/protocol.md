# Android Use 接口约定

## 会话绑定与断开

工作区路径只参与会话一致性检查，回环 HTTP 请求头不传路径。能力返回 `unavailableReason=accessibility_disconnected` 时，可用的只读工具仍保留。无可用工具或调用已失效的基础操作时，提示用户重新开启无障碍，恢复后重新获取能力。

同一轮的并发调用共用一次正在进行的控制权申请。同一个宿主按手机连接排队，前一回合的操作和释放完成后才轮到下一个会话。等待不计入原生操作或程序的执行时限，没有总超时。若手机仍被其他宿主或 SDK 占用，只有队首使用同一个令牌重新申请控制权。取消最后一个等待请求、结束回合或断开连接会退出等待。

交接时，`getApp` 依旧由 DSH 核对授权并按需启动应用。它内部的 `getCapabilities` 不消耗交接提示。单独查询能力时，结果会附带交接说明。其他排队操作返回 `phone_control_changed`，说明原操作未执行，助手需要核对应用和当前画面。旧的点击、输入和接管请求都不会自动补做。

单次申请通信超时、手机未连接或通道关闭时，所有等待者收到原错误，插件清理旧令牌。后续独立调用等清理完成后重新检查当前回合和连接，再申请控制权。重连后的通道不能沿用断开前的控制权。插件不会重放原操作，明确拒绝也不会触发重新申请。

仅能请求窗口文字时，`permissions.accessibility` 为假。DSH 的 `systemInput` 是主机策略，本轮实际动作取决于 `methods` 和 `supportedKeys`。手机返回 `phone_setup_required` 时应提示用户检查授权，不再循环查窗口。

编号单击沿用 DSH 的系统输入策略。宿主完成所需审批后，由提供方把本次明确选择的系统输入放在签名元数据 `refSystemInput` 中。默认值为假。仅在用户允许的手机窗口内、目标编号有效且没有可点击节点时，设备才可按该编号单击一次。禁止自动重放、猜坐标或把审批结果应用到其他操作。

## 分工

- [插件入口](../lib/index.js) 取得宿主创建的传输，向现有注册表安装一个 Android 提供方。宿主的 [CUA](https://github.com/deepseek-ai/deepseek-harness/tree/main/packages/computer-use/cua) 负责工具、授权问题、持久化决定、取消和调用者看到的对象接口。
- [会话管理](../lib/session.js) 只允许当前交互回合。子代理、后台触发、过期会话和其他宿主不能借用该授权。并发申请复用同一回合，结束时取消未完成调用并释放设备。
- [通道](../lib/cua/channel.js) 收发上游协议帧。[调度](../lib/cua/operations.js) 在首次调用前协商设备能力，把签名应用身份、回合与观察关联起来。[传输](../lib/transport.js) 限制回环地址、RPC 和工具，对内部元数据签名。凭据、用户会话与设备地址不要写入日志。
- Android 在实际观察和输入前再次验证设备权限、目标和控制权。首次协商确认设备支持[人工交接](../lib/handoff.js)后，DSH 通过 `tools.include` 在下一步向同一 Agent 提供 `hand_to_user`。撤权、换轮或切换设备都会重新判断，原调用的取消和等待语义保持不变。应用审批由 DSH 管理。决策和补充文字沿用 DSH 问答。需要用户动手时，一次接管调用一直等待到交还、取消或超时。交还后先观察当前画面，不另问一次是否完成。

## 一次操作

先读 `await cua.getCapabilities()`。提供方用本回合设备返回的工具集限定方法，同步给上游对象和派发器。只有应用查询时可以列出和查找应用。拿到启动能力后可选应用。只读窗口能列出窗口和读树。截图、输入、人工接管分别看设备实际能力。启动请求只有派发回执时，等窗口观察后再确认。

1. 使用 `cua.findApps(query)` 获取精确 ID，把一个 ID 传给 `cua.getApp(id)`。授权身份以 Android 返回的安装身份为准。无法确认签名时只允许临时决定。上游在批准后按需要启动应用。应用句柄只代表已选择的身份。运行状态每次取自设备，启动回执丢失时先确认是否已有窗口。
2. 用 `app.getWindows()` 获取逻辑窗口，再用 `await app.getWindow(windowId)` 打开。每次列举都用签名元数据 `windowOnly` 查询设备，只返回几何信息。无可用窗口时返回空列表，权限或目标错误继续上报。列表不能授权输入，也不能解除结果不明的输入保护。`cua.getState()` 列出应用。操作前必须显式读取窗口。
3. 优先读取 `win.getAccessibilityTree()`。元素引用保留 `@`，去掉显示用的方括号。无法区分目标时可读 `win.getScreenshot()`。坐标取返回图像中的像素，由上游转换一次。相同窗口截图保留树，换窗后重新读取。
4. 执行一次操作后检查设备实际状态。派发回执只说明动作是否送出。缺少回执、超时、取消、权限或目标变化都不能当作允许重试。旧引用失效时重新定位，不能猜测坐标。同一应用内导航可以在下一次观察时更新窗口。换应用、换用户或换副屏则重新选取目标。

在同一回合从 A 切换到 B 后，要返回 A，仍用 A 的完整 ID 调用 `getApp`。Deck 的读窗请求绑定到当前手机目标。确认 B 已启动后，提供方会在下次显式选择 A 时更新已失效的绑定，避免用 A 的旧窗口探测 B。只查询应用列表、拒绝审批或仅收到启动派发回执，都不会确认切换。旧应用中结果不明的输入仍需核实。重新选取后用新的句柄列窗、读树，再决定是否操作。

## 前台与控件动作

- DSH 在系统输入同意后可调用 `activate`。已授权窗口仍在时只核对窗口，切走时用原来的启动能力恢复该应用。恢复后必须重新观察，旧引用和坐标失效。缺少派发回执时不自动重放输入。
- 设备声明 `nativeClick` 时，窗口支持 `listActions`、`getActionSchema`、`invoke` 和 `performAction`。动作以当前控件为准。默认点击 `ACTION_CLICK`、上下文点击 `ACTION_CONTEXT_CLICK`、长按 `ACTION_LONG_CLICK` 分别执行，均无参数。右键只对有上下文动作的控件编号生效，长按须明确选择。没有默认动作时 `invoke` 返回 `dispatched: false`。文字框仍用 `setValue`。禁止把控件动作降级成物理点击。

## 文字与按键

- `await win.setValue(id, text)` 替换指定字段，空串清空。设备明确支持焦点插入时，`await win.typeText(text)` 在已确认的光标或选区插入。该调用不传元素引用，无法定位时停下。
- 仅使用 `getCapabilities` 返回的 `supportedKeys`。只有 Back 时用 `await win.pressKey("Back")` 返回。支持编辑键时还可以用 Enter、Backspace、Delete、Tab、Space、Escape、方向键和翻页键。回车可能提交，先读回内容并遵守确认要求。组合键及系统按键不开放。

## 修改协议时

支持的方法、输入约束和 Agent 提示分别由 [operations.js](../lib/cua/operations.js)、[input.js](../lib/cua/input.js) 和 [guidance.js](../lib/cua/guidance.js) 定义。设备端的 [PhoneCapabilities](https://github.com/MeiXu6693/dsh-deck/blob/main/core/src/main/kotlin/com/meixu6693/dshdeck/core/harness/PhoneCapabilities.kt) 从实际工具集合生成能力响应。扩展时先核对上游对象接口，再通过[宿主集成](../test/integration.test.mjs)与[对象接口测试](../test/ptc-bridge.test.mjs)覆盖成功、授权失败、取消和不确定结果。

## 接管交还时的观察

`hand_to_user` 仍是唯一接管动作。默认 `observation: "screenshot"`，模型可选 `"tree"`。设备没声明截图能力时改读树。选项只在插件内消费，旧版 App 接收的仍是原接管参数。

DSH 的 `windowRead` 成功回执只为本轮保留应用和窗口句柄。交还成功后，插件经原 Agent 可用的 `cua` 或 `cua_run_code` 读取该窗口，沿用宿主审批、控件校验、图像附件与坐标换算。待处理期间不读取。没有已核验的窗口、授权或工具时只说明缺口。取消、跳过、超时和过期回合不取图。已交还和业务已完成分别判断。

模型在原接管结果看到观察。手动选择的页面可直接用于判断进度，点击控件前仍需有效的最新引用。新一轮没有旧会话的观察。观察本身不启动应用、不改焦点、不重发动作。

## 错误码与提示

- App 用固定目录描述设备事实。插件只信任设备错误中的受控 `agentMessage`，不把原始 `message`、页面文字或应用名称拼成指令。未知错误保留错误码。重试提示只约束原动作。
- 本机和远程共用同一派发器。交还使旧观察失效。只有收到 `manual_control_changed` 的窗口查询、读树和截图，才可在同一回合、同一授权和原屏幕上补读一次。取消、换回合或其他错误不触发补读。启动、输入和交接都不重放。
- 设备的 `phone_target_changed` 与插件的 `TARGET_MISMATCH` 都不能证明应用离开前台。插件在移除旧句柄时，告知调用者用原用户和包名的精确 ID 重新选择一次，由 DSH 复核授权和是否需要打开。仍有未核实操作时保留原保护，只核实结果。
- 插件自身产生的协议/观察错误（如 `STALE_SNAPSHOT`、`NEEDS_OBSERVATION`）仍由插件生成说明；上游 host 负责应用访问和系统输入审批。
- 能力响应的 `errorCatalogVersion` 对应 App 错误目录版本。
