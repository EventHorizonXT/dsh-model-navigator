# v26.12.17 验证记录

验证日期：2026-12-17（初轮 0.3.0-rc.2 适配验证于 2026-12-15 完成，2026-12-17 补充 `0.3.0-rc.3` 差异核对、双版本接入复测与桌面试用结果）。目标宿主 DeepSeek Harness Desktop `^0.3.0-rc.2`（macOS）。本记录严格区分以下四部分：离线自动化测试、真实宿主模块隔离接入验证、确定性打包与解包核验，以及桌面实机试用与未逐项记录的细项清单。

## 1. 离线自动化测试（`npm run check`）

- 结果：**208 项全部通过（0 失败）**，较 `v0.4.0` 的 174 项新增 34 项回归测试。
- 新增覆盖维度：
  - 核心层 DeepSeek `off` 档位过滤（`OFF_HIDDEN_PROVIDERS` / `effortChoices` / `preferredEffort`）与 `buildCatalog` 透传只读 `model.badge`；
  - 9 项客户端服务 `inject` 声明、可续聊子代理（`mode === "continuable"`）与非可续聊子代理分流、`@deepseek-ai/dsh-client-ui-primitives/client` 优先加载与根导入/原生回退；
  - `meta.stylesheets["src/client/model-navigator.css"]` 样式托管、CSS Anchor Positioning（`--dsh-model-anchor` / `--dsh-frame-overlay-top` / `100dvh`）、`.dsmn_menu:not([data-menu-material])` 材质隔离与回退 `data-window-drag-exclude`、`useDocumentPortal` 与 `useMobile`；
  - 目录内建 `model.badge` 渲染（`ctx.locale.resolveText` + `Tag`、触发器角标在前 / 菜单与行角标在后、崩溃回退保持在本插件作用域内）以及 DeepSeek 路由下非默认 `off` 的 UI 隐藏、记住值回退与提交前实时校验拦截；
  - `options` / `pane` 子槽位统一桥接、`hooks` / `keyedHooks` 稳定选择与 bailout、按会话 `binding` 换代缓存与有界内存上限、原型键防御（`__proto__` / `constructor` / `prototype`）、`SlotEntryBoundary` 稳定 key 错误隔离、详情页键盘/焦点/`dismiss` 同步还焦点/`reportFailure`/`onBlur`/`onMouseDown` 与 locale revision 驱动的 `t` 刷新。
- 覆盖边界：离线 harness 仍为模拟 React，真实浏览器排版、CSS Anchor 避让、毛玻璃材质合成与原生焦点行为以实机为准。

## 2. 真实 `0.3.0-rc.2` 与 `0.3.0-rc.3` 宿主模块隔离接入验证（`tools/verify-host.mjs`）

- 对象：分别从本机 `/Applications/DeepSeek Harness.app` `app.asar` 解出的真实 `0.3.0-rc.2`（`cordis@4.2.0`）与 `0.3.0-rc.3`（`cordis@4.2.1`）宿主模块（`@deepseek-ai/dsh-client-ui-model-selection`、`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/cordis` 等），在隔离 Node VM 中运行。
- 版本差异核对：对比 `0.3.0-rc.2` 与 `0.3.0-rc.3` 的 7 个客户端 UI 核心包（`model-selection`、`slots`、`agent-team`、`renderer`、`primitives`、`conversation`、`responsive`），其 `lib/client.js` 逐字节完全一致。
- 结果：**`0.3.0-rc.2` 与 `0.3.0-rc.3` 两个版本均全部 6 段 `PASS` 通过**：
  1. **插件模块注册与 `meta.stylesheets`**：验证 9 项宿主服务 `inject` 完整声明，`meta.stylesheets["src/client/model-navigator.css"]` 导出包含 `.dsmn_trigger`、`--dsh-model-anchor` 与 `:not([data-menu-material])` 的非空 CSS；
  2. **`0.3.0-rc.2` 目录语义**：后台刷新保留 `groups` 与 `current`、选择失败写入 `code: message` 错误串、逐供应商 `failures` 透传、`load()` 清除选择错误；
  3. **三子槽位桥接（`label` / `options` / `pane`）**：仅由官方入口声明子槽位，导航器占座期间可见注册项的 `component`/`locale`/`module`/`options`/`inject`，注册与注销均触发微任务批量订阅通知且版本号严格递增；
  4. **真实 `SlotCore` + `ModelDirectory` 集成**：单入口接管、共享投影、启用/关闭切换、Codex 入口两种激活顺序优先级冲突、渲染崩溃退位恢复、卸载清理与零监听泄漏；
  5. **真实 Cordis 激活门禁**：分别缺失 `remote.models`、`remote.subagents` 或 `uiResponsive` 时保持等待不激活，补齐服务后立即激活；
  6. **真实 Cordis + `ModelDirectoryResolver` 冷目录恢复与三类会话路由**：启动预取失败后经 `load()` 恢复；普通会话路由至 `remote.session.selectModel` 并验证会话绑定重建隔离；可续聊子代理复用已就绪共享目录并路由至 `remote.subagents.selectModelByUser`；非可续聊子代理静默跳过不调用 `directoryFor` 也不订阅投影；会话作用域销毁后全部 snapshot store 零监听泄漏。
- 覆盖边界：传输层与 snapshot store 通知为模拟边界，不等同于桌面应用实机点击与真实后端验收。

## 3. 确定性打包与解包核验（`npm run package`）

- `tools/package-tgz.mjs` 在打包阶段校验 `package.json` 的 `exports` 目标文件（含 `./icon` 指向的 `icon.svg`）及 `meta` / `icon` / `dsh` 字段一致性。
- 产出 `dist/dsh-model-navigator-26.12.17.tgz`、`dist/dsh-model-navigator.tgz` 与 `dist/SHA256SUMS`，连续两次执行 `npm run package` 产出完全一致的 SHA-256（确定性构建）。
- 在 `dist/` 下执行 `shasum -a 256 -c SHA256SUMS` 校验两份安装包均通过。
- 将 `dist/dsh-model-navigator-26.12.17.tgz` 解压至独立临时目录核查：包内不存在 `docs/superpowers/` 或测试探针 `lib/client.with-embeds.js`，`lib/client.js` 不含 `__DSH_MODEL_NAVIGATOR_CORE__`，且在解包后的 `package/` 目录运行 `npm run check` 208 项全部通过。

## 4. 桌面实机试用与细项核验说明

2026-12-17 维护者在本机 DeepSeek Harness Desktop `0.3.0-rc.3`（macOS）通过官方 `dsh plugin --profile desktop` 安装本版本预构建包并试用后确认可用、可以发布；未在 Windows 实机测试。下列细项未逐条单独记录验收日志：

- [ ] 内置 Agent Teams 开关（根菜单 `options` 槽位）与详情页（`pane` 槽位切换、说明文字可选中、禁用确认弹窗前焦点同步归还触发器、`Escape` / `Shift+Tab` / `Tab` 键盘流）；
- [ ] CSS Anchor Positioning 浮层定位（正常尺寸、页面缩放、窗口边缘避让与标题栏 `--dsh-frame-overlay-top` 避让）；
- [ ] macOS 窗口标题栏拖动排除与官方 `MenuSurface` 毛玻璃材质（`.backing` 无叠绘或发灰）；
- [ ] 窄窗口下输入栏控制行紧凑图标折叠（`.dsmn_trigger` `max-width: 360px` 测算生效）；
- [ ] 可续聊子代理会话正常显示并切换模型、非可续聊子代理静默隐藏；
- [ ] 目录内建 `model.badge` 渲染（触发器角标在前、菜单/行角标在后）及 DeepSeek 路由隐藏非默认 `off` 档位；
- [ ] 插件在 `0.3.0-rc.2+` 启动审计下正常加载（保留 `immediately: true`），官方 `MenuSurface` / `Tag` 生效未退回原生元素，且 `window.__DSMN_DIAG__.styles.mode === "meta"`。

# v0.4.0 验证记录

验证日期：2026-10-18，视觉层级改版于 2026-11-04 补充，切换流程与折叠联动于 2026-11-05 补充。目标宿主 DeepSeek Harness Desktop 0.2.1-rc.2，macOS。本机宿主现已更新到 0.2.1-rc.5，`verify-host` 尚未在该版本上重跑。

- `npm run check`：174 项自动测试通过。
  - 新增 10 项切换流程测试，覆盖：
    - 有多档可选的模型先进思维强度页，确认才提交，返回不切换；
    - 只有一种档位的模型直接切换；
    - 会话锁定时不进思维强度页；
    - 按模型记住档位，切到别的模型再回来时预选；
    - 宿主报告的当前档位同样记下；
    - 记录过期时退回模型默认档，不提示档位不可用；
    - 收起供应商时家族一并收回，包括当前家族，其他供应商不受影响；
    - `effortByModel` 的规范化与合并、`preferredEffort`、`foldProviderFamilies` 的纯逻辑。
  - 3 项断言「点击模型直接切换」的旧测试改为新流程。
  - 变异验证：在临时副本里逐一破坏 10 处关键逻辑，每处都有测试失败。
  - 新增 11 项视觉层级测试，覆盖：
    - 各层级的字阶与颜色；
    - 「不可用」用分区标题的字阶，并与上方分隔；
    - 分区标题不吸顶，宿主提供官方 `MenuGroup` 时也不使用；
    - 缩进按实际显示的标题层数计算；
    - 蓝点只在当前模型被折叠时出现；
    - 折叠箭头只有一个，靠 CSS 旋转；
    - 整行高亮，星标列对齐；
    - 名称与 ID 只差大小写时不重复，完整 ID 保留在 `title`；
    - 模型页固定宽度，搜索框占满整行；
    - 只有供应商加载失败才点亮计数，「不可用」里的行缩进一级；
    - 子级不重复分组标题已说明的信息。
  - 搜索结果的同名模型测试改为：供应商由分组标题说明，行内保留模型 ID。
  - 新增 5 项「不可用」分组测试，覆盖：
    - 失效收藏、失效最近使用与失败供应商归入底部分组，默认折叠、只显示数量、不构造行；
    - 点击标题展开/折叠写进偏好，不发起选择、不关闭菜单；
    - 失效最近使用不占 5 个名额；
    - 目录加载中失效项留在原位；
    - 没有不可用项或搜索时不显示该分组；
    - 所有供应商都失败时仍显示空目录与刷新；
    - `showUnavailable` 规范化。
  - 原有 6 项失效收藏/最近使用/失败供应商测试改为先展开「不可用」分组，并断言这些行不再出现在原分组。
  - 新增 3 项供应商折叠测试，覆盖：
    - 默认只展开当前供应商；
    - 折叠时只显示标题与模型数，不构造行；
    - 点击展开/折叠写进偏好，不发起选择、不关闭菜单；
    - 搜索不受折叠影响；
    - 单供应商不显示折叠按钮；
    - `collapsedProviders` 规范化与逐键合并。
  - 交互测试按两级结构重写，覆盖：
    - 根层两个 cell；
    - 模型页的收藏、最近使用、供应商与搜索分组；
    - 模型行 › 进入思维强度；
    - 点当前项只关闭；
    - 提交中的 busy 状态；
    - 浮层定位与监听释放；
    - 定位完成后聚焦搜索框；
    - 搜索框中 ↑/↓ 高亮与 Enter 选择；
    - Esc 逐层退出并还焦点。
  - 0.3.0 快捷子菜单的测试随功能一并删除。
  - 新增 4 项标签槽位测试，覆盖：
    - 三处渲染及 props 形状；
    - 组件出错时退回纯文本；
    - 无读接口、读取抛错时退回纯文本；
    - 槽位版本变化。
- 重写测试时发现：按 Esc 清空搜索后，高亮停在第一行，没有回到当前模型。已修复，并补上断言。
- 离线 harness 新增最小 `React.Component` 与错误边界语义，`useLayoutEffect` 改为同步执行，用来覆盖标签边界与浮层定位。ref 仍由测试手动回填；真实浏览器中的焦点与定位以实机为准。
- `tools/verify-host.mjs` 新增标签槽位检查，用户在本机对 0.2.1-rc.2 宿主模块与同版本 SlotCore 执行，四段全部通过。新增的一段确认：
  - 子槽位只由官方入口声明；
  - 导航器生效期间能读到标签项的 component/locale/inject；
  - 注册和注销时都会收到通知，版本号随之变化。
- 首次运行时，脚本在注册后立即同步断言订阅回调，因而失败。SlotCore 的 `subscribe` 按微任务批量通知（类型声明已注明），属脚本时序问题；改为先排空微任务后通过，插件与宿主代码未改动。插件经 `useSyncExternalStore` 订阅，本身不依赖同步通知。
- 离线预览：用真实打包产物渲染 6 个场景（默认、多级展开、「不可用」展开、搜索、浅色、360px 高度）核对层级，均无横向溢出。主题值是仿真值，折叠箭头是回退字符，不等同宿主真实效果。
- 桌面实机：2026-11-05 维护者在本机 0.2.1-rc.5 上试用后确认可以发布。下列清单未逐项记录结果：
  - 两级菜单；
  - 搜索框焦点；
  - 「1017」角标出现在触发器、根层与 DeepSeek-V4.1-Flash 行；
  - 收藏与最近使用分组；
  - 「不可用」分组默认折叠（本机最近使用有 3 条失效记录，可直接观察）；
  - 键盘操作；
  - 官方折叠图标能收到 `dsmn_groupChevron` 并旋转；
  - `data-pane` 经官方 `MenuSurface` 传到 DOM，模型页固定宽度生效；
  - 真实主题下，导轨、分区标题和「不可用」的对比度合适；
  - 从别的模型切回时进入思维强度页并预选上次的档位，确认后才切换；
  - 收起再展开供应商时，家族全部收回。

# v0.3.3 验证记录

验证日期：2026-10-17。目标宿主 DeepSeek Harness Desktop 0.2.1-rc.1（本机 `/Applications/DeepSeek Harness.app`），macOS。

- `npm run check`：144 项自动测试通过，`lib/client.js` 重复构建哈希一致。
  - 第一轮（0.2.1 适配）新增 11 项回归。
  - 第二轮（性能、维护、键盘）新增 6 项，覆盖：
    - 搜索门槛；
    - 折叠家族不构造行；
    - 星标不进方向键序列；
    - 打开、下钻和 ↑ 时的焦点；
    - Esc 后焦点回到触发器；
    - 产物版本号。
  - 删除转译器及已移除核心函数的测试后，总数从 151 项变为 144 项。
- 键盘焦点测试使用离线迷你 React，ref 由测试手动回填，真实浏览器中的焦点行为以实机为准。
- 回退 0.2.1 适配逻辑（loading 视为未就绪、所有 error 都报目录失败）后，「后台刷新保留 groups」与「选择失败不误报目录失败」两项回归失败，恢复后通过。
- 宿主接入核对基于本机 app.asar 解出的 `@deepseek-ai/dsh-client-ui-model-selection@0.2.1-rc.1` 源码与 npm `@deepseek-ai/dsh-client-ui-slots@0.2.1-rc.1`（sha512 与 registry integrity 一致）。
- `tools/verify-host.mjs` 已按 0.2.1 更新，由用户在本机对 0.2.1-rc.1 宿主模块与同版本 SlotCore 执行，三段全部通过：0.2.1 目录语义（刷新保留分组、选择失败写入 `code: message`、逐 provider failures 透传、`load()` 清除选择错误）、真实 SlotCore + ModelDirectory 接入、真实 Cordis + ModelDirectoryResolver 冷启动。首次运行时脚本未等待 `face.load()` 发起的异步加载（该接口不返回 Promise）就断言，属脚本时序问题；改为排空任务队列后通过，插件与宿主代码未改动。
- 0.2.1-rc.2：本机 app.asar 解出的宿主模块与 npm `@deepseek-ai/dsh-client-ui-slots@0.2.1-rc.2`（sha512 与 registry integrity 一致）对比 rc.1，model-selection、SlotCore、Cordis 仅版本号不同；用户在本机执行 `tools/verify-host.mjs`，三段全部通过。
- 0.2.1-rc.2 新增内置插件 `dsh-client-ui-deepseek-model-label-1017`，经官方选择器声明的 `conversation.input.model.label` 槽位为 `DeepSeek-V4.1-Flash` 显示临时 `1017` 角标。导航器替换整个选择器且未声明该槽位，启用期间不显示此角标，模型名称与选择不受影响。
- 已同步到桌面开发链接目录（覆盖前已备份）。用户实机确认：打开菜单后焦点在搜索框。


验证日期：2026-10-14。宿主 DeepSeek Harness Desktop 0.2.0-rc.2，macOS。

- 140 项自动测试通过。新增 16 项回归，其中 14 项在相应修复前复现失败；其余覆盖临时加载保留页面和并发历史更新。
- 覆盖：失效收藏的显示与单项移除、损坏收藏键清理、模型恢复、失效最近使用清理、供应商与思维强度目标删除、旧按钮提交拦截、提交期间目录变化、空目录刷新，以及宿主模型 ID 和原始档位保留。
- `tools/verify-host.mjs` 对本机已安装的 0.1.7-rc.2 模块运行真实 Cordis、SlotCore、ModelDirectory 和 ModelDirectoryResolver 接入检查并通过。这是隔离接入验证，不替代当前 Desktop 实测。
- 部署前备份原插件文件；本机开发链接同步修复后，在官方插件页关闭再启用，详情显示 v0.3.2、一个组件运行中。
- 当前实机会话的最近使用包含三个真实失效记录（WorkBuddy、旧 Codex 和 CPA）；新版显示其模型 ID、禁用选择状态和移除按钮，完整计数为 5。未删除这些用户记录。
- 在最近使用中选择原有 GPT-6.1-Sol · Codex 的 High 档位，菜单正常关闭；重新打开后原模型和两个收藏保持不变，未发送聊天消息。
- 突然删除模型、移除收藏及清理最近使用的写入行为由打包客户端回归验证；本次没有删除用户的实际模型配置，也未在 Windows 实机执行。

# v0.3.1 验证记录

验证日期：2026-10-14。宿主 DeepSeek Harness Desktop 0.2.0-rc.2，macOS。

- 修复前实机入口为 disabled，错误为 `directory-unavailable — cannot get property "remote.session" without inject`。
- 新增冷目录组件回归在 v0.3.0 下失败，修复后 `npm run check`：124 项通过。另验证已缓存目录可以掩盖缺失依赖。
- `tools/verify-host.mjs` 新增实际 Cordis 与 ModelDirectoryResolver 测试：服务在不同 provider/consumer fiber 中提供与读取，避免根上下文直接提供服务绕过门禁。旧版本复现同一错误，修复后冷创建、加载、选择和同 ID 的会话绑定重建均通过。
- 原实际 SlotCore/ModelDirectory 验证继续通过：单入口、共享投影、开关、Codex 入口注册顺序、崩溃退位与卸载。传输和存储通知仍使用模拟边界。
- 部署前备份 v0.3.0。实机插件详情显示 v0.3.1；插件列表中没有 Codex Subscription 和 WorkBuddy。原禁用入口恢复，可打开目录。
- 实机选择当前 Magpie · Responses 的模型并提交原 High 档位，菜单关闭；停用并重新启用后再次打开成功。原模型与收藏保留，未发送消息或推理请求。

# v0.3.0 验证记录

验证日期：2026-10-13。新增收藏夹常驻入口、收藏与最近使用悬停子菜单，菜单移除存储说明。

- 修复前，新增 9 项交互/定位回归均失败；修复后通过。另补充完整模型/档位提交及关闭后的计时清理验证。
- `npm run check`：122 项测试通过。
- 收藏当前模型不再被分区去重过滤，12 项收藏可完整显示，支持取消收藏和空态。
- 交互覆盖：悬停不提交、移入子菜单取消计时、子菜单点击属于内部、Esc 返回、外部关闭、档位选择及计时清理。
- 视口定位覆盖右侧展开、右边缘左侧避让、小窗口宽高限制。
- 实机发现并修复切换子菜单后的高度截断；新增回归在旧高度算法下失败（80 vs 210），修复后通过。
- 桌面实机：插件详情显示 v0.3.0；收藏夹入口高亮并显示数量 1，列表包含当前收藏模型；最近使用显示 3 项。
- 实机验证收藏夹与最近使用互相切换、屏幕右边缘向左避让、Esc 仅关闭子菜单、ArrowRight 重新打开子菜单。
- 从最近使用选择当前 DeepSeek-V41-Flash 后进入档位选择，提交 High 后两个菜单关闭；未发送消息或推理请求，原收藏保留。
- 纯悬停和移入子菜单的计时行为由组件事件回归验证；本次桌面自动化用点击开启子菜单。默认向右与小视口约束由定位回归覆盖。
- 部署前已备份 v0.2.1。

# v0.2.1 验证记录

验证日期：2026-10-13。宿主 DeepSeek Harness Desktop 0.2.0-rc.2，macOS。

## 自动验证

- `npm run check`：110 passed，0 failed。
- `tools/verify-host.mjs`：隔离执行已安装宿主的实际 SlotCore 与 ModelDirectory。存储通知和 RPC 边界为模拟实现。
- 覆盖 Codex 入口先后注册、单入口、共享投影、关闭和启用、崩溃退位、卸载清理。
- 优先级回归先复现 v0.2.0 的 -5 入口被 Codex Subscription 的 -10 遮蔽，再验证 v0.2.1 的 -20 优先显示导航器。
- 完整测试覆盖目录恢复、绑定重建、locked、重复提交、失败、重连、搜索、同名模型身份、收藏、排序、家族折叠和推理档位。
- 打包产物解包后执行完整测试并核对生成客户端与源码一致。

## 桌面实机

通过桌面 UI 验证：

1. 插件详情显示 v0.2.1，单模型入口打开后显示当前模型、最近使用、收藏控件、全局搜索与供应商导航。
2. 搜索模型名及真实 ID，结果能区分多个供应商的同名模型。
3. 切换当前会话模型后，按钮与当前模型摘要同步；随后恢复原模型和原推理档位。
4. 停用插件后原生入口恢复且状态一致，重新启用后增强入口恢复。

这些步骤未发送聊天消息或执行模型推理请求。未故意使桌面组件崩溃；崩溃退位由隔离的 SlotCore 回归覆盖。

## 覆盖边界

所有供应商的真实推理、输入法组合输入、读屏、超大目录性能、全部主题和窗口尺寸仍待独立验收。Codex 专属速度与输出详略控件暂未实现。其他宿主版本不能仅凭本报告认定兼容。
