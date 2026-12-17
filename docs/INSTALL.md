# 安装与更新

宿主版本要求：DeepSeek Harness Desktop **`^0.3.0-rc.2`**（已在真实 `0.3.0-rc.2` 与 `0.3.0-rc.3` 宿主模块上通过 6 项隔离接入验证，并由维护者在 `0.3.0-rc.3`（macOS）实机试用确认可用；`0.2.x` 宿主请停留在 `v0.4.0`）。插件不额外配置供应商或凭据，沿用宿主目录。

## 推荐：安装预构建包

1. 打开 [v26.12.17 Release](https://github.com/EventHorizonXT/dsh-model-navigator/releases/tag/v26.12.17)。
2. 下载 `dsh-model-navigator-26.12.17.tgz` 与 `SHA256SUMS`。Release 里的 `dsh-model-navigator.tgz` 是同一个包，只是文件名不带版本号，下载其中一个即可。
3. 可选：在下载目录运行 `shasum -a 256 -c --ignore-missing SHA256SUMS` 核对包。`SHA256SUMS` 同时列出两个文件名，`--ignore-missing` 会跳过没下载的那一个。
4. 在 Desktop 的 **插件 → 添加插件** 的“包名或地址”栏填入下载文件的绝对路径进行安装；也可使用宿主工具：

   ```text
   plugin_manager action: install_bundle target: /absolute/path/dsh-model-navigator-26.12.17.tgz
   ```

   `target` 使用下载文件的绝对路径。
5. 确认插件页显示对应版本且已启用，输入框只显示一个模型按钮。v26.12.17 打开后是「模型 / 思维强度」两个 cell（以及通过子槽位注册的扩展选项，如内置 Agent Teams 开关），进入模型页可见搜索、收藏、最近使用和供应商分组。

官方模型选择插件必须保持开启，以提供共享目录服务、`/model` 命令及模型菜单子槽位（`label` / `options` / `pane`）声明。本插件取代模型入口，不提供新的模型账户。

## 更新

在插件页卸载旧版本，再用“添加插件”安装新的 `.tgz` 文件。宿主目前没有插件自动更新。源码目录链接安装则可以更新目录内容，再关闭和启用插件；该方式已在桌面验证可重新加载客户端代码。

升级前可保留旧版本 `.tgz`。需要回退时停用或卸载当前包，再安装旧包。不要同时使用同一个插件的多个来源。

## 源码安装

仓库包含正式构建产物 `lib/client.js`，可把仓库的本地绝对路径交给宿主插件管理器：

```text
plugin_manager action: install_bundle target: /absolute/path/dsh-model-navigator
```

目录安装形成开发链接。修改代码后先运行 `npm run check`，再在插件页关闭并启用该插件。

## 构建与打包

需要 Node `^22.19.0 || >=24.0.0`，不需要安装 npm 依赖。打包脚本的 tar 参数已在 macOS 的 BSD tar 验证。

```sh
npm run check
npm run package
```

输出 `dist/dsh-model-navigator-<版本>.tgz`、内容相同但不带版本号的 `dist/dsh-model-navigator.tgz`，以及列出这两个文件的 `dist/SHA256SUMS`。包采用 npm-pack 布局（顶层 `package/`），包含源码、正式客户端、测试和文档，宿主只加载 `lib/client.js`。测试探针 `lib/client.with-embeds.js` 不进入发布包，解包后运行 `npm run check` 会重新生成。

## 关闭增强

**设置 → 通用 → 模型导航器 → 替换原生模型选择器**。关闭后注销增强入口，恢复之前生效的原生或 Codex Subscription 入口。也可直接在插件页停用本插件。

本版本暂未实现 Codex 专属速度和输出详略控件。其他宿主版本、主题及平台的覆盖见 [兼容性](COMPATIBILITY.md) 和 [测试报告](TEST-REPORT.md)。
