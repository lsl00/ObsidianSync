# Obsidian 插件开发笔记

这份笔记整理 Obsidian 插件开发的常用 API、兼容性边界、调试和发布流程，以及涉及文件同步时的并发处理原则。

## 从源码到可安装插件

- 新项目可以从官方 TypeScript 示例起步。入口通常是 `src/main.ts`，默认导出一个继承 `Plugin` 的类。构建时把业务代码和需要的依赖打包成 CommonJS 格式的 `main.js`，把 `obsidian` 标记为 external，由宿主提供。开发依赖里的 `obsidian` 版本决定可用的类型声明，运行时兼容性仍取决于宿主版本。 [官方开发教程](https://docs.obsidian.md/plugins/build)
- `manifest.json` 的 `id` 用作插件目录名，发布后应保持稳定。`version` 使用 `x.y.z`，`minAppVersion` 按实际依赖的最低宿主版本填写。移动端若依赖不可用的 Node.js 或 Electron API，应设置 `isDesktopOnly: true`，或者隔离桌面功能并测试移动端路径。 [Manifest](https://docs.obsidian.md/manifest) · [移动端开发](https://docs.obsidian.md/Plugins/Getting%20started/Mobile%20development)
- 手工安装时，把 `main.js`、`manifest.json` 和可选的 `styles.css` 放进 `<vault>/<配置目录>/plugins/<id>/`。配置目录默认为 `.obsidian`，插件代码需要访问它时使用 `app.vault.configDir`。在设置里启用第三方插件，修改 manifest 后重启 Obsidian 再验证。 [官方开发教程](https://docs.obsidian.md/plugins/build)

## 常用 API 与边界

| 需求 | 实现方式 |
| --- | --- |
| 命令、工具栏、通知 | `addCommand`、`addRibbonIcon` 和 `Notice`。开关有当前状态和可访问名称，保留键盘操作入口。 |
| 侧栏或自定义窗格 | `registerView` 注册 `ItemView`，由 `WorkspaceLeaf` 承载。依赖布局就绪的初始化放到 `workspace.onLayoutReady`。切换文件和重开窗格时重新绑定所需状态。 |
| 生命周期 | 用 `registerEvent`、`registerDomEvent`、`registerInterval` 注册资源。用 `addChild` 管理子组件。对 `ResizeObserver`、自建定时器和方法拦截，显式保存清理逻辑。重渲染列表时清理旧条目的 Markdown 渲染组件。 |
| 插件设置 | 用 `loadData`、`saveData` 和 `PluginSettingTab`。加载时合并默认值并校验路径等外部输入。需要支持 Obsidian 1.13.0 之前版本时，使用传统的 `display()` 与 `Setting`。 |
| 普通文件 | 优先走 `app.vault`。Markdown 的读改写用 `vault.process`，编辑时基于回调收到的当前正文。只有确需隐藏文件或低层路径操作时才用 adapter。二进制文件用对应的二进制接口。 |
| 改名与链接 | 用 `fileManager.renameFile` 移动文件，链接的更新受用户设置影响。用 `parseLinktext` 拆开目标与子路径，再用 `metadataCache.getFirstLinkpathDest(path, sourcePath)` 按引用来源解析。 |
| Markdown、链接与公式 | 用 `MarkdownRenderer.render(app, markdown, element, sourcePath, component)`。传入 Markdown 所在的路径以解析相对链接、嵌入和双链，渲染由 Obsidian 处理，包括单 `$` 和双 `$$` 公式。 |
| HTTP / WebDAV | 优先从 `requestUrl` 做跨端验证。它绕过浏览器 CORS 限制，调用时可用 `throw: false` 并自己判断 HTTP 状态。自定义 WebDAV 方法、认证、重定向和二进制传输仍需在目标平台实测。 |

[生命周期](https://docs.obsidian.md/plugins/guides/lifecycle-management) · [设置](https://docs.obsidian.md/plugins/ui/settings) · [Vault](https://docs.obsidian.md/Plugins/Vault) · [requestUrl](https://docs.obsidian.md/Reference/TypeScript%20API/requestUrl) · [插件自查清单](https://docs.obsidian.md/oo/plugin)

## 调试、验证和发布

1. 使用临时 vault 和独立的 Electron 用户数据目录，把构建产物复制进去再启用插件。这样可以测试重启、禁用再启用、同步和截图，同时隔离日常 vault 的文件和设置。
2. 本机 AppImage 路径是 `/home/lishuliang/Downloads/Obsidian.AppImage`，启动时带 `--password-store=basic`。需要在 Linux 无头自动化时，可在临时目录用 AppImage 的 `--appimage-extract` 解包，再运行里面的 `obsidian`。以下是已有解包目录时的示例。保持远程调试端口仅供本机测试使用。

   ```bash
   profile="$(mktemp -d /tmp/obsidian-plugin-profile.XXXXXXXX)"
   ./squashfs-root/obsidian \
     --user-data-dir="$profile" --password-store=basic \
     --ozone-platform=headless --disable-gpu \
     --remote-debugging-port=39281
   ```

3. Playwright 可以通过 CDP 连接 Electron 实例，验证实际交互和截图。纯逻辑用单元测试覆盖。涉及文件系统、工作区和渲染的改动在隔离 vault 里验证，并记录实测宿主版本。声明移动端支持前，至少在目标移动平台上验证关键流程。
4. 发布前检查 manifest 的版本、最低宿主版本和构建依赖。GitHub Release 的 tag 与 manifest 版本一致，直接附上 `main.js`、`manifest.json` 和可选的 `styles.css`。ZIP 可以同时提供给手工安装者。需要为较老版本宿主保留兼容发行时，维护 `versions.json`。提交到社区目录前检查说明、许可和实测平台。 [发布与提交](https://docs.obsidian.md/Plugins/Releasing/Submit%20your%20plugin) · [版本兼容](https://docs.obsidian.md/versions)

## 文件同步与 WebDAV

### 文件比较与冲突

同步时比较本机内容、远端内容和上一次确认两端一致的版本。用哈希表示内容相等，用远端强 ETag 约束更新请求。修改时间可以辅助筛选扫描对象，跨设备时钟偏差和时间精度会影响其可靠性。

| 场景 | 建议行为 |
| --- | --- |
| 首次同步，只有一侧有文件 | 复制到另一侧。 |
| 首次同步，两侧同路径且内容不同 | 保留两个版本并提示，等待人工处理。 |
| 有基线，只有一侧发生编辑 | 把编辑同步到另一侧，写入前重新校验被写入的一侧。 |
| 两侧都变更，最终内容相同 | 更新共同基线。 |
| 两侧都编辑，内容不同 | 保留两个版本并提示。需要确定原路径保留哪一版，以及冲突副本是否自动上传。 |
| 一侧删除，另一侧仍是基线 | 可按删除策略传播。删除传播应有明确策略，并使用可恢复的删除方式。 |
| 一侧删除，另一侧编辑 | 保留编辑版并报告删除冲突。 |
| 两侧都删除 | 在确认枚举完整且两侧都不存在后更新基线。 |

冲突副本需要稳定命名并可重复执行，避免网络中断后重试时每次生成一份。同步状态按 vault 与远端根路径隔离，并记录每个文件的已确认基线。首次连接或状态丢失后按首次同步处理。重命名可在文件级别表现为新路径创建加旧路径删除，但需要先决定删除策略，并测试改名与离线编辑并发时的结果。

### WebDAV 的并发安全

- 用 `PROPFIND Depth: 1` 枚举目录，按 XML 命名空间解析 `207 Multi-Status` 的每项和每组属性状态。路径按段编码，确认返回的 `href` 落在配置的远端根路径下。枚举失败、权限不足或 XML 无法解析时中止相关操作，不能据此推断文件已删除。 [RFC 4918](https://www.rfc-editor.org/rfc/rfc4918.html#section-9.1)
- 新建用 `If-None-Match: *`，覆盖或删除现有文件用 `If-Match` 与已观察到的强 ETag。收到 `412` 重新读取并判定冲突。客户端先读后直接写会留下竞态窗口。连接测试需要在专用临时目录里主动提交已过期或错误的条件，再确认目标内容未被改动。如果服务器接受了违背条件的写入，应停用该远端的覆盖与删除，直到确认有安全的写入策略。 [RFC 9110 条件请求](https://www.rfc-editor.org/rfc/rfc9110.html#section-13)
- 写入超时后，服务端可能已经完成操作。重试前先重新观察状态，验证目标是否已经达到期望结果。每台设备同一时刻只跑一个同步任务。下载后、应用到本机之前重新检查本机内容，Markdown 可用 `vault.process` 做原子读改写。二进制文件的本机并发写入保证需要单独验证。
- 测试可用两份隔离 vault 加本机 dufs，覆盖首次同步、单侧更新、双侧编辑、删除对编辑、同步时断线后重试、两个客户端同时写，以及中文和带空格或 `#` 的路径。验证 Markdown 正文、块 ID、双链和二进制附件完整往返。正式 vault 不应同时由两个不同的同步引擎写入同一远端目录。
- 认证材料独立于普通同步内容。排除自身配置和设备基线，避免密码出现在日志或测试产物中。实际远端使用 HTTPS，回环地址可用于本机 HTTP 测试。
