# Android Use

`dsh-cua-android` 将用户在 Deck 选择的 Android 屏幕接入 [DSH Computer Use](https://github.com/deepseek-ai/deepseek-harness/tree/main/packages/computer-use)。宿主提供应用授权、工具和截图坐标处理。本插件负责受权回合、Android 窗口与输入转换。

## 使用

Deck 通过 Android Use 组合包安装提供方。请先更新到支持组合包顶层注册的 [Deck 正式版](https://github.com/MeiXu6693/dsh-deck/releases/latest)（0.1.128 或更高版本），再更新 Android Use。启用组合包和宿主的自动电脑操作功能，在 Deck 设置中完成手机控制连接。用真实用户消息发起操作。选择应用时由 DSH 询问授权。接管、登录和系统授权可能需要用户在手机上完成。

操作屏幕由用户在「Android 设备与权限」中选择，默认使用副屏。提供方只接收宿主返回的屏幕标识，不向模型提供切屏参数。主屏截图需要 Android 14 或更高版本。

每回合按设备实际返回的能力开放方法。只有应用查询或只读窗口时仍可使用对应功能。优先使用窗口树上的唯一目标，有截图能力且需要时再查看截图。跨应用、切换 Android 用户、切换操作屏幕或副屏被重建时应重新确认目标。操作结果未知时停止重放，观察现状或请求用户接管。文字替换、光标插入与按键的用法见[接口约定](docs/protocol.md)。

## 接入与开发

顶层组件依赖 Deck 提供的 `deckPhoneBridge`。宿主开启自动电脑操作并提供 `cuaEnabled` 和 `computerUse` 后，组件才建立传输并注册工具。关闭后释放传输、控制权及提供方注册。入口通过官方 `installCua` 注册。同一宿主已经有提供方时会保留它。`enabled: false` 禁用本插件。默认使用上游预设，`cua` 配置交给上游 `CuaConfig` 校验。手机端点和凭据由宿主在启动时传入，不能在插件配置或环境变量中填写。

```sh
npm ci --ignore-scripts
npm test
```

[包清单](package.json) 声明宿主提供的依赖，[锁文件](package-lock.json) 固定测试环境。测试运行真实 DSH 接口，用回环测试服务模拟 Android。设备权限、厂商差异、副屏与实际输入还需要在手机上验收。

参阅[协议与扩展边界](docs/protocol.md)和[Deck 设计原则](https://github.com/MeiXu6693/dsh-deck/blob/main/docs/dev/architecture.md)。
