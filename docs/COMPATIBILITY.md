# 接入与兼容性

核对日期：2026-12-17。插件 26.12.17；目标宿主 DeepSeek Harness Desktop `^0.3.0-rc.2`（已基于本机 `0.3.0-rc.2` 与 `0.3.0-rc.3` 宿主模块完成 6 项隔离接入验证，并由维护者在 `0.3.0-rc.3`（macOS）安装试用确认可用；`0.2.x` 宿主请停留在 `v0.4.0`）。

## 模型入口

宿主声明 `conversation.input.model` 为 `single/session` 槽位，按 priority 从小到大选举一个存活条目。同一 priority 的重复注册会被拒绝。

| 入口 | priority | 生效关系 |
| --- | ---: | --- |
| Model Navigator | -20 | 增强启用时替换下方所有模型入口 |
| Codex Subscription | -10 | 关闭增强后恢复；其目录、订阅与配额服务继续运行 |
| 官方 ModelSelect | 0 | 无 Codex 入口时，关闭、卸载或增强入口崩溃后恢复 |

导航器不再向 `conversation.input.right` 增加第二个按钮。偏好关闭时销毁注册；仅返回空组件无法交还槽位，因此不用于开关回退。注册冲突会记录错误，保留宿主其余入口。

## 状态与提交

官方 `modelDirectories.directoryFor(sessionId)` 提供目录、加载和提交方法。导航器复用其 store，订阅 `current/groups/status/pending/error`。标签取宿主当前模型，加载尚未提供 current 时显示加载状态，不把目录第一个模型显示为当前模型。

宿主按 `sessions.binding(sessionId)` 的对象身份管理目录。导航器使用 WeakMap 对绑定缓存 face，同名会话的新绑定不会继承旧目录。缺少 binding 能力的测试或旧宿主只能降级为按 ID 缓存；该降级没有真实宿主兼容承诺。

提交完整模型选择，默认档位省略 reasoningEffort。owner 的 locked 状态传递到触发器和提交回调；同步引用拦截重渲染前的重复点击。连接换代与组件卸载后，迟到的提交结果不会记录成功或关闭新菜单。

## 生命周期

样式改由 `window.__ModuleLoader__.load` 注册的 `meta.stylesheets["src/client/model-navigator.css"]` 交宿主 `DocumentStyles` 托管（不再手工插入 `<style>` effect）。槽位注入的生命周期管理注册与偏好订阅。浮层优先经宿主 `useDocumentPortal()` 挂载，不可用或返回空时依次回退 `react-dom.createPortal(document.body)` 与内联渲染。

`inject` 声明全部 9 项客户端服务：`slots`、`sessions`、`modelDirectories`、`locale`、`remote`、`remote.session`、`remote.models`、`remote.subagents` 和 `uiResponsive`；可选的 `cordisInspect` 通过 `ctx.get` 读取。宿主没有插件设置作用域服务，偏好保存在 `localStorage`，不可用时退到仅本次运行有效的内存存储。官方模型插件必须保持启用，因为它提供共享目录服务以及模型子槽位声明。

## 验证边界

208 项离线自动化测试覆盖打包产物与纯逻辑交互；`tools/verify-host.mjs` 在隔离 VM 中分别执行本机 `app.asar` 解出的真实 `0.3.0-rc.2`（`cordis 4.2.0`）与 `0.3.0-rc.3`（`cordis 4.2.1`）Cordis、SlotCore（`dsh-client-ui-slots/lib/client.js`）、ModelDirectory 与 ModelDirectoryResolver，覆盖插件注册与 `meta.stylesheets`、目录语义、`label`/`options`/`pane` 三子槽位桥接、单入口/开关/Codex 入口先后注册冲突/崩溃回退/卸载、真实 Cordis 激活门禁、冷目录恢复、普通/可续聊/不可续聊子代理路由与零监听泄漏（两版本 6 段均全部通过）。该验证模拟传输层与 snapshot store 通知边界，不能替代桌面点击和真实后端验收。

2026-12-17 维护者在本机 DeepSeek Harness Desktop `0.3.0-rc.3`（macOS）安装试用后确认可用并可发布；细项清单（内置 Agent Teams 开关与详情页、CSS Anchor Positioning、macOS 标题栏拖动排除与官方 `MenuSurface` 材质、窄窗折叠、可续聊子代理、内建 `model.badge` 与 DeepSeek `off` 过滤）、浅色主题、超大目录性能、输入法组合输入、所有供应商的真实调用及 Windows 平台未逐项记录验收日志；不以离线单测或隔离接入验证通过宣称“全面领先”。

## 0.2.1 消失回归

Codex Subscription 对所有根会话注册 priority -10 的模型入口，非仅 Codex 模型。0.2.0 的 -5 无法替换它；0.2.1 改为 -20，真实 SlotCore 验证两种加载顺序，关闭、崩溃退位和卸载均恢复 -10 入口。现场探针增加 seat.priority/enabled/registered/error；registered 表示注册已完成，不等同于组件已渲染。

## 0.3.0 快捷子菜单（0.4.0 已移除）

0.4.0 起收藏与最近使用改为模型页内的分组，以下浮层子菜单不再存在。

收藏夹与最近使用为独立的固定定位浮层，优先放在主菜单右侧，空间不足时向左避让并限制视口尺寸。与主菜单共同 portal 到 body；外部点击检测包含两个浮层。进入子菜单会取消 200ms 的离开关闭计时，Esc/左方向键只关闭子菜单并回到入口，右方向键可打开并聚焦第一项。偏好存储状态只在设置页显示。

与官方 ModelSelect 一致，目录超过 4 个模型时才显示搜索框。打开菜单或切换面板后，焦点进入搜索框，没有搜索框时进入第一项。方向键只在行之间移动，星标按钮用 Tab 到达。第一项按 ↑ 回到搜索框，根层按 Esc 关闭后焦点回到触发器。

## 0.3.1 首次创建目录回归

官方目录服务在创建尚未缓存的会话目录时，间接以调用者上下文读取 `remote.session`。0.3.0 未声明这项依赖，别的选择器预先创建目录时会掩盖缺陷。删除 Codex Subscription 和 WorkBuddy 后，导航器成为第一个目录使用者，入口因此无法解析。0.3.1 声明完整依赖，独立启动不再依赖其他插件的缓存。集成测试将服务提供者与消费者置于真实 Cordis 的不同 fiber，以保留实际依赖检查。

## 0.3.3 宿主 0.2.1-rc.1 适配

0.2.1 的 ModelDirectory 快照为 `{ current, routable, groups, failures, status, pending, error, retainedEffort? }`，目录由全局 ModelCatalogDirectory 共享，并在 `llm/adapters-updated`、`settings/document-updated`、`credentials/*-updated` 时后台刷新，`connection/reset` 时换代清空。

| 宿主行为 | 导航器处理 |
| --- | --- |
| 刷新期间 `status=loading` 且保留 groups 与 current | 视为可用目录，照常可选；状态行显示「正在刷新模型列表…」 |
| 刷新失败 `status=error` 且保留 groups | 照常可选，同时显示目录错误与重试 |
| `failures` 列出加载失败的供应商 | 不可选的警告行与重试；0.4.0 起收进模型页底部默认折叠的「不可用」分组 |
| `routable` 表示 current 是否在目录中 | 显式 `false` 时以宿主为准标注「不在目录中」 |
| `select` 失败时目录整体 `status=error`、`error="code: message"`，并返回 `{ ok:false, error }` | 记录本次选择的错误串，与 store 中一致时不显示目录加载失败；选项保持可用；`load()` 会清除该状态 |

`conversation.input.model.label` 是 0.2.1 新增的子槽位，由官方入口注册时在 children 中声明。SlotCore 拒绝重复声明同名子槽位，`renderSlot` 也只允许渲染本条目声明的子槽位（否则抛 `SlotOwnershipError`），因此替换入口无法通过 `renderSlot` 渲染它。官方入口即使被遮蔽仍保持注册，子槽位依旧存在，其他插件注册不会失败。0.3.3 在导航器生效时不显示这些标签；0.4.0 起改为自行渲染，见下节。

## 0.4.0 两级结构与模型标签

界面与官方 ModelSelect 同构：根层为「模型 / 思维强度」两个 cell，模型页依次为搜索、收藏、最近使用、供应商与家族分组（供应商与家族均可折叠，默认只展开当前选择所在的那一个），思维强度页列出档位。目录就绪后仍找不到的收藏/最近使用与加载失败的供应商集中在模型页底部的「不可用」分组，默认折叠，只显示数量；目录加载中无法判断是否失效，相应条目留在原位。浮层右对齐触发器，位于其上方 8px，四周保留 12px。

分区标题由插件自己渲染，不使用官方 `MenuGroup`：它的吸顶标签在半透明菜单上会让滚动中的行透出来，样式也不受插件控制。`MenuSurface`、`Toast` 和图标仍来自官方。

标签子槽位的处理：导航器不声明 children，而是用 `ctx.slots` 的 SlotCore 读接口（`entriesOfSlot / subscribe / getVersion`）取该槽位的胜出项，再按官方渲染器的 props 顺序渲染：

1. `entry.inject(sessionId)` 的结果，去掉 `hooks / keyedHooks`（26.12.17 已支持，见下节）；
2. owner props：`provider { id, name }`、宿主原始 `model`、`placement`（`trigger / menu / option`）、`selected`、`sessionId`；
3. `t = locale.bind(entry.locale)`。

外层仍是官方同形的 `<span data-provider-id data-model-id>`，只靠 CSS 属性选择器定制的标签插件同样生效。宿主专有的 hooks 源无法复刻（26.12.17 已支持，见下节）；依赖它的标签组件会被错误边界接住，退回纯文本模型名，并记入 `window.__DSMN_DIAG__.label`。如果宿主的 `ctx.slots` 不提供这组读接口，`label.api` 为 `false`，界面显示纯文本。

## 26.12.17 宿主 0.3.0-rc.2+ 适配

### 版本门禁与客户端服务依赖

- `engines.dsh` 设为 `^0.3.0-rc.2`，明确面向 `0.3.0-rc.2+` 宿主（不再兼容 `0.2.x`，`0.2.x` 用户请停留在 `v0.4.0`）。
- `package.json` 补充 `"./icon": "./icon.svg"` 导出，`dsh.client.inject` 更新为 `@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-ui-model-selection`、`@deepseek-ai/dsh-client-ui-primitives` 与 `@deepseek-ai/dsh-client-ui-responsive`。
- 客户端 `inject` 补齐全部 9 项服务：`slots`、`sessions`、`modelDirectories`、`locale`、`remote`、`remote.session`、`remote.models`、`remote.subagents`、`uiResponsive`；原子组件优先导入 `@deepseek-ai/dsh-client-ui-primitives/client`，保留根路径导入与原生元素回退。

### 可续聊子代理与非可续聊子代理分流

`sessions.subagentAddress(sessionId)` 返回非空地址时按 `address.mode` 分流：

- `mode === "continuable"`（可续聊子代理）：与普通会话一致，调用 `modelDirectories.directoryFor(sessionId)` 复用共享模型目录；选择提交由宿主路由至 `remote.subagents.selectModelByUser`，并保持各会话投影隔离。
- 其他模式（非可续聊子代理，如 `one-shot`）：维持静默跳过，不调用 `directoryFor`、不发起远程选模也不订阅投影（跳过次数记入 `DIAG.composer.subagentSkips`）。

### 三子槽位统一桥接与已知边界

`0.3.0-rc.2` 官方入口在 `children` 中声明了三个模型子槽位：`conversation.input.model.label`（`single/session`）、`conversation.input.model.options`（`list/session`）与 `conversation.input.model.pane`（`keyed/session`）。导航器继续不重复声明 `children`，通过 `ctx.slots` 读接口（`entriesOfSlot / subscribe / getVersion`）统一桥接：

- 动态收集并透传宿主全部 `standardProps`；
- 对 `entry.inject(sessionId)` 结果按会话 `binding`（`WeakMap`）缓存（缺少 `binding` 时有界降级），提取并封装 `hooks` / `keyedHooks`（基于 `React.useSyncExternalStore` 内联实现带 `selector`/`equal` 记忆化的稳定选择并按 `source` 隔离缓存）；
- 为每个子条目包裹 `data-plugin` 锚点兼容宿主 `@scope` 样式隔离，并以独立 `SlotEntryBoundary`（按条目稳定身份设 key，避免兄弟条目增删重挂载健康插件）做错误隔离，计数与错误记入 `window.__DSMN_DIAG__.label` 与 `window.__DSMN_DIAG__.childSlots`；
- `options` 按 `order` 排序渲染于根层并纳入方向键遍历；`pane` 作为 `detail` 详情页渲染，完整对齐 `dismiss` 同步归还焦点、`reportFailure`、`onBlur`、`onMouseDown` 以及 locale revision 变更时刷新子条目 `t` 引用。
- **已知边界**：宿主私有 `SlotRegistry._stores` 不可跨插件读取；若未来某个子槽位条目声明了 `store` 并依赖 `useStore` / `actions`，该条目会由 `SlotEntryBoundary` 安全隔离降级而不影响主模型选择器（`0.3.0-rc.2` 内置 Agent Teams 等条目不使用 `store`）。

### 目录内建角标与 DeepSeek `off` 档位过滤

- `buildCatalog` 保留目录项 `model.badge`；在无 `label` 槽位覆写或标签组件崩溃回退时，经 `ctx.locale.resolveText` 与官方 `Tag` 渲染（触发器角标在前、菜单与模型行角标在后，崩溃回退保持在本插件样式作用域内）。
- 对 `deepseek-account` 与 `deepseek-official` 供应商，当 `reasoning.defaultEffort !== "off"` 时隐藏 `off` 思维强度档位：已记住的 `off` 自动退回默认档，提交前实时校验拦截过期 `off`；若宿主当前选择本身为 `off`，触发器仍如实显示。

### 样式托管、定位、材质隔离与响应式

- 样式改由 `meta.stylesheets["src/client/model-navigator.css"]` 交宿主 `DocumentStyles` 托管（`DIAG.styles.mode = "meta"`）。
- 浮层优先挂载 `useDocumentPortal()`，缺失或返回空时回退 `ReactDOM.createPortal` / 内联渲染；定位切换为原生 CSS Anchor Positioning（`--dsh-model-anchor`、`--dsh-frame-overlay-top`、`100dvh`）并精简 JS 定位监听。
- `.dsmn_trigger` 采用 `max-width: 360px` 配合窄窗图标折叠测算；`.dsmn_menu` 材质样式限定在 `:not([data-menu-material])` 以避免与官方 `MenuSurface` 及 macOS `.backing` 叠绘，退回原生 `div` 时补充 `data-window-drag-exclude`。
- 结合 `useMobile()`（移动端打开模型页不自动聚焦搜索框）、`pointerdown` + `mousedown` 外部点击检测，以及 `@media (hover: hover)` / `(hover: none)` / `(pointer: coarse)` / `(prefers-reduced-motion: reduce)` 适配触控与减弱动效环境。
