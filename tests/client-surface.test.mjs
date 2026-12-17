// 用 Node 的 vm 在最小模拟环境里真正「执行」打包产物 lib/client.js：
//   1. 把内联的 __core 与 src/core/*.mjs 的导出逐一对比（防转译/手抄漂移）；
//   2. 调用真实的 apply(ctx) → slots.register → inject() → 用自带的
//      迷你 React 渲染器执行一次组件，把「首屏崩溃」在离线测试里抓住
//      （live 页面的刷新只能由用户完成）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const CLIENT = path.join(ROOT, "lib", "client.js");
const PROBE = path.join(ROOT, "lib", "client.with-embeds.js");

/**
 * 最近一次 loadBundle 读到的插件 inject 声明。
 *
 * 真实客户端 ctx 对属性访问按 inject 门禁（未声明就抛
 * `cannot get property "<name>" without inject`），fakeCtx 必须复刻这条规则，
 * 否则「读了没声明的服务」这类缺陷在离线测试里会静默通过——正是它让
 * dsh-model-navigator 0.1.0 在真实页面里把整个 web boot 拖挂。
 */
let LAST_INJECT = null;

/* ================================================================== *
 * 迷你 React：真正的渲染 + hook 复用（只覆盖模板用到的 API）
 * ================================================================== */

/**
 * 造一个可渲染的 React 替身。
 * @param overrides 按需覆盖初始 hook 值（例如让菜单一开始就是打开的）。
 */
function makeHarness(overrides = {}) {
  // 每个函数组件实例一份 hook 表，键 = 组件链（例如 "root/ComposerEntry/ModelNavigator"）。
  // 真实 React 按「树中位置 + 元素类型」维护实例状态：包装组件与它渲染的内层组件
  // 各有各的 hook 表。早期版本只有一份共享数组、仅按 index 取 cell，于是给入口加一个
  // 带 hook 的包装组件（ComposerEntry）就会让内层 ModelNavigator 读到外层的 cell
  // （useState 的 [0] 被当成 directory 快照），供应商/模型行全部渲染不出来——
  // 那是 harness 保真度不足，不是产品缺陷。
  const instances = new Map();
  let currentHooks = [];
  const cursor = { index: 0, element: null };

  function withHooks(key, fn) {
    const outerIndex = cursor.index;
    const outerHooks = currentHooks;
    const element = cursor.element;
    let hooks = instances.get(key);
    if (hooks === undefined) {
      hooks = [];
      instances.set(key, hooks);
    }
    currentHooks = hooks;
    cursor.index = 0;
    try {
      return fn();
    } finally {
      currentHooks = outerHooks;
      cursor.index = outerIndex;
      cursor.element = element;
    }
  }

  function slot(initial) {
    const index = cursor.index;
    cursor.index += 1;
    if (currentHooks[index] === undefined) currentHooks[index] = { value: initial };
    return currentHooks[index];
  }

  const pendingEffects = [];
  let renderDepth = 0;

  const React = {
    createElement(type, props, ...children) {
      const next = props === null || props === undefined ? {} : { ...props };
      if (children.length > 0) next.children = children;
      return { type, props: next, children };
    },
    useCallback(fn, deps) {
      const cell = slot(undefined);
      if (cell.value !== undefined && sameDeps(cell.value.deps, deps)) return cell.value.fn;
      cell.value = { fn, deps: Array.isArray(deps) ? deps.slice() : deps };
      return fn;
    },
    useMemo(fn, deps) {
      const cell = slot(undefined);
      if (cell.value !== undefined && sameDeps(cell.value.deps, deps)) return cell.value.result;
      const result = fn();
      cell.value = { result, deps: Array.isArray(deps) ? deps.slice() : deps };
      return result;
    },
    useEffect(fn, deps) {
      // 模拟真实 React：渲染期只排队，提交（含 onCommit 回填 ref）后再执行副作用与清理，
      // 这样「首帧聚焦 / 外部点击 / Esc 取消」都能在离线测试里按真实时序验证。
      const index = cursor.index;
      cursor.index += 1;
      const hooks = currentHooks;
      const prev = hooks[index];
      if (prev !== undefined && prev.hooks === true && sameDeps(prev.deps, deps)) return;
      pendingEffects.push({ hooks, index, fn, deps });
    },
    useRef(initial) {
      return slot({ current: initial }).value;
    },
    useState(initial) {
      const cell = slot([initial]);
      const set = (next) => {
        cell.value = [typeof next === "function" ? next(cell.value[0]) : next];
      };
      return [cell.value[0], set];
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const cell = slot(undefined);
      if (overrides.useSyncExternalStore) {
        const forced = overrides.useSyncExternalStore(cursor.element);
        if (forced !== undefined) {
          cell.value = forced;
          return forced;
        }
      }
      if (typeof subscribe === "function" && cell.subscribe !== subscribe) {
        const prevCleanup = cell.unsubscribe;
        const currentCell = cell;
        pendingEffects.push({
          hooks: currentHooks,
          index: -1,
          fn() {
            if (typeof prevCleanup === "function") prevCleanup();
            currentCell.subscribe = subscribe;
            const off = subscribe(() => {
              if (typeof currentCell.getSnapshot === "function") {
                const next = currentCell.getSnapshot();
                if (Object.is(currentCell.value, next)) {
                  harness.storeBailouts += 1;
                } else {
                  harness.storeUpdates += 1;
                }
              }
            });
            currentCell.unsubscribe = typeof off === "function" ? off : undefined;
          },
        });
      }
      // 真实 React 每次渲染都会重读 getSnapshot，且要求连续两次读取严格 Object.is 稳定，
      // 否则在 React 19 中会触发 Maximum update depth exceeded。
      if (typeof getSnapshot === "function") {
        const snap1 = getSnapshot();
        const snap2 = getSnapshot();
        if (!Object.is(snap1, snap2)) {
          throw new Error("useSyncExternalStore getSnapshot must return a cached/stable reference");
        }
        cell.value = snap1;
        cell.getSnapshot = getSnapshot;
      } else {
        cell.value = undefined;
      }
      return cell.value;
    },
  };

  // 与真实 React 一样，布局副作用在离线替身里按普通副作用同步执行。
  React.useLayoutEffect = React.useEffect;
  // 最小类组件：只为错误边界（标签槽位的 LabelBoundary）服务。必须是普通函数，产物用 Component.call(this, props)。
  function Component(props) {
    this.props = props;
    this.state = null;
  }
  Component.prototype.isReactComponent = {};
  Component.prototype.setState = function (next) {
    this.state = { ...this.state, ...(typeof next === "function" ? next(this.state, this.props) : next) };
  };
  React.Component = Component;
  const classInstances = new Map();

  function childKey(base, child, index) {
    if (child !== null && child !== undefined && typeof child === "object" && !Array.isArray(child)
      && child.props !== undefined && child.props !== null && child.props.key !== undefined) {
      return base + "/$" + String(child.props.key);
    }
    return base + "/" + index;
  }

  function renderNode(node, key) {
    const base = key === undefined ? "root" : key;
    if (node === null || node === undefined || node === false || node === true) return null;
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, childKey(base, child, index)));
    if (typeof node !== "object") return node;
    const { type, props } = node;
    if (typeof type === "function" && type.prototype !== undefined && type.prototype.isReactComponent) {
      // 类组件：按 位置 + 类型名 + key 保持实例；子树渲染抛错时走 getDerivedStateFromError/componentDidCatch。
      const instanceKey = base + "/" + (type.name || "AnonymousClass") + (props.key === undefined ? "" : String(props.key));
      let inst = classInstances.get(instanceKey);
      if (inst === undefined) {
        inst = new type(props);
        classInstances.set(instanceKey, inst);
      }
      inst.props = props;
      const savedEffects = pendingEffects.length;
      try {
        return renderNode(inst.render(), instanceKey);
      } catch (error) {
        pendingEffects.length = savedEffects;
        if (typeof type.getDerivedStateFromError !== "function") throw error;
        inst.state = { ...inst.state, ...type.getDerivedStateFromError(error) };
        if (typeof inst.componentDidCatch === "function") inst.componentDidCatch(error);
        return renderNode(inst.render(), instanceKey);
      }
    }
    if (typeof type === "function") {
      const outer = cursor.element;
      const instanceKey = base + "/" + (type.name === undefined || type.name === "" ? "anonymous" : type.name)
        + (props.key === undefined ? "" : "$" + String(props.key));
      cursor.element = node;
      let element;
      try {
        element = withHooks(instanceKey, () => type(props));
      } finally {
        cursor.element = outer;
      }
      return renderNode(element, instanceKey);
    }
    const children = props.children === undefined ? [] : props.children.map((child, index) => renderNode(child, childKey(base, child, index)));
    return { type, props, children };
  }

  const harness = {
    React,
    render: null,
    document: createFakeDocument(),
    onCommit: overrides.onCommit || null,
    storeBailouts: 0,
    storeUpdates: 0,
  };

  function flushEffects(tree) {
    const batch = pendingEffects.splice(0, pendingEffects.length);
    if (typeof harness.onCommit === "function") harness.onCommit(tree);
    for (const item of batch) {
      if (item.index < 0) {
        item.fn();
        continue;
      }
      const prev = item.hooks[item.index];
      if (prev !== undefined && prev.hooks === true && typeof prev.cleanup === "function") {
        const cleanupPrev = prev.cleanup;
        prev.cleanup = undefined;
        cleanupPrev();
      }
      const cleanup = item.fn();
      item.hooks[item.index] = {
        hooks: true,
        deps: Array.isArray(item.deps) ? item.deps.slice() : item.deps,
        cleanup: typeof cleanup === "function" ? cleanup : undefined,
      };
    }
  }

  /**
   * 渲染一棵元素树，真正调用函数组件（因此 hook 会按真实顺序执行），
   * 并在顶层提交后按 React 时序执行 onCommit 与 useEffect。
   */
  function render(node, key) {
    const isRoot = renderDepth === 0;
    renderDepth += 1;
    let result;
    try {
      result = renderNode(node, key);
    } catch (error) {
      renderDepth -= 1;
      if (isRoot) pendingEffects.length = 0;
      throw error;
    }
    renderDepth -= 1;
    if (isRoot) flushEffects(result);
    return result;
  }

  harness.render = render;
  return harness;
}

/** 依赖数组比较（与 React 相同的逐项 Object.is 语义）。 */
function sameDeps(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (!Object.is(left[i], right[i])) return false;
  return true;
}

/**
 * 最小 document：事件监听 + `createElement("style")` / `head.appendChild`，
 * 后者用来验证插件自己插样式表并打上 data-plugin（宿主按包名清理/HMR 记账）。
 */
function createFakeDocument() {
  const listeners = new Map();
  const appended = [];
  const removed = [];
  const nodes = [];
  const head = {
    appendChild(node) {
      node.parent = head;
      appended.push(node);
      if (nodes.indexOf(node) === -1) nodes.push(node);
      return node;
    },
  };
  const document = {
    listeners,
    head,
    appended,
    removed,
    nodes,
    /** 测试用的显式挂载点：document.attach(node) 之后才能被 querySelectorAll 找到。 */
    attach(node) {
      if (node !== null && node !== undefined && nodes.indexOf(node) === -1) nodes.push(node);
      return node;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    dispatch(type, event) {
      const list = (listeners.get(type) || []).slice();
      for (const fn of list) fn(event === undefined ? {} : event);
      return list.length;
    },
    countOf(type) {
      return (listeners.get(type) || []).length;
    },
    /**
     * 只支持诊断探针真正用到的选择器：标签名、`.class`、`[attr]` / `[attr=value]`。
     * 不支持组合子，也不模拟 DOM 层级。
     */
    querySelectorAll(selector) {
      return nodes.filter((node) => matchesSelector(node, selector));
    },
    createElement(tagName) {
      const tag = String(tagName).toUpperCase();
      const node = {
        tagName: tag,
        className: "",
        attributes: {},
        children: [],
        textContent: "",
        innerHTML: "",
        hidden: false,
        parent: null,
        parentElement: null,
        style: {},
        setAttribute(name, value) {
          this.attributes[name] = String(value);
          if (name === "class") this.className = String(value);
        },
        getAttribute(name) {
          return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
        },
        addEventListener() {},
        removeEventListener() {},
        appendChild(child) {
          child.parent = this;
          child.parentElement = this;
          this.children.push(child);
          if (nodes.indexOf(child) === -1) nodes.push(child);
          return child;
        },
        getBoundingClientRect() {
          return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
        },
        remove() {
          const at = appended.indexOf(this);
          if (at >= 0) appended.splice(at, 1);
          const seen = nodes.indexOf(this);
          if (seen >= 0) nodes.splice(seen, 1);
          removed.push(this);
          this.parent = null;
          this.parentElement = null;
        },
        node: document,
      };
      return node;
    },
  };
  return document;
}

/** 诊断探针用到的极简选择器匹配（标签 / `.class` / `[attr]` / `[attr=value]`）。 */
function matchesSelector(node, selector) {
  if (node === null || node === undefined) return false;
  const text = String(selector).trim();
  if (text === "") return false;
  const classMatch = /\.([A-Za-z0-9_-]+)/.exec(text);
  const attrMatch = /\[([A-Za-z0-9_-]+)(?:=(["']?)([^\]"']*)\2)?\]/.exec(text);
  const tagText = text.replace(/\[[^\]]*\]/g, "").replace(/\.[A-Za-z0-9_-]+/g, "").trim();
  if (tagText !== "" && String(node.tagName).toUpperCase() !== tagText.toUpperCase()) return false;
  if (classMatch !== null) {
    const name = typeof node.className === "string" ? node.className : "";
    if (name.split(/\s+/).indexOf(classMatch[1]) === -1) return false;
  }
  if (attrMatch !== null) {
    const value = typeof node.getAttribute === "function" ? node.getAttribute(attrMatch[1]) : undefined;
    if (value === null || value === undefined) return false;
    if (attrMatch[3] !== undefined && attrMatch[3] !== "" && String(value) !== attrMatch[3]) return false;
  }
  return true;
}

/** 从 bundle 注册元信息（0.3.0 meta.stylesheets）提取样式文本；保留对旧 fake document 参数的兼容。 */
function styleTextOf(source) {
  const reg = source && typeof source.moduleRegistration?.meta === "function"
    ? source.moduleRegistration
    : source && typeof source.registration?.meta === "function"
      ? source.registration
      : source;
  if (reg && typeof reg.meta === "function") {
    const sheets = reg.meta()?.stylesheets || {};
    return Object.values(sheets)
      .map((desc) => (typeof desc.text === "function" ? desc.text({ asset: (ref) => ref }) : ""))
      .join("\n");
  }
  return (source?.appended || [])
    .filter((node) => node.tagName === "STYLE")
    .map((node) => node.textContent)
    .join("\n");
}

/* ================================================================== *
 * 加载打包产物
 * ================================================================== */

function loadBundle(file, harness = makeHarness()) {
  const code = fs.readFileSync(file, "utf8");
  const loadCalls = [];
  const sandbox = {
    document: harness.document,
    window: {
      __ModuleLoader__: {
        load(registration) {
          loadCalls.push(registration);
        },
      },
      listeners: new Map(),
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = this.listeners.get(type) || [];
        const at = list.indexOf(fn);
        if (at >= 0) list.splice(at, 1);
      },
      dispatch(type) {
        const list = (this.listeners.get(type) || []).slice();
        for (const fn of list) fn({});
        return list.length;
      },
    },
    console,
    setTimeout: harness.setTimeout || setTimeout,
    clearTimeout: harness.clearTimeout || clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: file });
  assert.equal(loadCalls.length, 1, "bundle must register exactly one module");
  const registration = loadCalls[0];
  assert.equal(registration.id, "dsh-model-navigator");
  const required = [];
  const require = (name) => {
    required.push(name);
    if (name === "react") return harness.React;
    // 只有显式挂了 harness.ReactDOM 的用例才提供 react-dom：默认仍然是「平台种子表里
    // 没有 react-dom」，用来覆盖内联回退路径（见下面的两个浮层渲染测试）。
    if (name === "react-dom" && harness.ReactDOM !== undefined && harness.ReactDOM !== null) return harness.ReactDOM;
    // 同理：默认「平台种子里没有官方 atoms」，用例可显式提供以覆盖复用路径。
    // 0.3.0-rc.2 推荐从 /client 子路径导入，保留包根作为旧宿主回退；
    // 显式挂了 PrimitivesClient / Primitives（含 null/false）时原样返回，以便测试无效导出回退。
    if (name === "@deepseek-ai/dsh-client-ui-primitives/client" && "PrimitivesClient" in harness) return harness.PrimitivesClient;
    if (name === "@deepseek-ai/dsh-client-ui-primitives" && "Primitives" in harness) return harness.Primitives;
    throw new Error(`unexpected require(${JSON.stringify(name)})`);
  };
  const exports = registration.factory(require);
  LAST_INJECT = Array.isArray(exports.inject) ? exports.inject.slice() : null;
  return {
    registration,
    exports,
    required,
    window: sandbox.window,
    render: harness.render,
    document: harness.document,
  };
}

/** 去掉注释后再做「是否残留现代语法」的检查。 */
function codeOf(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");
}

/** 把 vm realm 里的值（可能是 Map）转成可跨 realm 比较的普通结构。 */
function plain(value) {
  // vm realm 的 Map 与宿主 realm 的 Map 不同源，因此按形状识别。
  if (value && typeof value.entries === "function" && typeof value.size === "number" && typeof value.get === "function") {
    return Array.from(value.entries()).map((pair) => [pair[0], plain(pair[1])]);
  }
  // 注意用 Array.from：vm realm 的 Array.prototype.map 会把结果继续留在 vm realm，
  // 而 assert.deepStrictEqual 比较原型，跨 realm 数组会被判为「结构相同但引用不等」。
  if (Array.isArray(value)) return Array.from(value, plain);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) out[key] = plain(value[key]);
    return out;
  }
  return value;
}

test("bundle registers the expected module id and exports apply/inject", () => {
  const { exports } = loadBundle(CLIENT);
  assert.equal(typeof exports.apply, "function");
  assert.ok(Array.isArray(exports.inject));
});

test("bundle replaces the model seat without adding a second entry", () => {
  const code = codeOf(fs.readFileSync(CLIENT, "utf8"));
  assert.ok(code.includes("conversation.input.model"), "must use the official model seat");
  assert.ok(!code.includes("name: \"conversation.input.right\""), "must not add another entry");
});

test("generated core is one strict function scope without module syntax", () => {
  // 宿主加载器直接运行现代语法，不再转译；这里只守住「内联后仍是合法脚本」：
  // 所有 src/core 片段都在同一个严格模式 IIFE 里，且不残留 import / export。
  const source = fs.readFileSync(CLIENT, "utf8");
  const open = source.indexOf("var __core = (function () {");
  const start = source.indexOf("/* ==== src/core/identity.mjs");
  const end = source.indexOf("})();", start);
  assert.ok(open > 0 && start > open && end > start, "generated core markers must be present");
  const generated = source.slice(open, end);
  assert.ok(generated.includes('"use strict";'), "core keeps ESM strict semantics");
  for (const name of ["identity", "classify", "search", "sort", "draft", "preferences"]) {
    assert.ok(generated.includes(`/* ==== src/core/${name}.mjs`), `missing inlined ${name}.mjs`);
  }
  assert.doesNotMatch(generated, /^\s*(?:import|export)\s/m, "no module syntax may survive inlining");
  assert.ok(!source.includes("window.__DSH_MODEL_NAVIGATOR_CORE__"), "shipped bundle must not expose the test probe");
});

test("bundle reports the package version in diagnostics", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const { exports, window } = loadBundle(CLIENT);
  exports.apply(fakeCtx().ctx);
  assert.equal(window.__DSMN_DIAG__.version, pkg.version, "build must inject package.json version, not the template placeholder");
});

test("inline __core covers every src/core export", async () => {
  const modules = {
    identity: await import("../src/core/identity.mjs"),
    classify: await import("../src/core/classify.mjs"),
    search: await import("../src/core/search.mjs"),
    sort: await import("../src/core/sort.mjs"),
    draft: await import("../src/core/draft.mjs"),
    preferences: await import("../src/core/preferences.mjs"),
  };
  const { window } = loadBundle(PROBE);
  const core = window.__DSH_MODEL_NAVIGATOR_CORE__;
  assert.ok(core, "__core must be exposed on window for probe builds");

  for (const [name, mod] of Object.entries(modules)) {
    for (const key of Object.keys(mod)) {
      if (key === "default") continue;
      assert.ok(
        Object.prototype.hasOwnProperty.call(core, key),
        `inline __core is missing ${name}.${key}`,
      );
    }
  }
});

test("inline __core matches src/core on a representative catalog", async () => {
  const sortMod = await import("../src/core/sort.mjs");
  const draftMod = await import("../src/core/draft.mjs");
  const classifyMod = await import("../src/core/classify.mjs");
  const searchMod = await import("../src/core/search.mjs");
  const { window } = loadBundle(PROBE);
  const core = window.__DSH_MODEL_NAVIGATOR_CORE__;

  const origin = {
    groups: [
      { id: "vendor-b", label: "Vendor B", models: [{ id: "claude-sonnet", name: "Claude Sonnet" }] },
      {
        id: "deepseek-account",
        label: "DeepSeek",
        models: [
          { id: "deepseek-flash", name: "DeepSeek Flash" },
          { id: "qwen3-max", name: "Qwen3 Max" },
        ],
      },
    ],
  };
  const options = { classify: classifyMod.classifyModel };
  // 跨 realm 的 deepStrictEqual 会因为原型不同而失败，这里比较规范化后的 JSON。
  assert.equal(
    JSON.stringify(plain(core.buildCatalog(origin, options))),
    JSON.stringify(plain(sortMod.buildCatalog(origin, options))),
  );

  const providers = core.buildCatalog(origin, options).providers;
  assert.equal(
    JSON.stringify(plain(core.searchModels(providers, "qwen"))),
    JSON.stringify(plain(searchMod.searchModels(providers, "qwen"))),
  );
  assert.equal(JSON.stringify(core.searchModels(providers, "")), "[]");

  const state = {
    groups: origin.groups.map((group) => ({
      id: group.id,
      label: group.label,
      models: group.models.map((model) => ({
        id: model.id,
        name: model.name,
        reasoning: { efforts: [{ id: "low", name: "Low" }], defaultEffort: "low" },
      })),
    })),
    current: { provider: "deepseek-account", model: "deepseek-flash" },
  };
  const draft = core.createDraft("session-1", state.current, 0);
  assert.equal(
    JSON.stringify(plain(core.resolveDraft(draft, state, {}))),
    JSON.stringify(plain(draftMod.resolveDraft(draft, state, {}))),
  );
  assert.equal(
    JSON.stringify(core.buildSelection("p", "m", "provider-default")),
    JSON.stringify({ provider: "p", model: "m" }),
  );
  assert.equal(
    JSON.stringify(core.buildSelection("p", "m", "low")),
    JSON.stringify({ provider: "p", model: "m", reasoningEffort: "low" }),
  );
});

/* ================================================================== *
 * 运行时 smoke：apply → register → inject → 真的渲染一次
 * ================================================================== */

const SNAPSHOT = {
  current: { provider: "deepseek-account", model: "deepseek-flash" },
  routable: true,
  groups: [
    {
      id: "deepseek-account",
      label: "DeepSeek",
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek Flash",
          reasoning: { efforts: [{ id: "low", name: "低" }, { id: "high", name: "高" }], defaultEffort: "low" },
        },
        { id: "deepseek-chat", name: "DeepSeek Chat" },
      ],
    },
    {
      id: "vendor-b",
      label: "Vendor B",
      models: [{ id: "qwen3-max", name: "Qwen3 Max", reasoning: { efforts: [{ id: "low", name: "Low" }] } }],
    },
  ],
  failures: [],
  status: "ready",
};

/**
 * 造一个最小 ctx：只提供模板真正读取的服务。
 * 会记录 register 调用与注入回调，便于断言「只注册 conversation.input.right」。
 */
/**
 * 复刻真实客户端 ctx 的**属性访问门禁**。
 *
 * 0.2.0-rc.2 的 client ctx 只会给「在 inject 里声明过」的服务开放属性访问，
 * 其余名字（哪怕容器里根本没有这个服务）一读就抛
 * `cannot get property "<name>" without inject`；ctx.get/effect/on 是白名单动词。
 * 0.1.0 就是因为在 apply 里读了未声明的 ctx.styles / ctx.locale 而把整个
 * web boot 拖挂的，所以这里必须一致，否则这类缺陷会静默通过。
 * @param options.declared - 覆盖声明列表（默认取最近一次 loadBundle 读到的 inject）。
 * @param options.strictInject - 传 false 可关闭门禁（只用于验证门禁本身的用例）。
 */
function fakeCtx(options = {}) {
  const registrations = [];
  const styles = [];
  const localeRegistrations = [];
  const slotInjectCalls = [];
  const selectCalls = [];
  const inspectRegistrations = [];
  let inspectDisposals = 0;
  const declared = new Set(options.declared ?? LAST_INJECT ?? []);
  const strict = options.strictInject !== false;
  const accesses = [];

  const services = {
    slots: {
      inject(key, callback) {
        slotInjectCalls.push(key);
        callback();
        return () => {};
      },
      register(options_, component) {
        registrations.push({ options: options_, component });
        return () => {};
      },
    },
    sessions: {
      subagentAddress: () => undefined,
      ...(options.sessionBinding !== undefined ? { binding: options.sessionBinding } : {}),
    },
    "remote.session": {},
    "remote.models": {},
    "remote.subagents": {},
    remote: {
      get session() { return ctx["remote.session"]; },
      get models() { return ctx["remote.models"]; },
      get subagents() { return ctx["remote.subagents"]; },
    },
    // fakeCtx 只模拟属性门禁；真实 Cordis 的激活等待语义由 verify-host.mjs 覆盖。
    uiResponsive: {},
    modelDirectories: {
      directoryFor: () => {
        // The real resolver reads the calling plugin's remote.session / remote.models /
        // remote.subagents only when constructing a directory. Other pickers can hide a missing dependency.
        if (options.coldDirectory) {
          void ctx.remote.session;
          void ctx.remote.models;
          void ctx.remote.subagents;
        }
        return ({
        store: {
          subscribe: () => () => {},
          getSnapshot: () => SNAPSHOT,
        },
        load: () => Promise.resolve(SNAPSHOT),
        select: (selection) => { selectCalls.push(selection); return Promise.resolve({ ok: true }); },
        });
      },
    },
    locale: {
      register: (ns, dict) => { localeRegistrations.push([ns, dict]); return () => {}; },
      bind: options.localeBind ?? (() => (key) => key),
      ...(options.resolveText !== undefined ? { resolveText: options.resolveText } : {}),
      ...(options.localeSubscribe !== undefined ? { subscribe: options.localeSubscribe } : {}),
      ...(options.localeSnapshot !== undefined ? { getSnapshot: options.localeSnapshot } : {}),
    },
    cordisInspect: {
      register(registration) {
        inspectRegistrations.push(registration);
        return () => { inspectDisposals += 1; };
      },
    },
  };

  if (options.withInspect === false) delete services.cordisInspect;
  // SlotCore 读接口（label / options / pane 三个子槽位共用）：labelApi:false 模拟没有读接口的宿主。
  const labelSubscribers = [];
  const slotSubscribers = new Map();
  if (options.labelApi !== false) {
    services.slots.entriesOfSlot = (key) => {
      if (options.labelEntriesThrow) throw new Error(`slot "${key}" is not declared`);
      if (key === "conversation.input.model.label") return options.labelEntries ?? [];
      if (key === "conversation.input.model.options") return options.optionEntries ?? [];
      if (key === "conversation.input.model.pane") return options.paneEntries ?? [];
      return [];
    };
    services.slots.subscribe = (key, fn) => {
      labelSubscribers.push(fn);
      let list = slotSubscribers.get(key);
      if (list === undefined) {
        list = [];
        slotSubscribers.set(key, list);
      }
      list.push(fn);
      return () => {
        const at = labelSubscribers.indexOf(fn);
        if (at >= 0) labelSubscribers.splice(at, 1);
        const keyAt = list.indexOf(fn);
        if (keyAt >= 0) list.splice(keyAt, 1);
      };
    };
    services.slots.getVersion = (key) => {
      if (key === "conversation.input.model.label") return options.labelVersion ?? 0;
      if (key === "conversation.input.model.options") return options.optionVersion ?? 0;
      if (key === "conversation.input.model.pane") return options.paneVersion ?? 0;
      return 0;
    };
  }

  const ctx = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop === "then") return undefined;
      if (prop === "get") return (name) => services[name];
      if (prop === "effect") {
        return (callback) => {
          const dispose = callback();
          return typeof dispose === "function" ? dispose : () => {};
        };
      }
      if (prop === "on") return () => () => {};
      accesses.push(prop);
      if (Object.prototype.hasOwnProperty.call(services, prop) && (!strict || declared.has(prop))) return services[prop];
      throw new Error(`cannot get property "${prop}" without inject`);
    },
    set() {
      throw new Error("ctx is read-only");
    },
  });

  return {
    ctx,
    registrations,
    styles,
    localeRegistrations,
    slotInjectCalls,
    selectCalls,
    inspectRegistrations,
    inspectDisposals: () => inspectDisposals,
    declared,
    accesses,
    labelSubscribers,
    slotSubscribers,
  };
}

/** 收集渲染树里的 className（渲染器会真的展开函数组件）。 */
function classNames(tree, out = []) {
  if (tree === null || tree === undefined) return out;
  if (Array.isArray(tree)) {
    for (const item of tree) classNames(item, out);
    return out;
  }
  if (typeof tree !== "object") return out;
  if (typeof tree.props.className === "string") out.push(tree.props.className);
  classNames(tree.children, out);
  return out;
}

/** 收集带 data-depth 的行，返回 [{depth, className}]。 */
function depthRows(tree, out = []) {
  if (tree === null || tree === undefined) return out;
  if (Array.isArray(tree)) {
    for (const item of tree) depthRows(item, out);
    return out;
  }
  if (typeof tree !== "object") return out;
  if (tree.props["data-depth"] !== undefined) out.push({ depth: String(tree.props["data-depth"]), className: tree.props.className });
  depthRows(tree.children, out);
  return out;
}

test("apply() registers the model seat at priority -20, with id/locale", () => {
  const { registration, exports, document: fakeDocument, window } = loadBundle(CLIENT);
  const { ctx, registrations, slotInjectCalls, localeRegistrations, accesses } = fakeCtx();
  exports.apply(ctx);

  assert.deepEqual(slotInjectCalls, ["conversation.input.model", "settings.general.item"]);
  assert.equal(registrations.length, 2);
  assert.equal(registrations[0].options.name, "conversation.input.model");
  assert.equal(registrations[0].options.id, "dsh-model-navigator");
  assert.equal(registrations[0].options.priority, -20);
  assert.equal(registrations[0].options.locale, "model-navigator");
  assert.equal(typeof registrations[0].component, "function");

  // 模型入口只占用 single 槽位，不在 right 槽位增加第二个按钮。
  assert.ok(
    registrations.every((entry) => entry.options.name !== "conversation.input.right"),
    "must not register a second composer entry",
  );

  // 设置行：General 页面里的一项，自带文案与写入路径
  const settings = registrations[1];
  assert.equal(settings.options.name, "settings.general.item");
  assert.equal(settings.options.id, "dsh-model-navigator");
  assert.equal(settings.options.order, 40);
  assert.equal(settings.options.locale, "model-navigator");
  assert.equal(typeof settings.component, "function");

  // 样式：0.3.0-rc.2 改为由模块 meta.stylesheets 交宿主 DocumentStyles 托管，不在 apply() 手工插 <style>
  assert.equal(fakeDocument.appended.length, 0, "apply() 不得再手工向 document.head 插入 <style>");
  assert.equal(typeof registration.meta, "function", "模块必须导出 meta() 以声明 stylesheets");
  const sheets = registration.meta()?.stylesheets;
  assert.ok(sheets && typeof sheets["src/client/model-navigator.css"]?.text === "function", "必须声明 src/client/model-navigator.css");
  const css = sheets["src/client/model-navigator.css"].text({ asset: (ref) => ref });
  assert.ok(css.includes(".dsmn_trigger{"), "样式必须包含 .dsmn_trigger 规则");
  assert.ok(css.includes("--dsw-alias-"), "styles must use theme aliases");
  assert.ok(!css.includes("!important"), "styles must not fight other plugins");
  assert.equal(window.__DSMN_DIAG__.styles.mode, "meta", "DIAG.styles.mode 必须标记为 meta");
  assert.equal("inserted" in window.__DSMN_DIAG__.styles, false, "DIAG.styles 不再保留已过时的 inserted 字段");
  assert.ok(window.__DSMN_DIAG__.styles.length > 0, "DIAG.styles.length 必须记录样式长度");
  assert.equal(localeRegistrations.length, 1);
  assert.equal(localeRegistrations[0][0], "model-navigator");

  // 门禁回归：apply 期间访问过的每个属性都必须在 inject 里声明（或属于白名单动词）
  const verbs = new Set(["effect", "on", "get", "provide"]);
  for (const name of accesses) {
    assert.ok(
      verbs.has(name) || exports.inject.includes(name),
      `apply 读了未声明的 ctx.${name}；真实客户端 ctx 会抛 "cannot get property ... without inject" 并拖挂整个 web boot`,
    );
  }
  assert.ok(exports.inject.includes("locale"), "locale 必须声明：apply 与组件都要用它");
});

test("客户端 ctx 门禁自检：未声明的服务名必须抛错，且 apply 不会把异常抛给宿主", () => {
  const { exports } = loadBundle(CLIENT);

  // 1) 门禁本身：即便某个服务真实存在，没声明也读不到
  const strict = fakeCtx({ declared: ["slots"], strictInject: true });
  assert.throws(() => strict.ctx.locale, /cannot get property "locale" without inject/);

  // 2) 关掉门禁后再把插件用到的服务也拿掉，apply 仍然不能抛（否则整个 boot 会失败）
  const bare = fakeCtx({ declared: [], strictInject: false });
  assert.doesNotThrow(() => exports.apply(bare.ctx));
});

test("诊断 provider：ModelNavigatorDiag.probe 注册、只读、结果可 JSON 过线", () => {
  const harness = makeHarness();
  const { exports, document: fakeDocument } = loadBundle(CLIENT, harness);
  const { ctx, inspectRegistrations, slotInjectCalls } = fakeCtx();
  exports.apply(ctx);

  assert.deepEqual(slotInjectCalls, ["conversation.input.model", "settings.general.item"]);
  assert.equal(inspectRegistrations.length, 1, "必须注册一个客户端 inspect provider");
  const provider = inspectRegistrations[0];
  assert.equal(provider.manifest.id, "ModelNavigatorDiag");
  assert.equal(typeof provider.manifest.description, "string");
  assert.deepEqual(plain(provider.manifest.methods.map((method) => method.name)), ["probe"]);
  // schema 形状对齐官方内置 provider（EMPTY_INPUT / ANY_OUTPUT）
  assert.deepEqual(plain(provider.manifest.methods[0].inputSchema), {
    type: "object",
    properties: {},
    additionalProperties: false,
  });
  assert.equal(typeof provider.manifest.methods[0].outputSchema.description, "string");

  // 造一小段输入框右下角的 DOM（探针就靠它证明「那一排到底有没有我们」）
  const trailing = fakeDocument.createElement("div");
  trailing.setAttribute("class", "row");
  const standard = fakeDocument.createElement("div");
  standard.setAttribute("class", "standardControls");
  standard.innerHTML = '<button class="dsmn_trigger">模型导航器</button>';
  const ours = fakeDocument.createElement("div");
  ours.setAttribute("class", "dsmn_root");
  const workbuddy = fakeDocument.createElement("div");
  workbuddy.setAttribute("class", "workbuddy-probe");
  standard.appendChild(ours);
  standard.appendChild(workbuddy);
  trailing.appendChild(standard);
  const trigger = fakeDocument.createElement("button");
  trigger.setAttribute("class", "dsmn_trigger");
  const styleTag = fakeDocument.createElement("style");
  styleTag.setAttribute("data-plugin", "dsh-model-navigator");
  styleTag.textContent = ".dsmn-root{}";
  fakeDocument.head.appendChild(styleTag);
  for (const node of [trailing, standard, ours, workbuddy, trigger]) fakeDocument.attach(node);

  const result = provider.query("probe", null, {});
  assert.equal(result.dom.ok, true, "有 document 时必须给出现场 DOM 摘要");
  assert.equal(result.dom.standardControls.className, "standardControls");
  assert.equal(result.dom.standardControlsChildren.length, 2);
  assert.equal(result.dom.triggerCount, 1);
  assert.equal(result.dom.rootCount, 1);
  assert.equal(result.dom.trailing.className, "row");
  assert.ok(result.dom.stylePlugins.includes("dsh-model-navigator"));
  assert.equal(result.diag.plugin, "dsh-model-navigator");
  assert.equal(result.diag.composer.injectCalls, 0, "本用例没有渲染入口，计数必须是 0");
  assert.ok(Array.isArray(result.diag.errors));

  // 只读：再查一次结果相同，且必须能被 JSON 序列化（inspect 只走 JSON 通道）
  assert.deepEqual(plain(provider.query("probe", null, {})), plain(result));
  assert.ok(JSON.parse(JSON.stringify(result)).dom.ok);
});

test("cordisInspect 服务缺失时插件照常激活，只在诊断里记一笔", () => {
  const harness = makeHarness();
  const { exports, window } = loadBundle(CLIENT, harness);
  const { ctx, registrations, inspectRegistrations } = fakeCtx({ withInspect: false });
  assert.doesNotThrow(() => exports.apply(ctx));
  assert.equal(registrations.length, 2, "缺诊断服务不能影响正常注册");
  assert.equal(inspectRegistrations.length, 0);
  const diag = window.__DSMN_DIAG__;
  assert.ok(diag, "window.__DSMN_DIAG__ 必须留给用户自证");
  assert.match(String(diag.inspect.error), /unavailable/);
  assert.equal(diag.inspect.registered, false);
});

test("inject(sessionId) returns an identity-stable face", () => {
  const { exports } = loadBundle(CLIENT);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const options = registrations[0].options;

  const first = options.inject("session-1");
  const second = options.inject("session-1");
  assert.equal(first, second, "face must be cached per session (renderer caches by binding identity)");
  assert.notEqual(first, options.inject("session-2"));

  assert.equal(first.sessionId, "session-1");
  assert.equal(first.available, true);
  assert.equal(typeof first.load, "function");
  assert.equal(typeof first.select, "function");
  assert.equal(typeof first.t, "function");
  assert.equal(typeof first.store.getPreferences, "function");
  assert.equal(typeof first.directory.getSnapshot, "function");
});

test("first picker can resolve a cold directory without a Codex or WorkBuddy consumer", () => {
  const { exports, render } = loadBundle(CLIENT);
  const { ctx, registrations } = fakeCtx({ coldDirectory: true });
  exports.apply(ctx);
  const registration = registrations[0];
  const face = registration.options.inject("cold-session");
  assert.equal(face.available, true, String(face.lastError));
  assert.equal(face.reason, null);
  let tree = render(registration.component(face));
  const trigger = findElement(tree, n => n.props.className === "dsmn_trigger");
  assert.equal(trigger.props.disabled, false);
  trigger.props.onClick();
  tree = render(registration.component(face));
  assert.ok(findElement(tree, n => n.props.role === "menu"));
});

test("a cached directory can mask missing wire dependencies but a cold one cannot", () => {
  const { exports } = loadBundle(CLIENT);
  const declared = exports.inject.filter(name => name !== "remote" && name !== "remote.session");
  const warm = fakeCtx({ declared });
  exports.apply(warm.ctx);
  assert.equal(warm.registrations[0].options.inject("warm").available, true);
  const cold = fakeCtx({ declared, coldDirectory: true });
  exports.apply(cold.ctx);
  assert.equal(cold.registrations[0].options.inject("cold").available, false);
});

test("inject() degrades to unavailable when the session is a subagent address", () => {
  const { exports } = loadBundle(CLIENT);
  const { ctx, registrations } = fakeCtx();
  ctx.sessions.subagentAddress = () => "subagent:1";
  exports.apply(ctx);
  const options = registrations[0].options;

  const face = options.inject("session-9");
  assert.equal(face.available, false);
  assert.equal(face.directory, null, "must not touch modelDirectories for an addressed subagent");
  assert.equal(options.inject("session-9"), face);
});

test("子会话不占位（reason=subagent-session → null），但必须在 DIAG 里留痕", () => {
  const harness = makeHarness();
  const { exports, render, window } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  ctx.sessions.subagentAddress = () => "subagent:1";
  exports.apply(ctx);

  const face = registrations[0].options.inject("session-9");
  assert.equal(face.reason, "subagent-session");
  const tree = render(registrations[0].component({ ...face, t: (key) => key, locked: false }));
  assert.equal(tree, null, "子会话不渲染任何东西");
  assert.equal(window.__DSMN_DIAG__.composer.subagentSkips, 1, "静默也要留痕，便于事后定位");
});

test("触发器标题显示宿主的模型名（宿主目录字段是 name，不是 originalName）", () => {
  const { exports, render } = loadBundle(CLIENT);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");
  const tree = render(registrations[0].component({ ...face, t: (key) => key, locked: false }));

  const label = findElement(tree, (node) => node.props.className === "dsmn_triggerLabel");
  assert.ok(label, "触发器标题必须存在");
  // 回归点：0.1.1/0.1.2 早期只读 alias/originalName，而宿主目录里模型对象就是
  // { id, name, reasoning } —— 标题取到 undefined，渲染成空字符串，
  // 入口只剩一个空药丸，用户报告「看不到入口」。
  assert.equal(textOf(label), "DeepSeek Flash", "触发器必须显示宿主给的模型名");
  const trigger = findElement(tree, (node) => node.props.className === "dsmn_trigger");
  assert.match(textOf(trigger), /^DeepSeek Flash/);
  assert.match(textOf(trigger), /低/, "档位文案来自宿主元数据（defaultEffort=low → 低）");
});

test("触发器标题兼容只给 modelName 的宿主目录对象", () => {
  const { exports, render } = loadBundle(CLIENT);
  const { ctx, registrations } = fakeCtx();
  const base = ctx.modelDirectories.directoryFor;
  const alt = {
    ...SNAPSHOT,
    groups: [
      {
        id: "deepseek-account",
        label: "DeepSeek",
        models: [{ id: "deepseek-flash", modelName: "Flash 别名", reasoning: { efforts: [{ id: "low", name: "低" }] } }],
      },
    ],
  };
  ctx.modelDirectories.directoryFor = (sessionId) => {
    const resolved = base(sessionId);
    return { ...resolved, store: { subscribe: () => () => {}, getSnapshot: () => alt } };
  };
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");
  const tree = render(registrations[0].component({ ...face, t: (key) => key, locked: false }));
  const label = findElement(tree, (node) => node.props.className === "dsmn_triggerLabel");
  assert.equal(textOf(label), "Flash 别名");
});

test("inject() 解析失败时渲染可见占位并可重试（0.1.1 曾静默 return null）", () => {
  const harness = makeHarness();
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  const realDirectoryFor = ctx.modelDirectories.directoryFor;
  ctx.modelDirectories.directoryFor = () => { throw new Error("session resolved no binding"); };
  exports.apply(ctx);
  const options = registrations[0].options;

  const face = options.inject("session-3");
  assert.equal(face.available, false);
  assert.equal(face.directory, null);
  assert.equal(face.reason, "directory-unavailable");

  // 回归点：0.1.1 在这里返回 null → 入口永久静默消失（且没有任何日志）。
  const pending = render(registrations[0].component({ ...face, t: (key) => key, locked: false }));
  assert.ok(pending, "解析失败也必须渲染出可见的东西");
  assert.equal(pending.props.className, "dsmn_root");
  const placeholder = findElement(pending, (node) => node.props.className === "dsmn_trigger");
  assert.ok(placeholder, "占位药丸必须存在");
  assert.equal(placeholder.props["aria-disabled"], "true");
  assert.notEqual(placeholder.props.disabled, true, "占位必须可点：点一下就是一次手动重试");
  assert.match(String(placeholder.props.title), /directory-unavailable/);
  assert.match(String(placeholder.props.title), /session resolved no binding/);

  // 目录稍后就绪：点占位重试 → 同一个 face 原地补齐 → 下一次渲染就是真正的入口
  ctx.modelDirectories.directoryFor = realDirectoryFor;
  placeholder.props.onClick();
  assert.equal(face.available, true);
  const ready = render(registrations[0].component({ ...face, t: (key) => key, locked: false }));
  const real = findElement(ready, (node) => node.props.className === "dsmn_trigger");
  assert.ok(real, "解析成功后必须渲染真正的触发器");
  assert.notEqual(real.props["aria-disabled"], "true");
  assert.notEqual(real.props.disabled, true);
});

test("0.1.6 回归：重试成功后组件用 live 状态恢复，旧 props 快照也不再渲染占位（0.1.5 曾无限重试）", () => {
  // 0.1.5 的缺陷：resolve() 只补齐 face 对象本身，组件收到的 props 是宿主 inject 时
  // 拍下的旧快照；setTick 重放旧 props → 永远渲染占位 → effect 里的 setTimeout(retry)
  // 无限循环（真实页面累计 27927 渲染 / 27867 占位）。0.1.6 起重试成功后把 face 的
  // 最新值写进组件 state（props.resolve.__dsmn_face），旧 props 也能渲染出真正入口。
  const harness = makeHarness();
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  const realDirectoryFor = ctx.modelDirectories.directoryFor;
  ctx.modelDirectories.directoryFor = () => { throw new Error("session resolved no binding"); };
  exports.apply(ctx);
  const options = registrations[0].options;

  const face = options.inject("session-3");
  assert.equal(face.available, false);
  const pending = render(registrations[0].component({ ...face, t: (key) => key, locked: false }));
  const placeholder = findElement(pending, (node) => node.props.className === "dsmn_trigger");
  assert.ok(placeholder, "占位药丸必须存在");

  // 目录就绪：点占位重试。注意组件 props 仍然是旧快照——这正是 0.1.5 的死循环入口。
  ctx.modelDirectories.directoryFor = realDirectoryFor;
  placeholder.props.onClick();
  assert.equal(face.available, true, "face 必须被原地补齐");

  // 关键回归点：构造一份「directory 仍为 null」的陈旧 props 重渲染，
  // 0.1.5 会渲染占位；0.1.6 借 live 状态渲染真正的入口。
  const staleProps = { ...face, t: (key) => key, locked: false, directory: null, available: false, reason: "directory-unavailable" };
  const after = render(registrations[0].component(staleProps));
  const real = findElement(after, (node) => node.props.className === "dsmn_trigger");
  assert.ok(real, "旧 props 快照下也必须渲染出触发器");
  assert.notEqual(String(real.props["aria-disabled"]), "true", "不得再是禁用占位——占位循环已被打破");
});

test("ModelNavigator renders a closed trigger without throwing", () => {
  const harness = makeHarness();
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");

  const tree = render(registrations[0].component({ ...face, t: (key) => key, locked: false }));
  assert.ok(tree, "component must render");
  assert.equal(tree.type, "div");
  assert.equal(tree.props.className, "dsmn_root");
  const names = classNames(tree);
  assert.ok(names.includes("dsmn_trigger"), "trigger must render");
  assert.ok(!names.includes("dsmn_menu"), "popover must stay closed");
});

/**
 * 测试用翻译器：默认回显 key，但把会影响「按文字定位供应商行」的词条换成可读文案。
 * `deepseek-account` 按官方行为走本地化词条（官方 MenuGroup 也是硬编码这一条）。
 */
const T = (key) =>
  key === "providerAccount" ? "DeepSeek 账户" : key === "familyOther" ? "其他" : key;

test("两级流程：root 的「模型」cell 点模型即切换；「思维强度」cell 原样提交 reasoningEffort", async () => {
  const f = navigatorFixture();
  let tree = f.open();
  assert.equal(paneOf(tree), "root", "当前选择可寻址时先进 root（与官方一致）");
  assert.deepEqual(collectElements(tree, n => typeof n.props["data-cell"] === "string").map(n => n.props["data-cell"]), ["model", "effort"]);
  assert.match(textOf(findElement(tree, n => n.props["data-cell"] === "model")), /DeepSeek Flash/);
  assert.match(textOf(findElement(tree, n => n.props["data-cell"] === "effort")), /低/, "未指定档位时显示模型默认档");

  findElement(tree, n => n.props["data-cell"] === "effort").props.onClick();
  tree = f.draw();
  assert.equal(paneOf(tree), "effort");
  const levels = collectElements(tree, n => n.props["data-depth"] === "4");
  assert.equal(levels.length, 2, "deepseek-flash 公布了 low/high 两档");
  assert.equal(levels[0].props["aria-checked"], "true", "勾选生效中的默认档");
  findElement(tree, n => n.props["data-depth"] === "4" && textOf(n).includes("高")).props.onClick();
  await flush();
  assert.deepEqual(plain(f.selectCalls), [{ provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "high" }], "提交必须携带真实档位");
  assert.equal(paneOf(f.draw()), null, "成功后关闭");

  f.chooseChat().props.onClick();
  await flush();
  assert.deepEqual(plain(f.selectCalls)[1], { provider: "deepseek-account", model: "deepseek-chat" }, "没有档位的模型点击即切换");
});

test("0.1.3 回归：供应商标题取宿主的 name；按厂商分桶；未识别的进「其他」；单家族平铺", () => {
  // 与 宿主 WorkBuddy 目录快照 同形：宿主的组显示名在 `name` 上，
  // 模型名里已经带上了计费与促销后缀（由 workbuddy 宿主自己拼好）。
  const WORKBUDDY = {
    current: { provider: "workbuddy", model: "hy4-preview" },
    routable: true,
    status: "ready",
    failures: [],
    groups: [
      {
        id: "workbuddy",
        name: "WorkBuddy",
        models: [
          { id: "hy4-preview", name: "Hy4 preview · x0.29 · 夜间免费" },
          { id: "hy3", name: "Hy3 · x0.00 · 限时免费" },
          { id: "glm-5.3", name: "GLM-5.3" },
          { id: "kimi-k3-1", name: "Kimi-K3.1" },
          { id: "minimax-m3", name: "MiniMax-M3" },
          { id: "space-bunny", name: "Space-Bunny" },
        ],
      },
      {
        id: "deepseek-account",
        name: "DeepSeek Account",
        models: [{ id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" }],
      },
    ],
  };
  const f = navigatorFixture({ directory: staticDirectory(WORKBUDDY) });
  f.expandProviders("deepseek-account");
  const tree = f.openModels();
  const groupTitle = (section) => textOf(findElement(findElement(section, n => String(n.props.className).includes("dsmn_menuGroupLabel")), n => n.props.className === "dsmn_groupLabelText"));

  // 缺陷 A：组显示名必须取 `name`（0.1.2 读不存在的 `label` → 回退到裸 id）
  const workbuddy = sectionOf(tree, "provider", "workbuddy");
  assert.ok(workbuddy, "两个供应商都要出现");
  assert.equal(groupTitle(workbuddy), "WorkBuddy", "供应商标题必须用宿主给的 group.name");

  // 官方对 deepseek-account 硬编码本地化词条，我们跟随
  const account = sectionOf(tree, "provider", "deepseek-account");
  assert.equal(groupTitle(account), "DeepSeek 账户");

  // 缺陷 B：家族标题必须是家族名；无法识别的进「其他」，绝不能拿模型 ID 当标题
  const families = collectElements(workbuddy, n => n.props["data-depth"] === "2")
    .map(n => textOf(findElement(n, c => c.props.className === "dsmn_groupLabelText")));
  for (const label of ["Hunyuan", "GLM", "Kimi", "MiniMax", "其他"]) {
    assert.ok(families.includes(label), `家族标题必须出现：${label}`);
  }
  assert.ok(!families.some(label => label.includes("hy4-preview")), "家族标题绝不能是模型 ID（0.1.2 的「hy4-preview 8 个模型」）");

  // 模型行显示宿主的 name（计费/促销后缀由宿主拼好），完整 ID 走 title
  const hy4 = findElement(workbuddy, n => n.props["data-depth"] === "3" && textOf(n).includes("Hy4 preview · x0.29 · 夜间免费"));
  assert.ok(hy4, "模型行必须原样显示宿主的 name");
  assert.equal(hy4.props.title, "Hy4 preview · x0.29 · 夜间免费 (hy4-preview)", "title 带上完整模型 ID");

  // 计划 §5.6：只有一个普通家族的供应商平铺，不出现家族标题
  assert.equal(collectElements(account, n => n.props["data-depth"] === "2").length, 0, "单家族供应商必须平铺");
  assert.equal(collectElements(account, n => n.props["data-depth"] === "3").length, 1, "deepseek-account 只应有一行模型");
});

test("S01：从模型行打开思维强度页后点菜单外部取消 → 0 次选择写入", async () => {
  const f = navigatorFixture();
  const tree = f.openModels();
  findElement(tree, n => n.props["data-action"] === "open-effort" && n.props["data-model-id"] === "deepseek-flash").props.onClick();
  assert.equal(collectElements(f.draw(), n => n.props["data-depth"] === "4").length, 2, "思维档位应已展开");
  // 新面板没有关闭按钮，官方靠 Esc/外点
  f.document.dispatch("pointerdown", { target: { nodeName: "BODY" } });
  await Promise.resolve();
  assert.equal(paneOf(f.draw()), null, "外部点击关闭菜单");
  assert.equal(f.selectCalls.length, 0, "取消不得写模型");
  assert.deepEqual(plain(f.props.directory.getSnapshot().current), { provider: "deepseek-account", model: "deepseek-flash" }, "取消不得改当前选择");
});

test("UI09/S01：Esc 与外部点击取消都不提交，并释放文档监听", async () => {
  const harness = makeHarness();
  const { exports, render, document: fakeDocument } = loadBundle(CLIENT, harness);
  const { ctx, registrations, selectCalls } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");
  const props = { ...face, t: (key) => key, locked: false };

  const closed = render(registrations[0].component(props));
  findElement(closed, (node) => node.props.className === "dsmn_trigger").props.onClick();
  let tree = render(registrations[0].component(props));
  assert.equal(fakeDocument.countOf("keydown"), 1, "打开后必须挂一次 keydown 监听");

  fakeDocument.dispatch("keydown", { key: "Escape" });
  await Promise.resolve();
  tree = render(registrations[0].component(props));
  assert.ok(!findElement(tree, (node) => node.props.className === "dsmn_menu"), "Esc 必须关闭菜单");
  assert.equal(selectCalls.length, 0, "Esc 不得提交模型");
  assert.equal(fakeDocument.countOf("keydown"), 0, "关闭后必须移除监听（不泄漏）");

  // 再次打开 → 外部 pointerdown 关闭
  findElement(tree, (node) => node.props.className === "dsmn_trigger").props.onClick();
  tree = render(registrations[0].component(props));
  assert.equal(fakeDocument.countOf("pointerdown"), 1);
  fakeDocument.dispatch("pointerdown", { target: { nodeName: "BODY" } });
  await Promise.resolve();
  tree = render(registrations[0].component(props));
  assert.ok(!findElement(tree, (node) => node.props.className === "dsmn_menu"), "外部点击必须关闭菜单");
  assert.equal(selectCalls.length, 0, "外部点击不得提交模型");
  assert.equal(fakeDocument.countOf("pointerdown"), 0, "关闭后必须移除监听（不泄漏）");
});

test("ModelNavigator returns null when the user disables the plugin", () => {
  const harness = makeHarness({
    useSyncExternalStore() {
      return {
        enabled: false,
        grouping: "channel-first",
        showSearch: true,
        providerPins: [],
        favorites: [],
        modelOverrides: [],
        rules: [],
        collapsedFamilies: {},
      };
    },
  });
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");
  assert.equal(render(registrations[0].component({ ...face, t: (key) => key })), null);
});

test("ModelNavigator tolerates a null DIRECTORY snapshot (load not finished)", () => {
  const harness = makeHarness();
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  ctx.modelDirectories.directoryFor = () => ({
    store: { subscribe: () => () => {}, getSnapshot: () => null },
    load: () => Promise.resolve(null),
    select: () => Promise.resolve({ ok: true }),
  });
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");
  const props = { ...face, t: (key) => key };

  const closed = render(registrations[0].component(props));
  assert.ok(closed, "must still render a trigger while the catalog loads");
  const trigger = findElement(closed, (node) => node.props.className === "dsmn_trigger");
  assert.ok(trigger, "trigger must render with a null snapshot");
  trigger.props.onClick();

  const opened = render(registrations[0].component(props));
  const notes = findElement(opened, (node) => node.props.className === "dsmn_status");
  assert.ok(notes, "must show a loading note instead of crashing");
  assert.equal(textOf(notes), "loading");
  assert.equal(depthRows(opened).length, 0, "must not invent rows without a snapshot");
});

/** 把一棵元素树里的文本拼起来，用于按文案找行。 */
function textOf(tree, out = []) {
  if (tree === null || tree === undefined || typeof tree === "boolean") return out.join("");
  if (Array.isArray(tree)) {
    for (const item of tree) textOf(item, out);
    return out.join("");
  }
  if (typeof tree !== "object") return out.push(String(tree)), out.join("");
  for (const child of tree.children === undefined ? [] : tree.children) textOf(child, out);
  return out.join("");
}

/** 在渲染树里找第一个满足条件的元素。 */
function findElement(tree, predicate) {
  if (tree === null || tree === undefined) return null;
  if (Array.isArray(tree)) {
    for (const item of tree) {
      const hit = findElement(item, predicate);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (typeof tree !== "object") return null;
  if (predicate(tree)) return tree;
  return findElement(tree.children, predicate);
}


test("偏好写入路径对单个对象展开也安全（__merge 两参回归）", () => {
  const { exports } = loadBundle(CLIENT);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");

  face.store.rememberSelection({ provider: "deepseek-account", model: "deepseek-flash" });
  assert.equal(face.store.getPreferences().lastProviderId, "deepseek-account");
  assert.equal(face.store.getPreferences().lastModelByProvider["deepseek-account"], "deepseek-flash");

  face.store.rememberSelection({ provider: "vendor-b", model: "qwen3-max" });
  assert.deepEqual(
    JSON.parse(JSON.stringify(face.store.getPreferences().lastModelByProvider)),
    { "deepseek-account": "deepseek-flash", "vendor-b": "qwen3-max" },
    "逐键合并而不是覆盖",
  );

  face.store.patch({ collapsedFamilies: { "vendor-b\u0000qwen": true } });
  face.store.patch({ collapsedFamilies: { "vendor-b\u0000gpt": true } });
  assert.deepEqual(
    JSON.parse(JSON.stringify(face.store.getPreferences().collapsedFamilies)),
    { "vendor-b\u0000qwen": true, "vendor-b\u0000gpt": true },
  );

});

test("内联 core 的对象展开路径在产物里照常工作（0.1.x __merge 回归）", () => {
  const { window } = loadBundle(PROBE);
  const core = window.__DSH_MODEL_NAVIGATOR_CORE__;
  assert.ok(core, "__core must be exposed on window for probe builds");

  // 这些路径内部会产出 `{ ...x }` 形式的单展开。
  assert.equal(core.patchPreferences(null, { enabled: false }).enabled, false);
  assert.equal(core.normalizePreferences(undefined).schemaVersion, 1);
  const draft = core.createDraft("s", null, 0);
  assert.ok(core.resolveDraft(draft, null, { connectionGeneration: 0 }));
});

/** 收集所有满足条件的元素（findElement 只返回第一个）。 */
function collectElements(tree, predicate, out = []) {
  if (tree === null || tree === undefined) return out;
  if (Array.isArray(tree)) {
    for (const item of tree) collectElements(item, predicate, out);
    return out;
  }
  if (typeof tree !== "object") return out;
  if (predicate(tree)) out.push(tree);
  collectElements(tree.children, predicate, out);
  return out;
}

test("设置行渲染出自带文案与控件，并可切换开关/分组/搜索", () => {
  const harness = makeHarness();
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);

  const settings = registrations[1];
  const face = settings.options.inject();
  assert.equal(settings.options.inject(), face, "设置 face 必须身份稳定");

  // fakeCtx 的 locale.bind 是恒等函数（t("x") === "x"），这里换成可读词条以断言「文案由插件自带」。
  const words = {
    title: "模型导航器",
    settingsHint: "三级模型选择器",
    settingsEnabled: "在输入框显示导航器",
    settingsGrouping: "模型排列",
    groupingOff: "宿主顺序",
    groupingChannel: "按家族分组",
    groupingFamily: "家族固定顺序",
    settingsShowSearch: "显示搜索框",
    settingsStorage: "偏好存储",
    storageLocal: "偏好：本机浏览器存储",
    storageMemory: "偏好：仅本次运行有效",
    settingsOn: "开",
    settingsOff: "关",
  };
  const t = (key) => (words[key] === undefined ? key : words[key]);

  const tree = render(settings.component({ ...face, t }));
  const names = classNames(tree);
  assert.ok(names.includes("dsmn-setting"), "设置行必须渲染自己的容器");
  assert.ok(textOf(tree).includes("模型导航器"), "标题由插件自带（不依赖设置面板投影 label）");
  assert.ok(textOf(tree).includes("按家族分组"), "分组选项必须可见");
  // 测试环境没有 localStorage → 内存层，必须如实显示而不是假装持久化
  assert.ok(textOf(tree).includes("偏好：仅本次运行有效"), "持久化层级必须可见");
  assert.equal(face.store.getTier(), "memory");

  // 开关：第一个 role=switch 控制 enabled
  const switches = collectElements(tree, (node) => node.props.role === "switch");
  assert.equal(switches.length, 2, "启用开关 + 搜索开关");
  assert.equal(switches[0].props["aria-checked"], "true", "默认启用");
  switches[0].props.onClick();
  assert.equal(face.store.getPreferences().enabled, false, "关闭后写入偏好");
  switches[1].props.onClick();
  assert.equal(face.store.getPreferences().showSearch, false);

  // 分组：三个按钮，点击写入 grouping
  const choices = collectElements(tree, (node) => node.props.className === "dsmn-choice");
  assert.equal(choices.length, 3);
  choices[2].props.onClick();
  assert.equal(face.store.getPreferences().grouping, "family-first");

  // 关闭 enabled 后，composer 触发器整段不渲染（不占位）
  const composer = registrations[0];
  const composerFace = composer.options.inject("session-1");
  const closed = render(composer.component({ ...composerFace, t: (key) => key }));
  assert.equal(closed, null, "enabled=false 时导航器完全不渲染");
});

/* ================================================================== *
 * 0.1.4：触发器以「宿主公布的当前选择」为准（用户截图：我们的药丸显示
 * Kimi-K3，旁边原生药丸显示 DeepSeek-V41-Flash），以及家族折叠的回归。
 * ================================================================== */

const TWO_PROVIDER_SNAPSHOT = () => ({
  current: { provider: "workbuddy", model: "hy4-preview" },
  routable: true,
  status: "ready",
  failures: [],
  groups: [
    {
      id: "workbuddy",
      name: "WorkBuddy",
      models: [
        { id: "hy4-preview", name: "Hy4 preview · x0.29 · 夜间免费" },
        { id: "glm-5.3", name: "GLM-5.3" },
        { id: "kimi-k3-1", name: "Kimi-K3.1" },
        { id: "minimax-m3", name: "MiniMax-M3" },
      ],
    },
    {
      id: "deepseek-account",
      name: "DeepSeek Account",
      models: [{ id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" }],
    },
  ],
});

test("0.1.4 回归：触发器显示宿主当前选择；不可寻址时显示自己的 ID 并标注", () => {
  const harness = makeHarness();
  const { exports, render, window } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");

  const snapshot = TWO_PROVIDER_SNAPSHOT();
  snapshot.current = { provider: "workbuddy", model: "ghost-model" };
  const directory = { subscribe: () => () => {}, getSnapshot: () => snapshot };
  const props = { ...face, directory, t: (key) => key, locked: false };

  const label = () => {
    const trigger = findElement(
      render(registrations[0].component(props)),
      (node) => node.props.className === "dsmn_triggerLabel",
    );
    assert.ok(trigger, "触发器标题必须渲染");
    return textOf(trigger);
  };

  // 宿主当前模型不在目录里：草稿解析会退到目录第一个模型（Hy4 preview），
  // 触发器不得跟着显示别人的名字。
  assert.equal(label(), "ghost-model");
  assert.ok(!label().includes("Hy4"), "绝不能显示回退选中的别的模型");

  // 打开面板：标注「当前模型不在本目录中」，目录里的行照常可选；菜单必须内联渲染
  // （测试环境没有 react-dom → CAN_PORTAL=false，走回退路径）。
  const closed = render(registrations[0].component(props));
  findElement(closed, (node) => node.props.className === "dsmn_trigger").props.onClick();
  const opened = render(registrations[0].component(props));
  assert.ok(
    findElement(opened, (node) => textOf(node) === "currentOutsideghost-model"),
    "面板必须标注当前模型不在本目录中",
  );
  assert.ok(
    findElement(opened, (node) => node.props["data-section"] === "provider" && node.props["data-provider-id"] === "workbuddy"),
    "目录里的供应商照常可选",
  );
  assert.ok(
    findElement(opened, (node) => String(node.props.className).includes("dsmn_menu")),
    "拿不到 react-dom 时必须退回内联渲染",
  );

  // 宿主当前模型在目录里：显示目录里的名字，且不再有额外标注
  snapshot.current = { provider: "deepseek-account", model: "deepseek-v4-pro" };
  assert.equal(label(), "DeepSeek-V4-Pro");
  const opened2 = render(registrations[0].component(props));
  assert.equal(
    findElement(opened2, (node) => String(node.props.className).includes("dsmn_status") && textOf(node).startsWith("currentOutside")),
    null,
    "可寻址时不得出现「不在目录中」的标注",
  );

  // 诊断字段：区分「我们显示错了」与「别的入口没刷新」
  const diag = window.__DSMN_DIAG__.selection;
  assert.ok(diag, "window.__DSMN_DIAG__.selection 必须留下现场");
  assert.equal(diag.current.model, "deepseek-v4-pro");
  assert.equal(diag.trigger.label, "DeepSeek-V4-Pro");
  assert.equal(diag.trigger.addressable, true);
  assert.equal(typeof diag.resolved.fromDraft, "boolean", "resolved 是否来自草稿必须是布尔现场");
});

test("0.1.5：家族默认折叠，只默认展开当前选择所在的那一族（显式状态优先）", () => {
  // TWO_PROVIDER_SNAPSHOT 的当前选择是 workbuddy/hy4-preview → 当前家族是 Hunyuan。
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()), t: (key) => key });
  let tree = f.openModels();

  const section = () => sectionOf(tree, "provider", "workbuddy");
  const headers = () => collectElements(section(), (node) => String(node.props.className).includes("dsmn_groupToggle"));
  const stateOf = (label) => {
    const hit = headers().find((node) => textOf(node).includes(label));
    return hit === undefined ? null : hit.props["aria-expanded"];
  };
  const modelsVisible = () => collectElements(section(), (node) => node.props["data-depth"] === "3").length;

  // 用户反馈：一点开就是全展开的，看着繁杂。现在默认只有「当前那一族」开着。
  assert.equal(stateOf("Hunyuan"), "true", "当前选择所在家族默认展开");
  for (const label of ["GLM", "Kimi", "MiniMax"]) {
    assert.equal(stateOf(label), "false", `默认折叠：${label}`);
  }
  assert.equal(modelsVisible(), 1, "默认只渲染已展开家族的模型行（当前家族 Hunyuan 只有 hy4-preview 一个）");

  // 显式折叠「当前家族」：用户说了算，默认展开必须让位
  headers().find((node) => textOf(node).includes("Hunyuan")).props.onClick();
  assert.equal(f.face.store.getPreferences().collapsedFamilies["workbuddy\u0000hunyuan"], true, "显式折叠写 true");
  tree = f.draw();
  assert.equal(stateOf("Hunyuan"), "false", "显式折叠后即便它是当前家族也收起");
  assert.equal(modelsVisible(), 0, "全部折叠时一行模型都不渲染");

  // 显式展开一个「非当前家族」
  headers().find((node) => textOf(node).includes("Kimi")).props.onClick();
  assert.equal(f.face.store.getPreferences().collapsedFamilies["workbuddy\u0000kimi"], false, "显式展开写 false");
  tree = f.draw();
  assert.equal(stateOf("Kimi"), "true", "显式展开后该家族打开");
  assert.equal(modelsVisible(), 1, "只多出 Kimi 家族的模型行");
  assert.ok(
    findElement(section(), (node) => node.props["data-depth"] === "3" && textOf(node).includes("Kimi-K3.1")),
    "展开的家族必须能看到模型行",
  );
});

test("0.1.4 回归：家族折叠写入偏好 collapsedFamilies，可折叠可再展开", () => {
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()), t: (key) => key });
  let tree = f.openModels();

  const headers = () => collectElements(tree, (node) => String(node.props.className).includes("dsmn_groupToggle"));
  const kimiHeader = () => headers().find((node) => textOf(node).includes("Kimi"));
  assert.ok(headers().length >= 2, "多家族时每个家族一个折叠头");
  assert.ok(kimiHeader(), "必须找到 Kimi 家族的折叠头");
  // Kimi 不是当前家族（当前是 Hunyuan）→ 默认折叠
  assert.equal(kimiHeader().props["aria-expanded"], "false", "默认折叠");
  assert.equal(findElement(tree, (node) => textOf(node).includes("Kimi-K3.1")), null, "默认折叠时该家族的模型行不可见");

  kimiHeader().props.onClick();
  // 注意：store 跑在 vm realm 里，跨 realm 的 deepStrictEqual 会因原型不同而失败，
  // 这里按 key/value 断言（与其它偏好断言一致）。
  const expanded = f.face.store.getPreferences().collapsedFamilies;
  assert.deepEqual(Object.keys(expanded), ["workbuddy\u0000kimi"], "只记下这一族的折叠状态");
  assert.equal(expanded["workbuddy\u0000kimi"], false, "显式展开写 false 进偏好（逐键合并）");
  tree = f.draw();
  assert.equal(kimiHeader().props["aria-expanded"], "true", "展开后 aria-expanded=true");
  assert.ok(findElement(tree, (node) => textOf(node).includes("Kimi-K3.1")), "展开后家族里的模型行必须可见");

  kimiHeader().props.onClick();
  assert.equal(f.face.store.getPreferences().collapsedFamilies["workbuddy\u0000kimi"], true, "再点一次必须写回显式折叠");
  tree = f.draw();
  assert.equal(kimiHeader().props["aria-expanded"], "false", "折叠后 aria-expanded=false");
  assert.equal(findElement(tree, (node) => textOf(node).includes("Kimi-K3.1")), null, "折叠后该家族的模型行必须隐藏");
});

test("0.1.4 回归：拿到 react-dom 时浮层必须 createPortal 挂到 document.body", () => {
  const harness = makeHarness();
  const portalTargets = [];
  // 真实页面里 document.body 一定存在；测试环境补上，让 CAN_PORTAL 成立。
  harness.document.body = { tagName: "BODY" };
  harness.ReactDOM = {
    createPortal(node, target) {
      portalTargets.push(target);
      // 返回一个可被迷你渲染器识别的「porta 标记节点」，children 必须是数组。
      return { type: "dsmn-portal-marker", props: { children: [node], "data-portal": "1" } };
    },
  };
  const { exports, render, window } = loadBundle(CLIENT, harness);
  const { ctx, registrations, inspectRegistrations } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");
  const snapshot = TWO_PROVIDER_SNAPSHOT();
  const directory = { subscribe: () => () => {}, getSnapshot: () => snapshot };
  const props = { ...face, directory, t: (key) => key, locked: false };

  const trigger = findElement(render(registrations[0].component(props)), (node) => node.props.className === "dsmn_trigger");
  assert.ok(trigger, "触发器必须渲染");
  trigger.props.onClick();
  const opened = render(registrations[0].component(props));

  assert.equal(portalTargets.length, 1, "打开面板必须走一次 createPortal");
  assert.equal(portalTargets[0], harness.document.body, "portal 目标必须是 document.body");
  const marker = findElement(opened, (node) => node.type === "dsmn-portal-marker");
  assert.ok(marker, "面板必须作为 portal 标记节点渲染，而不是内联在槽位里");
  assert.ok(
    findElement(marker, (node) => String(node.props.className).includes("dsmn_menu")),
    "portal 里仍要有真正的面板节点",
  );
  assert.equal(window.__DSMN_DIAG__.dom.portalAvailable, true, "现场诊断必须记下 portal 可用");
  assert.equal(window.__DSMN_DIAG__.dom.mode, "portal", "现场诊断必须记下实际走的渲染路径");
  // 现场诊断对象本身也必须经过只读 inspect provider 暴露出去：宿主侧只能看到 probe 的返回值。
  const provider = inspectRegistrations[0];
  assert.equal(provider.manifest.id, "ModelNavigatorDiag");
  const probed = provider.query("probe", null, {});
  assert.equal(probed.diag.dom.mode, "portal", "probe 的返回里必须带上浮层渲染路径");
  assert.equal(probed.diag.dom.portalAvailable, true, "probe 的返回里必须带上 portal 可用性");
  assert.equal("panelAncestorSlot" in probed.diag.dom, true, "probe 的返回里必须带上面板父亲节点现场");
});

test("0.1.4 回归：拿不到 react-dom 时现场诊断记下 inline 回退", () => {
  const harness = makeHarness();
  const { exports, render, window } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-1");
  const snapshot = TWO_PROVIDER_SNAPSHOT();
  const directory = { subscribe: () => () => {}, getSnapshot: () => snapshot };
  const props = { ...face, directory, t: (key) => key, locked: false };
  findElement(render(registrations[0].component(props)), (node) => node.props.className === "dsmn_trigger").props.onClick();
  render(registrations[0].component(props));
  assert.equal(window.__DSMN_DIAG__.dom.portalAvailable, false, "没有 react-dom 时必须记为不可用");
  assert.equal(window.__DSMN_DIAG__.dom.mode, "inline", "回退路径必须能在现场诊断里看出来");
  assert.equal("panelAncestorSlot" in window.__DSMN_DIAG__.dom, true, "面板父亲节点的现场字段必须存在");
});

test("0.1.4 回归：平台提供官方 atoms 时面板走 MenuSurface，而不是退回 div", () => {
  const harness = makeHarness();
  harness.Primitives = {
    MenuSurface(props) {
      return harness.React.createElement("div", { ...props, "data-atom": "MenuSurface" }, props.children);
    },
  };
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()), t: (key) => key }, harness);
  const opened = f.open();
  const atom = findElement(opened, (node) => node.props["data-atom"] === "MenuSurface");
  assert.ok(atom, "有官方 MenuSurface 时必须复用它（否则官方主题/无障碍行为会与原生面板不一致）");
  assert.equal(atom.props.role, "menu", "官方原子必须收到面板语义");
  assert.ok(findElement(atom, (node) => node.props["data-cell"] === "model"), "官方原子里仍要渲染出 root 的 cell");
});


function navigatorFixture(overrides = {}, harness = makeHarness(), ctxOptions = {}) {
  const bundle = loadBundle(CLIENT, harness);
  const context = fakeCtx(ctxOptions);
  bundle.exports.apply(context.ctx);
  const registration = context.registrations[0];
  const face = registration.options.inject("session-regression");
  const props = { ...face, t: T, locked: false, ...overrides };
  const draw = () => bundle.render(registration.component(props));
  const trigger = () => findElement(draw(), n => n.props.className === "dsmn_trigger");
  const open = () => { trigger().props.onClick(); return draw(); };
  /** 打开并进入模型页：当前选择可寻址时先到 root，再点「模型」cell 下钻（官方两级结构）。 */
  const openModels = () => {
    let tree = draw();
    if (paneOf(tree) === null) tree = open();
    if (paneOf(tree) === "root") findElement(tree, n => n.props["data-cell"] === "model").props.onClick();
    return draw();
  };
  const chooseChat = () => findElement(openModels(), n => n.props["data-depth"] === "3" && textOf(n).includes("DeepSeek Chat"));
  /** 供应商默认只展开当前选择所在的那一个；需要别的供应商的行时显式展开（与用户点标题一致，写进偏好）。 */
  const expandProviders = (...ids) => face.store.patch({ collapsedProviders: Object.fromEntries(ids.map(id => [id, false])) });
  /** 「不可用」分组默认折叠；展开（写进偏好，与点标题一致）后返回该分组。 */
  const openUnavailable = () => { face.store.patch({ showUnavailable: true }); return sectionOf(openModels(), "unavailable"); };
  return { ...bundle, ...context, harness, moduleRegistration: bundle.registration, registration, face, props, draw, trigger, open, openModels, chooseChat, expandProviders, openUnavailable };
}

/** 等几轮微任务（select 的 Promise 结算 + focusLater）。 */
async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

/** 当前打开的是哪一页（root / model / effort）；菜单关闭时为 null。 */
function paneOf(tree) {
  const menu = findElement(tree, n => n.props.className === "dsmn_menu");
  return menu === null ? null : menu.props["data-pane"];
}

/** 模型页里的分组：favorites / recent / provider（可按 providerId 限定）/ search。 */
function sectionOf(tree, kind, providerId) {
  return findElement(tree, n => n.props["data-section"] === kind && (providerId === undefined || n.props["data-provider-id"] === providerId));
}

/** 带 preventDefault/stopPropagation 的键盘事件替身。 */
function keyEvent(key, target = null, extra = {}) {
  return { key, target, preventDefault() {}, stopPropagation() {}, ...extra };
}

/** 固定快照的目录替身。 */
function staticDirectory(snapshot) {
  return { subscribe: () => () => {}, getSnapshot: () => snapshot };
}

/** 在快照上再加一个供应商，让模型总数超过搜索框门槛（官方：> 4 个才显示搜索）。不改动原快照。 */
function searchable(snapshot = SNAPSHOT) {
  return {
  ...snapshot,
  groups: [
    ...snapshot.groups,
    { id: "vendor-c", label: "Vendor C", models: [{ id: "glm-5", name: "GLM 5" }, { id: "kimi-k3", name: "Kimi K3" }, { id: "minimax-m3", name: "MiniMax M3" }] },
  ],
  };
}

/** 按顺序记录被 focus 的假节点（标签可能重名，断言时比对象身份）。 */
const focused = [];

/** 模拟真实 React 在提交阶段回填 ref：callback ref 收到一个可聚焦的假节点。 */
function attachFocusRefs(tree, log) {
  const nodes = [];
  collectElements(tree, (n) => typeof n.props.ref === "function").forEach((element, index) => {
    const node = { label: "item-" + index, focus() { log.push(node.label); focused.push(node); } };
    element.props.ref(node);
    nodes.push({ element, node });
  });
  return nodes;
}

/** 模拟 React 提交阶段回填 trigger / menu / search / 行按钮的 ref，并在节点卸载时清理旧引用。 */
function placeMenu(f, log, options = {}) {
  let latestItems = [];
  let triggerRefObj = null;
  let menuRefObj = null;
  let searchRefObj = null;
  f.harness.onCommit = (tree) => {
    const trig = findElement(tree, (n) => n.props.className === "dsmn_trigger");
    if (trig !== null && trig.props.ref) {
      triggerRefObj = trig.props.ref;
      if (triggerRefObj.current === null) {
        triggerRefObj.current = { focus() { log.push("trigger"); } };
      }
    } else if (triggerRefObj !== null) {
      triggerRefObj.current = null;
    }

    const menu = findElement(tree, (n) => n.props.className === "dsmn_menu");
    if (menu !== null && menu.props.ref) {
      menuRefObj = menu.props.ref;
      if (menuRefObj.current === null) {
        menuRefObj.current = { parentNode: "menuParent" in options ? options.menuParent : (f.document.body || null) };
      }
    } else if (menuRefObj !== null) {
      menuRefObj.current = null;
    }

    const input = findElement(tree, (n) => n.props.role === "searchbox");
    if (input !== null && input.props.ref) {
      searchRefObj = input.props.ref;
      if (searchRefObj.current === null) {
        searchRefObj.current = { label: "search", value: "", focus() { log.push("search"); } };
      }
    } else if (searchRefObj !== null) {
      searchRefObj.current = null;
    }

    latestItems = attachFocusRefs(tree, log);
  };
  return () => latestItems;
}

test("owner locked state reaches the trigger and prevents submission", () => {
  let calls = 0;
  const f = navigatorFixture({ locked: true, select: () => { calls++; } });
  assert.equal(f.trigger().props.disabled, true);
  const chat = f.chooseChat();
  chat.props.onClick();
  assert.equal(calls, 0);
});

test("pending selection is submitted once even for two immediate clicks", async () => {
  let finish;
  let calls = 0;
  const f = navigatorFixture({ select: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  const chat = f.chooseChat();
  chat.props.onClick();
  chat.props.onClick();
  assert.equal(calls, 1, "rapid clicks must not issue two RPCs");
  finish({ ok: true });
  await Promise.resolve();
  assert.equal(findElement(f.draw(), n => String(n.props.className).includes("dsmn_menu")), null);
});

test("a synchronous negative outcome keeps the menu open and does not remember success", () => {
  const f = navigatorFixture({ select: () => ({ ok: false, error: { code: "blocked", message: "Busy" } }) });
  f.chooseChat().props.onClick();
  const tree = f.draw();
  assert.ok(findElement(tree, n => String(n.props.className).includes("dsmn_menu")));
  assert.ok(findElement(tree, n => n.props.className === "dsmn_error" && textOf(n).includes("Busy")));
  assert.equal(f.face.store.getPreferences().lastProviderId, undefined);
});

test("successful recovery stops automatic retries with retained stale props", () => {
  const harness = makeHarness();
  const timers = [];
  harness.setTimeout = fn => { timers.push(fn); return timers.length; };
  harness.clearTimeout = () => {};
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  const real = ctx.modelDirectories.directoryFor;
  ctx.modelDirectories.directoryFor = () => { throw Error("pending"); };
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-recovery");
  const stale = { ...face, t: T };
  const draw = () => render(registrations[0].component(stale));
  draw();
  ctx.modelDirectories.directoryFor = real;
  timers.shift()();
  draw();
  assert.equal(timers.length, 0, "resolved live state must stop scheduling retries");
  draw();
  assert.equal(timers.length, 0);
});

test("catalog failure waits for an explicit retry rather than retrying on every render", () => {
  let loads = 0;
  const f = navigatorFixture({
    directory: staticDirectory({ ...SNAPSHOT, status: "error", error: "offline" }),
    load: () => { loads++; }
  });
  f.draw();
  assert.equal(loads, 0);
  const tree = f.open();
  assert.equal(loads, 1, "opening explicitly retries once");
  assert.ok(findElement(tree, n => n.props["data-action"] === "retry-catalog"));
});

test("model-page search finds models across providers and opens the hit", () => {
  const f = navigatorFixture({ directory: staticDirectory(searchable()) });
  assert.equal(findElement(f.open(), n => n.props.role === "searchbox"), null, "root 只有两个 cell，与官方一致不放搜索框");
  const input = findElement(f.openModels(), n => n.props.role === "searchbox");
  assert.ok(input, "模型页顶部是全局搜索框");
  input.props.onChange({ target: { value: "qwen" } });
  const tree = f.draw();
  const hits = sectionOf(tree, "search", "vendor-b");
  assert.ok(hits, "命中按供应商分组");
  assert.equal(sectionOf(tree, "provider"), null, "搜索时不再渲染常规分组");
  const hit = findElement(hits, n => n.props["data-depth"] === "3" && textOf(n).includes("Qwen"));
  assert.ok(hit);
  assert.equal(hit.props["data-highlighted"], "", "第一条命中自动高亮（Enter 即选）");
  hit.props.onClick();
  assert.equal(paneOf(f.draw()), "effort", "命中的模型有多档可选：先选思维强度");
  assert.equal(f.selectCalls.length, 0);
});

test("loading with no host current does not present the first catalog model as active", () => {
  const snapshot = { ...SNAPSHOT, current: null, status: "loading" };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  const label = findElement(f.draw(), n => n.props.className === "dsmn_triggerLabel");
  assert.equal(textOf(label), "loading");
});

test("disabling unregisters the model seat; reenabling registers it exactly once", () => {
  const { exports } = loadBundle(CLIENT);
  const context = fakeCtx();
  const active = new Set();
  const original = context.ctx.slots.register;
  context.ctx.slots.register = (options, component) => {
    const token = { options };
    active.add(token);
    original(options, component);
    return () => active.delete(token);
  };
  exports.apply(context.ctx);
  const store = context.registrations[0].options.inject("s").store;
  const modelSeats = () => Array.from(active).filter(e => e.options.name === "conversation.input.model").length;
  assert.equal(modelSeats(), 1);
  store.patch({ enabled: false });
  assert.equal(modelSeats(), 0, "native entry must become the winner immediately");
  store.patch({ enabled: true });
  store.patch({ showSearch: false });
  assert.equal(modelSeats(), 1, "unrelated preferences must not duplicate registrations");
});

test("recreated session binding resolves a fresh directory for the same session ID", () => {
  const { exports } = loadBundle(CLIENT);
  const { ctx, registrations } = fakeCtx();
  let resident = { id: "first" };
  const snapshots = new Map();
  snapshots.set(resident, { ...SNAPSHOT, current: { provider: "vendor-b", model: "qwen3-max" } });
  ctx.sessions.binding = () => resident;
  ctx.modelDirectories.directoryFor = () => ({
    store: { subscribe: () => () => {}, getSnapshot: () => snapshots.get(resident) },
    load: () => Promise.resolve(), select: () => Promise.resolve({ ok: true })
  });
  exports.apply(ctx);
  const inject = registrations[0].options.inject;
  const first = inject("same-id");
  resident = { id: "replacement" };
  snapshots.set(resident, SNAPSHOT);
  const second = inject("same-id");
  assert.notEqual(first, second, "a cached disposed directory must not survive a new binding");
  assert.equal(second.directory.getSnapshot().current.model, "deepseek-flash");
});

test("connection generation change releases pending selection and ignores the old response", async () => {
  const operations = [];
  const f = navigatorFixture({ select: () => new Promise(resolve => operations.push(resolve)) });
  const chat = f.chooseChat();
  chat.props.onClick();
  f.face.draftStore.resetGeneration();
  f.draw();
  chat.props.onClick();
  assert.equal(operations.length, 2, "a replacement connection must accept a new selection");
  operations[0]({ ok: true });
  await Promise.resolve();
  assert.equal(f.face.store.getPreferences().lastProviderId, undefined);
  operations[1]({ ok: true });
  await Promise.resolve();
  assert.equal(f.face.store.getPreferences().lastModelByProvider["deepseek-account"], "deepseek-chat");
});

test("host-order mode renders every model without hiding interleaved families", () => {
  const snapshot = {
    ...SNAPSHOT,
    groups: [{ id: "mixed", name: "Mixed", models: [
      { id: "gpt-5", name: "GPT 5" },
      { id: "claude-sonnet", name: "Claude Sonnet" },
      { id: "gpt-4o", name: "GPT 4o" }
    ] }],
    current: { provider: "mixed", model: "gpt-5" }
  };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  f.face.store.patch({ grouping: "off" });
  f.openModels();
  const models = [];
  const collect = node => {
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (!node || typeof node !== "object") return;
    if (node.props["data-depth"] === "3") models.push(textOf(findElement(node, child => child.props.className === "dsmn_modelName")));
    collect(node.children);
  };
  collect(f.draw());
  assert.deepEqual(models, ["GPT 5", "Claude Sonnet", "GPT 4o"]);
});

test("favorite action does not switch a model and pins it to a favorites group at the top", () => {
  const f = navigatorFixture();
  let tree = f.openModels();
  assert.equal(sectionOf(tree, "favorites"), null, "没有收藏时不显示空分组");
  const star = findElement(sectionOf(tree, "provider", "deepseek-account"), n => n.props["data-action"] === "favorite-model" && n.props["data-model-id"] === "deepseek-chat");
  assert.ok(star, "each model needs a favorite action");
  assert.equal(star.props["aria-pressed"], "false");
  assert.equal(star.props.tabIndex, -1, "星标不进 Tab 序列");
  star.props.onClick();
  assert.equal(f.selectCalls.length, 0);
  assert.deepEqual(plain(f.face.store.getPreferences().favorites), ['["deepseek-account","deepseek-chat"]']);

  tree = f.draw();
  assert.equal(collectElements(tree, n => typeof n.props["data-section"] === "string")[0].props["data-section"], "favorites", "收藏分组在最上面");
  const favorites = sectionOf(tree, "favorites");
  const row = findElement(favorites, n => n.props["data-depth"] === "3");
  assert.match(textOf(row), /DeepSeek Chat/);
  assert.match(textOf(row), /DeepSeek 账户 · deepseek-chat/, "收藏里的行带供应商与模型 ID，便于区分重名");
  const pin = findElement(favorites, n => n.props["data-action"] === "favorite-model");
  assert.equal(pin.props["aria-pressed"], "true");
  pin.props.onClick();
  assert.deepEqual(plain(f.face.store.getPreferences().favorites), []);
  assert.equal(sectionOf(f.draw(), "favorites"), null);
});

test("global results disambiguate identical model names with their providers and IDs", () => {
  const snapshot = {
    ...SNAPSHOT,
    groups: [
      { id: "p-a", name: "Provider A", models: [{ id: "model-a", name: "Same Model" }] },
      { id: "p-b", name: "Provider B", models: [{ id: "model-b", name: "Same Model" }] }
    ]
  };
  const f = navigatorFixture({ directory: staticDirectory(searchable(snapshot)) });
  const input = findElement(f.open(), n => n.props.role === "searchbox");
  input.props.onChange({ target: { value: "same" } });
  const tree = f.draw();
  const groupOf = (id) => findElement(tree, n => n.props["data-section"] === "search" && n.props["data-provider-id"] === id);
  assert.match(textOf(findElement(groupOf("p-a"), n => n.props.className === "dsmn_menuGroupLabel")), /Provider A/);
  assert.match(textOf(findElement(groupOf("p-b"), n => n.props.className === "dsmn_menuGroupLabel")), /Provider B/);
  assert.match(textOf(findElement(groupOf("p-a"), n => n.props["data-depth"] === "3")), /model-a/);
  assert.match(textOf(findElement(groupOf("p-b"), n => n.props["data-depth"] === "3")), /model-b/);
});


test("model seat diagnostics distinguish registration from rendering", () => {
  const { exports, window } = loadBundle(CLIENT);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const seat = window.__DSMN_DIAG__.seat;
  assert.ok(seat);
  assert.equal(seat.priority, -20);
  assert.equal(seat.registered, true);
  assert.equal(seat.enabled, true);
  const store = registrations[0].options.inject("s").store;
  store.patch({ enabled: false });
  assert.equal(seat.registered, false);
  assert.equal(seat.enabled, false);
  store.patch({ enabled: true });
  assert.equal(seat.registered, true);
  assert.equal(seat.error, null);
});


test("a favorited current model stays checked in favorites and can be removed there", () => {
  const f = navigatorFixture();
  const key = JSON.stringify([SNAPSHOT.current.provider, SNAPSHOT.current.model]);
  f.face.store.patch({ favorites: [key] });
  const favorites = sectionOf(f.openModels(), "favorites");
  assert.ok(favorites);
  assert.ok(findElement(favorites, n => n.props.role === "menuitemradio" && n.props["aria-checked"] === "true"), "current must not be deduplicated out of favorites");
  findElement(favorites, n => n.props["data-action"] === "favorite-model").props.onClick();
  assert.equal(f.selectCalls.length, 0);
  assert.deepEqual(plain(f.face.store.getPreferences().favorites), []);
  assert.equal(sectionOf(f.draw(), "favorites"), null);
});

test("recent group skips favorites, shows at most five models, in MRU order", () => {
  const models = Array.from({ length: 8 }, (_, i) => ({ id: "m" + i, name: "Model " + i }));
  const snapshot = { ...SNAPSHOT, groups: [{ id: "p", name: "Provider", models }], current: { provider: "p", model: "m0" } };
  const f = navigatorFixture({ directory: staticDirectory(snapshot) });
  const key = (id) => JSON.stringify(["p", id]);
  f.face.store.patch({ favorites: [key("m1")], recentModels: ["m1", "m2", "m3", "m4", "m5", "m6", "m7"].map(key) });
  const recent = sectionOf(f.openModels(), "recent");
  assert.ok(recent);
  assert.deepEqual(
    collectElements(recent, n => n.props.className === "dsmn_modelName").map(n => textOf(n)),
    ["Model 2", "Model 3", "Model 4", "Model 5", "Model 6"],
  );
  assert.equal(f.selectCalls.length, 0, "rendering recents must never select a model");
});

test("favorites group includes more than eight models", () => {
  const models = Array.from({ length: 12 }, (_, i) => ({ id: "m" + i, name: "Model " + i }));
  const snapshot = { ...SNAPSHOT, groups: [{ id: "p", name: "Provider", models }], current: { provider: "p", model: "m0" } };
  const f = navigatorFixture({ directory: staticDirectory(snapshot) });
  f.face.store.patch({ favorites: models.map(m => JSON.stringify(["p", m.id])) });
  assert.equal(collectElements(sectionOf(f.openModels(), "favorites"), n => n.props.role === "menuitemradio").length, 12);
});

test("a pointerdown inside the portaled menu is not treated as an outside click", () => {
  const f = navigatorFixture();
  const tree = f.open();
  const inside = {};
  findElement(tree, n => n.props.className === "dsmn_menu").props.ref.current = { contains: target => target === inside };
  f.document.dispatch("pointerdown", { target: inside });
  assert.equal(paneOf(f.draw()), "root");
  f.document.dispatch("pointerdown", { target: {} });
  assert.equal(paneOf(f.draw()), null);
});

test("picker omits preference storage details while settings retain them", () => {
  const f = navigatorFixture();
  assert.equal(findElement(f.openModels(), n => String(n.props.className).includes("dsmn-footer")), null);
  const settings = f.registrations.find(r => r.options.name === "settings.general.item");
  assert.ok(textOf(f.render(settings.component(settings.options.inject()))).includes("storageMemory"));
});

test("0.4.0：模型行的 › 打开该模型的思维强度页，选档位后提交完整选择", async () => {
  const f = navigatorFixture();
  f.expandProviders("vendor-b");
  const tree = f.openModels();
  assert.equal(findElement(tree, n => n.props["data-action"] === "open-effort" && n.props["data-model-id"] === "deepseek-chat"), null, "没有档位的模型不显示 ›");
  findElement(tree, n => n.props["data-action"] === "open-effort" && n.props["data-model-id"] === "qwen3-max").props.onClick();
  const effort = f.draw();
  assert.equal(paneOf(effort), "effort");
  assert.match(textOf(findElement(effort, n => n.props.className === "dsmn_cell dsmn_cellBack")), /Qwen3 Max/, "返回行标出目标模型");
  const levels = collectElements(effort, n => n.props["data-depth"] === "4");
  assert.deepEqual(levels.map(n => textOf(findElement(n, c => c.props.className === "dsmn_modelName"))), ["providerDefault", "Low"]);
  assert.equal(levels[0].props["aria-checked"], "true", "没有默认档时勾「供应商默认」");
  assert.equal(f.selectCalls.length, 0, "打开思维强度页不提交");
  levels[1].props.onClick();
  await flush();
  assert.deepEqual(plain(f.selectCalls), [{ provider: "vendor-b", model: "qwen3-max", reasoningEffort: "low" }]);
  assert.equal(paneOf(f.draw()), null, "successful selection closes the picker");
});

test("0.4.0：点当前模型 / 当前档位不发起选择", () => {
  const f = navigatorFixture();
  const flash = findElement(f.openModels(), n => n.props["data-depth"] === "3" && textOf(n).includes("DeepSeek Flash"));
  assert.equal(flash.props["aria-checked"], "true");
  flash.props.onClick();
  let tree = f.draw();
  assert.equal(paneOf(tree), "effort", "当前模型有多档可选时同样进思维强度页");
  findElement(tree, n => n.props["data-depth"] === "4" && n.props["aria-checked"] === "true").props.onClick();
  tree = f.draw();
  assert.equal(paneOf(tree), null, "点当前档位只关闭菜单");
  assert.equal(findElement(tree, n => n.props.className === "dsmn_trigger").props["data-selection-focus"], "");

  findElement(f.open(), n => n.props["data-cell"] === "effort").props.onClick();
  findElement(f.draw(), n => n.props["data-depth"] === "4" && n.props["aria-checked"] === "true").props.onClick();
  assert.equal(paneOf(f.draw()), null);
  assert.equal(f.selectCalls.length, 0);

  const chat = navigatorFixture({ directory: staticDirectory({ ...SNAPSHOT, current: { provider: "deepseek-account", model: "deepseek-chat" } }) });
  chat.chooseChat().props.onClick();
  assert.equal(paneOf(chat.draw()), null, "当前模型没有档位：只关闭菜单");
  assert.equal(chat.selectCalls.length, 0);
});

test("0.4.0：点有多档可选的模型先进思维强度页，确认才提交，返回不切换", async () => {
  const f = navigatorFixture();
  f.expandProviders("vendor-b");
  const qwen = () => findElement(f.openModels(), n => n.props["data-depth"] === "3" && textOf(n).includes("Qwen3 Max"));
  qwen().props.onClick();
  let tree = f.draw();
  assert.equal(paneOf(tree), "effort");
  assert.match(textOf(findElement(tree, n => n.props.className === "dsmn_cell dsmn_cellBack")), /Qwen3 Max/);
  assert.equal(f.selectCalls.length, 0, "只进入页面，不替用户决定档位");

  findElement(tree, n => n.props.className === "dsmn_cell dsmn_cellBack").props.onClick();
  assert.equal(paneOf(f.draw()), "model", "返回模型页");
  assert.equal(f.selectCalls.length, 0, "返回不切换模型");

  qwen().props.onClick();
  findElement(f.draw(), n => n.props["data-depth"] === "4" && textOf(n).includes("Low")).props.onClick();
  await flush();
  assert.deepEqual(plain(f.selectCalls), [{ provider: "vendor-b", model: "qwen3-max", reasoningEffort: "low" }]);
  assert.equal(paneOf(f.draw()), null);
});

test("0.4.0：只有一种档位的模型不必确认，点击即切换", async () => {
  const single = { id: "deepseek-one", name: "DeepSeek One", reasoning: { efforts: [{ id: "only", name: "Only" }], defaultEffort: "only" } };
  const [first, second] = SNAPSHOT.groups;
  const f = navigatorFixture({ directory: staticDirectory({ ...SNAPSHOT, groups: [{ ...first, models: [...first.models, single] }, second] }) });
  findElement(f.openModels(), n => n.props["data-depth"] === "3" && textOf(n).includes("DeepSeek One")).props.onClick();
  await flush();
  assert.deepEqual(plain(f.selectCalls), [{ provider: "deepseek-account", model: "deepseek-one" }]);
});

test("0.4.0：会话锁定时点模型不进思维强度页", () => {
  const f = navigatorFixture();
  f.expandProviders("vendor-b");
  f.openModels();
  f.props.locked = true;
  findElement(f.draw(), n => n.props["data-depth"] === "3" && textOf(n).includes("Qwen3 Max")).props.onClick();
  assert.equal(paneOf(f.draw()), "model");
  assert.equal(f.selectCalls.length, 0);
});

test("0.4.0：思维强度按模型记住，切到别的模型后再回来预选上次的档位", async () => {
  const f = navigatorFixture();
  f.expandProviders("vendor-b");
  const key = JSON.stringify(["vendor-b", "qwen3-max"]);
  const memory = () => f.face.store.getPreferences().effortByModel;
  const openQwen = () => { findElement(f.openModels(), n => n.props["data-depth"] === "3" && textOf(n).includes("Qwen3 Max")).props.onClick(); return f.draw(); };
  const checked = (tree) => textOf(findElement(tree, n => n.props["data-depth"] === "4" && n.props["aria-checked"] === "true"));
  const level = (tree, label) => findElement(tree, n => n.props["data-depth"] === "4" && textOf(n).includes(label));

  let tree = openQwen();
  assert.match(checked(tree), /providerDefault/, "没记过：模型默认");
  level(tree, "Low").props.onClick();
  await flush();
  assert.equal(memory()[key], "low");

  f.chooseChat().props.onClick();
  await flush();
  assert.equal(memory()[key], "low", "切到别的模型不影响这条记录");

  tree = openQwen();
  assert.match(checked(tree), /Low/, "切回来预选上次的档位");
  level(tree, "providerDefault").props.onClick();
  await flush();
  assert.deepEqual(plain(f.selectCalls).at(-1), { provider: "vendor-b", model: "qwen3-max" });
  assert.equal(key in memory(), false, "选回默认档后删除记录");
});

test("0.4.0：宿主报告的当前档位也会记下，切走再切回不丢（从 DeepSeek 切回 GPT 的场景）", async () => {
  const snapshot = { ...SNAPSHOT, current: { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "high" } };
  const f = navigatorFixture({ directory: staticDirectory(snapshot) });
  f.chooseChat().props.onClick();
  await flush();
  snapshot.current = { provider: "deepseek-account", model: "deepseek-chat" };

  findElement(f.openModels(), n => n.props["data-depth"] === "3" && textOf(n).includes("DeepSeek Flash")).props.onClick();
  const high = findElement(f.draw(), n => n.props["data-depth"] === "4" && n.props["aria-checked"] === "true");
  assert.match(textOf(high), /高/, "预选切走前的档位，而不是模型默认的「低」");
  high.props.onClick();
  await flush();
  assert.deepEqual(plain(f.selectCalls)[1], { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "high" });
});

test("0.4.0：记住的档位已被撤掉时退回模型默认档，不提示档位不可用", async () => {
  const f = navigatorFixture();
  f.expandProviders("vendor-b");
  f.face.store.patch({ effortByModel: { [JSON.stringify(["vendor-b", "qwen3-max"])]: "retired" } });
  findElement(f.openModels(), n => n.props["data-depth"] === "3" && textOf(n).includes("Qwen3 Max")).props.onClick();
  const tree = f.draw();
  assert.equal(findElement(tree, n => n.props.className === "dsmn_status" && textOf(n).includes("effortUnavailable")), null);
  const checked = findElement(tree, n => n.props["data-depth"] === "4" && n.props["aria-checked"] === "true");
  assert.match(textOf(checked), /providerDefault/);
  checked.props.onClick();
  await flush();
  assert.deepEqual(plain(f.selectCalls), [{ provider: "vendor-b", model: "qwen3-max" }], "过期记录不会被提交");
});

test("0.4.0：提交中触发器 aria-busy 并以 StateDot 代替箭头，正在提交的行显示进度点", async () => {
  let finish;
  const f = navigatorFixture({ select: () => new Promise(resolve => { finish = resolve; }) });
  f.chooseChat().props.onClick();
  const tree = f.draw();
  const trigger = findElement(tree, n => n.props.className === "dsmn_trigger");
  assert.equal(trigger.props["aria-busy"], "true");
  assert.notEqual(trigger.props.disabled, true, "与官方一致：提交中触发器仍可点，只有锁定/不可用才禁用");
  assert.ok(findElement(trigger, n => n.props.className === "dsmn_stateDot"));
  assert.equal(findElement(trigger, n => String(n.props.className).startsWith("dsmn_chevron")), null);
  const chat = findElement(tree, n => n.props["data-depth"] === "3" && textOf(n).includes("DeepSeek Chat"));
  assert.ok(findElement(chat, n => n.props.className === "dsmn_stateDot"), "正在提交的行显示进度点");
  assert.equal(chat.props.disabled, true, "提交中整片行置灰（官方 busy）");
  assert.ok(findElement(tree, n => n.props.className === "dsmn_status" && textOf(n) === "selecting"));
  finish({ ok: true });
  await flush();
  assert.equal(paneOf(f.draw()), null);
});

test("0.4.0：键盘 → 打开思维强度、← 返回，Esc 逐层退出（清空搜索 → 返回 → 关闭并还焦点）", async () => {
  const f = navigatorFixture({ directory: staticDirectory(searchable()) });
  const log = [];
  let tree = f.open();
  findElement(tree, n => n.props.className === "dsmn_trigger").props.ref.current = { focus() { log.push("trigger"); } };
  const press = (key, target) => findElement(tree, n => n.props.className === "dsmn_root").props.onKeyDown(keyEvent(key, target));

  findElement(tree, n => n.props["data-cell"] === "model").props.onClick();
  tree = f.draw();
  const search = { value: "", focus() { log.push("search"); } };
  findElement(tree, n => n.props.role === "searchbox").props.ref.current = search;
  findElement(tree, n => n.props.role === "searchbox").props.onChange({ target: { value: "deepseek" } });
  tree = f.draw();

  press("Escape", search);
  tree = f.draw();
  assert.equal(paneOf(tree), "model", "第一下 Esc 只清空搜索");
  assert.equal(findElement(tree, n => n.props.role === "searchbox").props.value, "");
  assert.equal(findElement(tree, n => n.props["data-depth"] === "3" && n.props["data-highlighted"] === "").props["aria-checked"], "true", "清空搜索后高亮回到当前模型");

  press("ArrowRight", search);
  tree = f.draw();
  assert.equal(paneOf(tree), "effort", "搜索框光标在末尾时 → 打开高亮模型的思维强度");
  assert.match(textOf(findElement(tree, n => n.props.className === "dsmn_cell dsmn_cellBack")), /DeepSeek Flash/);

  press("ArrowLeft", null);
  tree = f.draw();
  assert.equal(paneOf(tree), "model", "← 回到来时的模型页");

  press("Escape", null);
  tree = f.draw();
  assert.equal(paneOf(tree), "root", "没有查询时 Esc 返回 root");

  press("Escape", null);
  tree = f.draw();
  assert.equal(paneOf(tree), null, "root 层 Esc 关闭");
  await flush();
  assert.equal(log[log.length - 1], "trigger", "关闭后焦点回到触发器");
  assert.equal(f.selectCalls.length, 0);
});

test("unavailable favorites remain visible and individually removable", () => {
  const f = navigatorFixture();
  const missing = JSON.stringify(["removed-provider", "step-5-preview"]);
  const present = JSON.stringify([SNAPSHOT.current.provider, SNAPSHOT.current.model]);
  f.face.store.patch({ favorites: [missing, present] });
  const favorites = sectionOf(f.openModels(), "favorites");
  assert.equal(findElement(favorites, n => n.props["data-unavailable-model"] !== undefined), null, "失效收藏移出收藏分组");
  const row = findElement(f.openUnavailable(), n => n.props["data-unavailable-model"] === missing);
  assert.ok(row, "unavailable favorites stay reachable in the Unavailable section");
  assert.match(textOf(row), /step-5-preview/);
  assert.equal(findElement(row, n => n.props.role === "menuitemradio").props.disabled, true);
  findElement(row, n => n.props["data-action"] === "favorite-model").props.onClick();
  assert.deepEqual(plain(f.face.store.getPreferences().favorites), [present]);
  assert.equal(f.selectCalls.length, 0);
});

test("malformed saved favorites can be removed without breaking the menu", () => {
  const f = navigatorFixture();
  f.face.store.patch({ favorites: ["legacy-key", '{"bad":true}'] });
  let unavailable = f.openUnavailable();
  assert.equal(sectionOf(f.draw(), "favorites"), null, "只有失效收藏时不显示空的收藏分组");
  assert.equal(collectElements(unavailable, n => n.props["data-unavailable-model"] !== undefined).length, 2);
  findElement(unavailable, n => n.props["data-action"] === "favorite-model").props.onClick();
  unavailable = sectionOf(f.draw(), "unavailable");
  findElement(unavailable, n => n.props["data-action"] === "favorite-model").props.onClick();
  assert.deepEqual(plain(f.face.store.getPreferences().favorites), []);
  assert.equal(sectionOf(f.draw(), "favorites"), null);
  assert.equal(sectionOf(f.draw(), "unavailable"), null, "清空后不可用分组随之消失");
});

test("temporarily unavailable favorites return when their model reappears", () => {
  let snapshot = { ...SNAPSHOT, groups: [] };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  const key = JSON.stringify([SNAPSHOT.current.provider, SNAPSHOT.current.model]);
  f.face.store.patch({ favorites: [key] });
  assert.ok(findElement(f.openUnavailable(), n => n.props["data-unavailable-model"] === key));
  snapshot = SNAPSHOT;
  const favorites = sectionOf(f.draw(), "favorites");
  assert.equal(findElement(favorites, n => n.props["data-unavailable-model"] !== undefined), null);
  assert.equal(findElement(favorites, n => n.props.role === "menuitemradio").props.disabled, false);
  assert.equal(sectionOf(f.draw(), "unavailable"), null);
  assert.deepEqual(plain(f.face.store.getPreferences().favorites), [key]);
});

test("unavailable recent models can be removed without changing favorites", () => {
  const f = navigatorFixture();
  const key = JSON.stringify(["gone", "old-model"]);
  const favorite = JSON.stringify(["deepseek-account", "deepseek-chat"]);
  f.face.store.patch({ favorites: [favorite], recentModels: [key], lastProviderId: "gone", lastModelByProvider: { gone: "old-model" } });
  assert.equal(sectionOf(f.openModels(), "recent"), null, "失效最近使用不留在最近使用分组");
  const unavailable = f.openUnavailable();
  assert.match(textOf(unavailable), /old-model/);
  findElement(unavailable, n => n.props["data-action"] === "remove-recent").props.onClick();
  assert.deepEqual(plain(f.face.store.getPreferences().recentModels), []);
  assert.deepEqual(plain(f.face.store.getPreferences().lastModelByProvider), {});
  assert.equal(f.face.store.getPreferences().lastProviderId, undefined);
  assert.deepEqual(plain(f.face.store.getPreferences().favorites), [favorite]);
});

test("removing a provider while the model page is open keeps the remaining providers", () => {
  let snapshot = SNAPSHOT;
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  f.openModels();
  snapshot = { ...SNAPSHOT, groups: SNAPSHOT.groups.filter(g => g.id !== SNAPSHOT.current.provider) };
  const tree = f.draw();
  assert.equal(paneOf(tree), "model");
  assert.equal(sectionOf(tree, "provider", "deepseek-account"), null);
  assert.ok(sectionOf(tree, "provider", "vendor-b"));
  assert.ok(findElement(tree, n => n.props.className === "dsmn_status" && textOf(n).includes("currentOutside")), "当前模型随供应商消失，必须标注");
  assert.equal(f.selectCalls.length, 0);
});

test("removing the model during effort selection returns to available models", () => {
  let snapshot = SNAPSHOT;
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  findElement(f.open(), n => n.props["data-cell"] === "effort").props.onClick();
  assert.ok(findElement(f.draw(), n => n.props["data-depth"] === "4"));
  snapshot = { ...SNAPSHOT, groups: SNAPSHOT.groups.map(g => ({ ...g, models: g.models.filter(m => m.id !== SNAPSHOT.current.model) })) };
  f.draw();
  const tree = f.draw();
  assert.equal(findElement(tree, n => n.props["data-depth"] === "4"), null);
  assert.equal(paneOf(tree), "model");
  assert.ok(findElement(tree, n => n.props["data-depth"] === "3" && textOf(n).includes("DeepSeek Chat")));
  assert.ok(findElement(tree, n => n.props.className === "dsmn_error" && textOf(n) === "modelUnavailable"));
  assert.equal(f.selectCalls.length, 0);
});

test("old model buttons cannot submit a deleted model before a new render", () => {
  let snapshot = SNAPSHOT;
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  const stale = f.chooseChat();
  snapshot = { ...SNAPSHOT, groups: [] };
  stale.props.onClick();
  assert.equal(f.selectCalls.length, 0, "read the live directory at click time");
  assert.match(textOf(f.draw()), /modelUnavailable/);
});

test("old effort buttons cannot submit a removed reasoning level", () => {
  let snapshot = SNAPSHOT;
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  findElement(f.open(), n => n.props["data-cell"] === "effort").props.onClick();
  const high = findElement(f.draw(), n => n.props["data-depth"] === "4" && textOf(n).includes("高"));
  snapshot = { ...SNAPSHOT, groups: SNAPSHOT.groups.map(g => ({ ...g, models: g.models.map(m => m.reasoning ? { ...m, reasoning: { ...m.reasoning, efforts: [{ id: "low", name: "低" }] } } : m) })) };
  high.props.onClick();
  assert.equal(f.selectCalls.length, 0);
  assert.match(textOf(f.draw()), /effortUnavailable/);
});

test("loading an empty catalog does not announce that the current model disappeared", () => {
  const f = navigatorFixture({ directory: staticDirectory({ ...SNAPSHOT, status: "loading", groups: [] }) });
  const tree = f.open();
  assert.equal(findElement(tree, n => n.props.className === "dsmn_status" && textOf(n).includes("currentOutside")), null);
  assert.match(textOf(tree), /loading/);
});

test("a missing current model can refresh or switch without pretending to select a default", () => {
  let loads = 0;
  const snapshot = searchable({ ...SNAPSHOT, current: { provider: "gone", model: "step-5-preview", reasoningEffort: "high" } });
  const f = navigatorFixture({ directory: staticDirectory(snapshot), load: () => { loads++; } });
  const tree = f.open();
  assert.equal(f.trigger().props.title, "step-5-preview");
  const refresh = findElement(tree, n => n.props["data-action"] === "refresh-catalog");
  assert.ok(refresh);
  refresh.props.onClick();
  assert.equal(loads, 2);
  const search = findElement(f.draw(), n => n.props.role === "searchbox");
  search.props.onChange({ target: { value: "deepseek-chat" } });
  findElement(f.draw(), n => n.props["data-depth"] === "3" && textOf(n).includes("DeepSeek Chat")).props.onClick();
  assert.deepEqual(plain(f.selectCalls), [{ provider: "deepseek-account", model: "deepseek-chat" }]);
});

test("a model removed during submission is not remembered as an available recent choice", async () => {
  let snapshot = SNAPSHOT;
  let finish;
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot }, select: () => new Promise(resolve => { finish = resolve; }) });
  f.chooseChat().props.onClick();
  snapshot = { ...SNAPSHOT, groups: [] };
  finish({ ok: true });
  await flush();
  assert.equal(f.face.store.getPreferences().lastProviderId, undefined);
  const tree = f.draw();
  assert.equal(paneOf(tree), "model", "keep recovery navigation open");
  assert.ok(findElement(tree, n => n.props.className === "dsmn_error" && textOf(n) === "modelUnavailable"));
});

test("a missing current model retains the host reasoning effort in the trigger", () => {
  const snapshot = { ...SNAPSHOT, current: { provider: "gone", model: "removed", reasoningEffort: "high" } };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  assert.match(textOf(f.trigger()), /high/);
});

test("temporary loading preserves the effort page until the model returns", () => {
  let snapshot = SNAPSHOT;
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  findElement(f.open(), n => n.props["data-cell"] === "effort").props.onClick();
  f.draw();
  snapshot = { ...SNAPSHOT, status: "loading", groups: [] };
  f.draw();
  const loading = f.draw();
  assert.equal(paneOf(loading), "effort", "目录只是暂时在加载时不退出思维强度页");
  assert.equal(findElement(loading, n => n.props["data-depth"] === "4"), null);
  snapshot = SNAPSHOT;
  assert.ok(findElement(f.draw(), n => n.props["data-depth"] === "4"));
  assert.equal(f.selectCalls.length, 0);
});

test("an empty ready catalog without a current model still offers explicit refresh", () => {
  const snapshot = { ...SNAPSHOT, current: null, groups: [] };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  assert.ok(findElement(f.open(), n => n.props["data-action"] === "refresh-catalog"));
});

test("an open provider with no remaining models shows a useful empty state", () => {
  let snapshot = SNAPSHOT;
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  f.chooseChat();
  snapshot = { ...SNAPSHOT, groups: SNAPSHOT.groups.map(g => ({ ...g, models: [] })) };
  const tree = f.draw();
  assert.match(textOf(tree), /emptyCatalog/);
  assert.equal(f.selectCalls.length, 0);
});

test("removing an old recent entry does not erase a newer selection for the provider", () => {
  const f = navigatorFixture();
  f.face.store.patch({ recentModels: [JSON.stringify(["gone", "old-model"])], lastProviderId: "gone", lastModelByProvider: { gone: "old-model" } });
  const remove = findElement(f.openUnavailable(), n => n.props["data-action"] === "remove-recent");
  f.face.store.rememberSelection({ provider: "gone", model: "new-model" });
  remove.props.onClick();
  assert.equal(f.face.store.getPreferences().lastModelByProvider.gone, "new-model");
  assert.deepEqual(plain(f.face.store.getPreferences().recentModels), [JSON.stringify(["gone", "new-model"])]);
});

test("0.3.3 回归：最近使用按真实先后排序，同一供应商可留多条，且有上限", () => {
  const f = navigatorFixture();
  const key = (p, m) => JSON.stringify([p, m]);
  for (const [p, m] of [["a", "a1"], ["b", "b1"], ["c", "c1"], ["a", "a2"], ["b", "b1"]]) {
    f.face.store.rememberSelection({ provider: p, model: m });
  }
  // 0.3.2 每个供应商只记一条、顺序取对象键序，这里会得到 b1, a2, c1 且丢掉 a1
  assert.deepEqual(plain(f.face.store.getPreferences().recentModels),
    [key("b", "b1"), key("a", "a2"), key("c", "c1"), key("a", "a1")]);
  for (let i = 0; i < 12; i += 1) f.face.store.rememberSelection({ provider: "x", model: "m" + i });
  const recent = plain(f.face.store.getPreferences().recentModels);
  assert.equal(recent.length, 8);
  assert.equal(recent[0], key("x", "m11"));
});

test("0.3.3 回归：最近使用分组按 MRU 顺序渲染", () => {
  const f = navigatorFixture();
  f.face.store.rememberSelection({ provider: "deepseek-account", model: "deepseek-chat" });
  f.face.store.rememberSelection({ provider: "deepseek-account", model: "deepseek-flash" });
  const names = collectElements(sectionOf(f.openModels(), "recent"), n => n.props.className === "dsmn_modelName").map(n => textOf(n));
  assert.deepEqual(names, ["DeepSeek Flash", "DeepSeek Chat"]);
});

test("0.3.3 回归：搜索清除按钮有自己的无障碍名称，不再借用「返回」", () => {
  const f = navigatorFixture({ directory: staticDirectory(searchable()) });
  f.openModels();
  findElement(f.draw(), n => n.props.role === "searchbox").props.onChange({ target: { value: "chat" } });
  const clear = findElement(f.draw(), n => n.props.className === "dsmn_searchClear");
  assert.equal(clear.props["aria-label"], T("searchClear"));
  assert.notEqual(clear.props["aria-label"], T("back"));
  clear.props.onClick();
  assert.equal(findElement(f.draw(), n => n.props.className === "dsmn_searchClear"), null);
});

test("26.12.17：CSS Anchor Positioning 替代 JS 定位，材质隔离、窗口拖动排除与首帧可见", () => {
  const f = navigatorFixture();
  const tree = f.open();
  const trigger = findElement(tree, (n) => n.props.className === "dsmn_trigger");
  const menu = findElement(tree, (n) => n.props.className === "dsmn_menu");
  assert.ok(trigger.props.style && trigger.props.style["--dsh-model-anchor"], "触发器必须设置 CSS anchor 变量");
  assert.ok(!trigger.props.style["--dsh-model-anchor"].startsWith("--dsmn-dsmn-"), "anchor 名不得出现双重 --dsmn- 前缀");
  assert.equal(menu.props.style["--dsh-model-anchor"], trigger.props.style["--dsh-model-anchor"], "菜单与触发器必须共用同一锚点名");
  assert.equal(menu.props.style.visibility, undefined, "CSS Anchor 首帧可见，无需隐藏测量");
  assert.equal(menu.props["data-model-menu"], "");
  assert.equal(menu.props["data-window-drag-exclude"], "", "无 MenuSurface 回退 div 时必须显式排除 macOS 拖动区域");
  assert.equal((f.window.listeners.get("resize") || []).length, 0, "打开菜单不得注册 window resize 监听");
  assert.equal((f.window.listeners.get("scroll") || []).length, 0, "打开菜单不得注册 window scroll 监听");

  // 走官方 MenuSurface 时自带 data-menu-material 拖动排除，不得重复添加 data-window-drag-exclude
  const surfaceHarness = makeHarness();
  let surfaceProps = null;
  surfaceHarness.PrimitivesClient = {
    MenuSurface(p) {
      surfaceProps = p;
      return surfaceHarness.React.createElement("div", { ...p, "data-menu-material": "translucent" }, p.children);
    },
  };
  const withSurface = navigatorFixture({}, surfaceHarness);
  const surfaceTree = withSurface.open();
  const surfaceTrigger = findElement(surfaceTree, (n) => n.props.className === "dsmn_trigger");
  assert.ok(surfaceProps, "应渲染官方 MenuSurface");
  assert.equal(surfaceProps["data-model-menu"], "");
  assert.equal(surfaceProps.style["--dsh-model-anchor"], surfaceTrigger.props.style["--dsh-model-anchor"]);
  assert.equal("data-window-drag-exclude" in surfaceProps, false, "走官方 MenuSurface 时不得重复添加 data-window-drag-exclude");

  const css = styleTextOf(f);
  const triggerRule = cssRule(css, ".dsmn_trigger");
  const menuRule = cssRule(css, ".dsmn_menu");
  assert.match(triggerRule, /anchor-name:var\(--dsh-model-anchor\)/);
  assert.match(triggerRule, /max-width:360px/);
  assert.ok(!triggerRule.includes("45cqw"), "固定 360px 以确保 composer 窄窗折叠图标正确测算");
  assert.match(menuRule, /position-anchor:var\(--dsh-model-anchor\)/);
  assert.match(menuRule, /top:max\(12px,var\(--dsh-frame-overlay-top,12px\)\)/);
  assert.match(menuRule, /right:anchor\(right\)/);
  assert.match(menuRule, /bottom:calc\(anchor\(top\) \+ 8px\)/);
  assert.match(menuRule, /100dvh/);
  assert.ok(!menuRule.includes("backdrop-filter"), "backdrop-filter 只能落在 :not([data-menu-material]) 回退规则里");
  assert.ok(!menuRule.includes("background:"), "background 只能落在 :not([data-menu-material]) 回退规则里");
  assert.ok(!menuRule.includes("border-radius:"), "border-radius 只能落在 :not([data-menu-material]) 回退规则里");
  assert.match(menuRule, /(?:^|;)border:0(?:;|$)/, "外层 .dsmn_menu 默认 border:0，避免与 MenuSurface 叠绘");
  const fallbackRule = cssRule(css, ".dsmn_menu:not([data-menu-material])");
  assert.match(fallbackRule, /backdrop-filter:var\(--dsw-menu-backdrop-filter\)/);
  assert.match(fallbackRule, /background:/);
  assert.match(fallbackRule, /border:/);
  assert.match(fallbackRule, /border-radius:/);
  assert.match(cssRule(css, ".dsmn_menu[data-pane=root],.dsmn_menu[data-pane=detail]"), /width:min\(240px,calc\(100vw - 24px\)\)/);
  const groupsRule = cssRule(css, ".dsmn_groups:not([hidden])");
  assert.match(groupsRule, /min-height:0/);
  assert.match(groupsRule, /overflow-x:hidden/);
  assert.match(groupsRule, /overflow-y:auto/);
  assert.ok(css.includes(".dsmn_badgedName{"), "必须包含 .dsmn_badgedName 规则");
  assert.ok(css.includes(".dsmn_badgedNameText{"), "必须包含 .dsmn_badgedNameText 规则");
  assert.ok(css.includes(".dsmn_badge{"), "必须包含 .dsmn_badge 规则");
  assert.ok(
    css.includes("@media (pointer:coarse){.dsmn_searchRow .dsmn_search{font-size:16px}}"),
    "触屏设备下搜索框字号应为 16px 以防自动缩放",
  );
  assert.ok(
    css.includes("@media (hover:none){.dsmn_pin{visibility:visible}}"),
    "无 hover 能力的触屏设备应直接显示星标按钮",
  );
  assert.match(cssRule(css, ".dsmn_cellChevron"), /color:var\(--dsw-alias-label-tertiary\)/);
  assert.ok(
    css.includes("@media (prefers-reduced-motion:reduce){.dsmn_chevron,.dsmn_groupChevron,.dsmn-switch,.dsmn-switch-knob{transition:none}.dsmn_stateDot{animation:none}}"),
    "减少动态效果应覆盖全部过渡与脉冲动画",
  );
});

/* ================================================================== *
 * 0.3.3：搜索门槛、折叠家族不构造行、键盘焦点
 * ================================================================== */

test("0.3.3：搜索框与官方一致，目录不超过 4 个模型时不显示", () => {
  const few = navigatorFixture();
  assert.equal(findElement(few.openModels(), n => n.props.role === "searchbox"), null, "3 个模型不显示搜索");
  const four = { ...SNAPSHOT, groups: [...SNAPSHOT.groups, { id: "vendor-c", label: "Vendor C", models: [{ id: "glm-5", name: "GLM 5" }] }] };
  assert.equal(findElement(navigatorFixture({ directory: staticDirectory(four) }).openModels(), n => n.props.role === "searchbox"), null, "恰好 4 个也不显示");
  const many = navigatorFixture({ directory: staticDirectory(searchable()) });
  assert.ok(findElement(many.openModels(), n => n.props.role === "searchbox"), "超过 4 个显示搜索");
  many.face.store.patch({ showSearch: false });
  assert.equal(findElement(many.draw(), n => n.props.role === "searchbox"), null, "用户关闭后不显示");
});

test("0.4.0：供应商分组可折叠，默认只展开当前选择所在的供应商，状态写进偏好", () => {
  const f = navigatorFixture();
  let tree = f.openModels();
  const vendor = () => sectionOf(tree, "provider", "vendor-b");
  const toggleOf = (section) => findElement(section, n => String(n.props.className).includes("dsmn_providerToggle"));
  assert.equal(toggleOf(sectionOf(tree, "provider", "deepseek-account")).props["aria-expanded"], "true", "当前供应商默认展开");
  assert.equal(toggleOf(vendor()).props["aria-expanded"], "false", "其他供应商默认折叠");
  assert.equal(vendor().props["data-collapsed"], "true");
  assert.equal(textOf(findElement(toggleOf(vendor()), n => n.props.className === "dsmn_groupCount")), "1", "折叠时标题显示模型数");
  assert.equal(collectElements(vendor(), n => n.props["data-depth"] === "3").length, 0, "折叠的供应商不构造模型行");
  assert.equal(toggleOf(vendor()).props.tabIndex, -1, "与家族折叠一致，不进 Tab 序列");

  toggleOf(vendor()).props.onClick();
  tree = f.draw();
  assert.equal(toggleOf(vendor()).props["aria-expanded"], "true");
  assert.ok(findElement(vendor(), n => n.props["data-depth"] === "3" && textOf(n).includes("Qwen3 Max")), "展开后列出模型");
  assert.deepEqual(plain(f.face.store.getPreferences().collapsedProviders), { "vendor-b": false });
  assert.equal(f.selectCalls.length, 0, "折叠/展开不发起选择");

  toggleOf(sectionOf(tree, "provider", "deepseek-account")).props.onClick();
  tree = f.draw();
  assert.equal(collectElements(sectionOf(tree, "provider", "deepseek-account"), n => n.props["data-depth"] === "3").length, 0, "当前供应商也可以显式折叠");
  assert.equal(paneOf(tree), "model", "折叠不关闭菜单");

  const input = navigatorFixture({ directory: staticDirectory(searchable()) });
  input.openModels();
  findElement(input.draw(), n => n.props.role === "searchbox").props.onChange({ target: { value: "qwen" } });
  assert.ok(findElement(sectionOf(input.draw(), "search", "vendor-b"), n => n.props["data-depth"] === "3"), "搜索不受折叠影响");
});

test("0.4.0：只有一个供应商时不显示供应商折叠按钮", () => {
  const snapshot = { ...SNAPSHOT, groups: [SNAPSHOT.groups[0]] };
  const tree = navigatorFixture({ directory: staticDirectory(snapshot) }).openModels();
  assert.equal(findElement(tree, n => String(n.props.className).includes("dsmn_providerToggle")), null);
  assert.equal(collectElements(sectionOf(tree, "provider", "deepseek-account"), n => n.props["data-depth"] === "3").length, 2);
});

test("0.3.3：折叠的家族不构造模型行", () => {
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()) });
  const tree = f.openModels();
  const rowsIn = (t) => collectElements(sectionOf(t, "provider", "workbuddy"), n => n.props["data-depth"] === "3").length;
  const expanded = rowsIn(tree);
  const toggles = collectElements(sectionOf(tree, "provider", "workbuddy"), n => n.props["aria-expanded"] === "true" && n.props["data-depth"] === "2");
  assert.ok(toggles.length > 0, "当前家族默认展开");
  for (const toggle of toggles) toggle.props.onClick();
  assert.ok(expanded > 0);
  assert.equal(rowsIn(f.draw()), 0, "全部折叠后不应再有模型行（哪怕是隐藏的）");
});

test("0.3.3：星标与 › 不进方向键序列，↓ 在模型之间移动", () => {
  const f = navigatorFixture();
  f.expandProviders("vendor-b");
  const tree = f.openModels();
  const log = [];
  const nodes = attachFocusRefs(tree, log);
  assert.equal(nodes.filter(entry => entry.element.props["data-action"] !== undefined).length, 0, "星标与 › 不挂导航 ref");
  const models = nodes.filter(entry => entry.element.props["data-depth"] === "3");
  assert.equal(models.length, 3);
  const root = findElement(tree, n => n.props.className === "dsmn_root");
  root.props.onKeyDown(keyEvent("ArrowDown", models[0].node));
  assert.equal(focused[focused.length - 1], models[1].node, "↓ 落到下一个模型行而不是第一行的星标");
});

test("26.12.17：不可寻址时打开直接进模型页并在首帧聚焦搜索框；↑/↓ 只移动高亮，Enter 选择", () => {
  const f = navigatorFixture({ directory: staticDirectory(searchable({ ...SNAPSHOT, current: null })) });
  f.document.body = { tagName: "BODY" };
  f.expandProviders("deepseek-account", "vendor-b");
  const log = [];
  placeMenu(f, log);
  let tree = f.open();
  assert.equal(paneOf(tree), "model", "没有当前选择时与官方一样直接进模型页");
  assert.deepEqual(log, ["search"], "CSS Anchor 首帧即可见，打开后直接聚焦搜索框");
  assert.equal(f.window.__DSMN_DIAG__.dom.panelAncestorSlot, "body", "打开时轻量副作用应记录浮层父节点");

  const search = findElement(tree, n => n.props.role === "searchbox").props.ref.current;
  const press = (key) => findElement(tree, n => n.props.className === "dsmn_root").props.onKeyDown(keyEvent(key, search));
  const rows = () => collectElements(tree, n => n.props["data-depth"] === "3");
  assert.equal(rows()[0].props["data-highlighted"], "", "没有当前模型时高亮第一行");

  press("ArrowDown");
  tree = f.draw();
  assert.equal(log[log.length - 1], "search", "焦点留在搜索框（与官方 activedescendant 模式一致）");
  assert.equal(rows()[1].props["data-highlighted"], "");
  assert.equal(findElement(tree, n => n.props.role === "searchbox").props["aria-activedescendant"], rows()[1].props.id);

  press("ArrowUp");
  tree = f.draw();
  press("ArrowUp");
  tree = f.draw();
  const last = rows()[rows().length - 1];
  assert.equal(last.props["data-highlighted"], "", "↑ 从第一行回绕到最后一行");

  press("Enter");
  assert.equal(paneOf(f.draw()), "effort", "Enter 选中高亮的模型：有多档可选时先进思维强度页");
  assert.equal(f.selectCalls.length, 0);
});

test("0.3.3：根层按 Esc 关闭后焦点回到触发器", async () => {
  const f = navigatorFixture();
  f.open();
  const log = [];
  findElement(f.draw(), n => n.props.className === "dsmn_trigger").props.ref.current = { focus() { log.push("trigger"); } };
  findElement(f.draw(), n => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Escape", null));
  assert.equal(paneOf(f.draw()), null);
  await flush();
  assert.deepEqual(log, ["trigger"]);
});

/* ================================================================== *
 * 0.4.0：conversation.input.model.label 标签槽位
 * 官方 ModelSelect 声明这个子槽位，其他插件（如「1017」角标）往里注册标签组件。
 * 我们替换了官方入口，所以自己读 SlotCore 的胜出项并按官方 props 顺序渲染。
 * ================================================================== */

function labelEntry(component, extra = {}) {
  return {
    component,
    locale: "label-1017",
    registrant: "label-1017",
    inject: (sessionId) => ({ sessionId, badgeText: "1017", hooks: { useBadge() {} }, keyedHooks: {} }),
    ...extra,
  };
}

test("0.4.0：标签槽位的注册项在触发器、根层 cell 与模型行里渲染，props 与官方渲染器同形", () => {
  const seen = [];
  const harness = makeHarness();
  const Badge = (p) => { seen.push(p); return harness.React.createElement("b", { className: "badge-1017" }, p.badgeText); };
  const f = navigatorFixture({}, harness, { labelEntries: [labelEntry(Badge)], localeBind: (ns) => (key) => ns + ":" + key });
  f.expandProviders("vendor-b");

  const triggerLabel = findElement(f.trigger(), n => n.props.className === "dsmn_label");
  assert.equal(triggerLabel.props["data-provider-id"], "deepseek-account");
  assert.equal(triggerLabel.props["data-model-id"], "deepseek-flash");
  assert.ok(findElement(triggerLabel, n => n.props.className === "badge-1017"), "触发器上的模型名换成标签组件");
  const onTrigger = seen.find(p => p.placement === "trigger");
  assert.equal(onTrigger.selected, true);
  assert.equal(onTrigger.sessionId, "session-regression");
  assert.equal(onTrigger.provider.id, "deepseek-account");
  assert.equal(onTrigger.provider.name, "DeepSeek 账户");
  assert.equal(onTrigger.model.id, "deepseek-flash");
  assert.equal(onTrigger.model.name, "DeepSeek Flash");
  assert.ok(onTrigger.model.reasoning, "传宿主原始 model，标签插件可按任意字段判断");
  assert.equal(onTrigger.badgeText, "1017", "entry.inject(sessionId) 的结果并入 props");
  assert.equal("hooks" in onTrigger, false, "宿主 hooks 源无法绑定，必须丢掉");
  assert.equal("keyedHooks" in onTrigger, false);
  assert.equal(onTrigger.t("x"), "label-1017:x", "t 按标签项自己的 locale 命名空间绑定");

  const root = f.open();
  assert.ok(findElement(findElement(root, n => n.props["data-cell"] === "model"), n => n.props.className === "badge-1017"));
  assert.ok(seen.some(p => p.placement === "menu" && p.selected === true));

  const rows = collectElements(f.openModels(), n => n.props["data-depth"] === "3");
  assert.equal(rows.length, 3);
  for (const row of rows) assert.ok(findElement(row, n => n.props.className === "badge-1017"), "每个模型行都渲染标签");
  const chat = seen.find(p => p.placement === "option" && p.model.id === "deepseek-chat");
  assert.equal(chat.selected, false);
  assert.equal(chat.provider.id, "deepseek-account");

  const diag = f.window.__DSMN_DIAG__.label;
  assert.equal(diag.api, true);
  assert.equal(diag.entry, "label-1017");
  assert.ok(diag.renders > 0);
  assert.equal(diag.errors, 0);
});

test("0.4.0：标签组件抛错时退回纯文本模型名，并记进 DIAG.label", () => {
  const f = navigatorFixture({}, makeHarness(), { labelEntries: [labelEntry(() => { throw new Error("badge boom"); })] });
  f.expandProviders("vendor-b");
  const label = findElement(f.trigger(), n => n.props.className === "dsmn_label");
  assert.equal(textOf(label), "DeepSeek Flash");
  const diag = f.window.__DSMN_DIAG__.label;
  assert.ok(diag.errors >= 1);
  assert.ok(diag.fallbacks >= 1);
  assert.equal(diag.lastError, "badge boom");
  assert.equal(collectElements(f.openModels(), n => n.props["data-depth"] === "3").length, 3, "一个标签出错不能拖垮菜单");
});

test("0.4.0：宿主没有 SlotCore 读接口、或读取抛错时照常显示纯文本模型名", () => {
  const none = navigatorFixture({}, makeHarness(), { labelApi: false });
  assert.equal(textOf(findElement(none.trigger(), n => n.props.className === "dsmn_label")), "DeepSeek Flash");
  assert.equal(none.window.__DSMN_DIAG__.label.api, false);
  assert.equal(none.window.__DSMN_DIAG__.label.entry, null);

  const throwing = navigatorFixture({}, makeHarness(), { labelEntriesThrow: true });
  throwing.expandProviders("vendor-b");
  const rows = collectElements(throwing.openModels(), n => n.props["data-depth"] === "3");
  assert.equal(rows.length, 3);
  assert.ok(rows.some(row => textOf(row).includes("DeepSeek Flash")));
  assert.equal(throwing.window.__DSMN_DIAG__.label.api, true);
  assert.equal(throwing.window.__DSMN_DIAG__.label.entry, null);
});

test("0.4.0：标签槽位版本变化后，下一次渲染带上新注册的标签", () => {
  const harness = makeHarness();
  const entries = [];
  const ctxOptions = { labelEntries: entries, labelVersion: 0 };
  const f = navigatorFixture({}, harness, ctxOptions);
  assert.equal(findElement(f.trigger(), n => n.props.className === "badge-1017"), null);
  entries.push(labelEntry(() => harness.React.createElement("b", { className: "badge-1017" }, "1017")));
  ctxOptions.labelVersion = 1;
  for (const fn of f.labelSubscribers.slice()) fn();
  assert.ok(findElement(f.trigger(), n => n.props.className === "badge-1017"));
});

/* ================================================================== *
 * 宿主 0.2.1-rc.1 的 ModelDirectory 快照语义
 * ================================================================== */

test("0.2.1：后台刷新保留 groups（status=loading）时模型照常可选，并显示「刷新中」", async () => {
  const snapshot = { ...SNAPSHOT, status: "loading", routable: null };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  const chat = f.chooseChat();
  assert.ok(findElement(f.draw(), n => n.props.className === "dsmn_status" && textOf(n) === "refreshing"));
  assert.notEqual(chat.props.disabled, true, "刷新期间不能把整片模型置灰");
  chat.props.onClick();
  assert.deepEqual(plain(f.selectCalls), [{ provider: "deepseek-account", model: "deepseek-chat" }]);
  await Promise.resolve();
  assert.equal(f.face.store.getPreferences().lastModelByProvider["deepseek-account"], "deepseek-chat");
});

test("0.2.1：刷新失败保留 groups（status=error）时仍可选择，并给出重试", () => {
  const snapshot = { ...SNAPSHOT, status: "error", error: "network: offline" };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  const chat = f.chooseChat();
  assert.ok(findElement(f.draw(), n => n.props["data-action"] === "retry-catalog"));
  assert.notEqual(chat.props.disabled, true, "保留的 groups 仍然可选");
  chat.props.onClick();
  assert.equal(f.selectCalls.length, 1);
});

test("0.2.1：加载失败的供应商以警告行列出（不可选），可重试，账户名走本地化", () => {
  let loads = 0;
  const snapshot = { ...SNAPSHOT, failures: [
    { id: "openai", name: "OpenAI", message: "401 Unauthorized" },
    { id: "deepseek-account", name: "deepseek-account", message: "signed out" },
  ] };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot }, load: () => { loads++; } });
  assert.equal(collectElements(f.openModels(), n => n.props.className === "dsmn_warning").length, 0, "失败供应商默认收在折叠的不可用分组里");
  const rows = collectElements(f.openUnavailable(), n => n.props.className === "dsmn_warning");
  assert.deepEqual(rows.map(n => n.props["data-failed-provider"]), ["openai", "deepseek-account"]);
  assert.match(textOf(rows[0]), /OpenAI.*groupLoadFailed.*401 Unauthorized/);
  assert.match(textOf(rows[1]), /DeepSeek 账户/);
  assert.equal(findElement(rows[0], n => n.props.role === "menuitemradio"), null, "失败行不可选");
  const before = loads;
  findElement(rows[0], n => n.props["data-action"] === "retry-provider").props.onClick();
  assert.equal(loads, before + 1);
});

test("0.4.0：失效收藏/最近使用与失败供应商归入底部默认折叠的「不可用」分组", () => {
  const key = (p, m) => JSON.stringify([p, m]);
  const snapshot = { ...SNAPSHOT, failures: [{ id: "openai", name: "OpenAI", message: "401" }] };
  const f = navigatorFixture({ directory: staticDirectory(snapshot) });
  f.face.store.patch({
    favorites: [key("gone", "a"), key("deepseek-account", "deepseek-chat")],
    recentModels: [key("gone", "b"), key("deepseek-account", "deepseek-flash")],
  });
  const tree = f.openModels();
  const sections = collectElements(tree, n => n.props["data-section"] !== undefined).map(n => n.props["data-section"]);
  assert.equal(sections[sections.length - 1], "unavailable", "位于模型页最底部");
  const section = sectionOf(tree, "unavailable");
  assert.equal(section.props["data-collapsed"], "true");
  const toggle = findElement(section, n => n.props["data-action"] === "toggle-unavailable");
  assert.equal(toggle.props["aria-expanded"], "false");
  assert.equal(textOf(findElement(toggle, n => n.props.className === "dsmn_groupCount")), "3", "计数含 2 条失效记录 + 1 个失败供应商");
  assert.equal(findElement(section, n => n.props["data-unavailable-model"] !== undefined), null, "折叠时不构造行");
  assert.equal(findElement(tree, n => n.props["data-unavailable-model"] !== undefined), null, "其他分组里也不出现失效行");
  // 可用的收藏/最近使用照常显示
  assert.match(textOf(sectionOf(tree, "favorites")), /DeepSeek Chat/);
  assert.match(textOf(sectionOf(tree, "recent")), /deepseek-flash|Flash/);
  toggle.props.onClick();
  assert.equal(f.face.store.getPreferences().showUnavailable, true, "展开状态写进偏好");
  const opened = sectionOf(f.draw(), "unavailable");
  assert.equal(paneOf(f.draw()), "model", "展开不关闭菜单");
  assert.equal(f.selectCalls.length, 0);
  assert.equal(collectElements(opened, n => n.props["data-unavailable-model"] !== undefined).length, 2);
  assert.equal(collectElements(opened, n => n.props["data-failed-provider"] !== undefined).length, 1);
  findElement(opened, n => n.props["data-action"] === "toggle-unavailable").props.onClick();
  assert.equal(f.face.store.getPreferences().showUnavailable, false);
});

test("0.4.0：没有不可用项时不显示「不可用」分组；搜索时也不显示", () => {
  const f = navigatorFixture({ directory: staticDirectory(searchable()) });
  assert.equal(sectionOf(f.openModels(), "unavailable"), null);
  f.face.store.patch({ favorites: [JSON.stringify(["gone", "a"])] });
  assert.ok(sectionOf(f.draw(), "unavailable"));
  findElement(f.draw(), n => n.props.role === "searchbox").props.onChange({ target: { value: "chat" } });
  assert.equal(sectionOf(f.draw(), "unavailable"), null);
});

test("0.4.0：失效最近使用不占「最近使用」的 5 个名额；目录加载中失效项留在原位", () => {
  const key = (p, m) => JSON.stringify([p, m]);
  const extra = { id: "vendor-c", name: "Vendor C", models: [1, 2, 3, 4, 5].map(i => ({ id: "c" + i, name: "C" + i })) };
  const big = { ...SNAPSHOT, groups: [...SNAPSHOT.groups, extra] };
  const f = navigatorFixture({ directory: staticDirectory(big) });
  f.face.store.patch({ recentModels: [key("gone", "x"), key("gone", "y"), ...[1, 2, 3, 4, 5].map(i => key("vendor-c", "c" + i))] });
  const recent = sectionOf(f.openModels(), "recent");
  assert.equal(collectElements(recent, n => n.props.role === "menuitemradio").length, 5);
  assert.equal(findElement(recent, n => n.props["data-unavailable-model"] !== undefined), null);

  const loading = navigatorFixture({ directory: staticDirectory({ ...SNAPSHOT, groups: [], status: "loading" }) });
  loading.face.store.patch({ favorites: [key("gone", "a")] });
  const tree = loading.openModels();
  assert.equal(sectionOf(tree, "unavailable"), null, "加载中无法判断是否失效");
  assert.ok(findElement(sectionOf(tree, "favorites"), n => n.props["data-unavailable-model"] === key("gone", "a")));
});

test("0.4.0：所有供应商都加载失败时仍显示空目录与刷新，失败项在「不可用」分组", () => {
  const f = navigatorFixture({ directory: staticDirectory({ ...SNAPSHOT, groups: [], failures: [{ id: "openai", name: "OpenAI", message: "401" }] }) });
  const tree = f.openModels();
  assert.ok(findElement(tree, n => n.props.className === "dsmn_empty" && textOf(n).includes("emptyCatalog")));
  assert.ok(findElement(tree, n => n.props["data-action"] === "refresh-catalog"));
  assert.ok(sectionOf(tree, "unavailable"));
});

/** 取某个选择器的声明（样式表压缩成一行，取第一条完全匹配的规则）。 */
function cssRule(css, selector) {
  const start = css.indexOf(`${selector}{`);
  assert.notEqual(start, -1, `缺少样式规则 ${selector}`);
  return css.slice(start + selector.length + 1, css.indexOf("}", start));
}

const cssNumber = (body, property) => Number(new RegExp(`(?:^|;)${property}:(\\d+)`).exec(body)?.[1]);

test("0.4.0 层级：供应商、模型、家族、分区标题的字号逐级递减，颜色互不相同", () => {
  const css = styleTextOf(navigatorFixture({ directory: staticDirectory(SNAPSHOT) }));
  const provider = cssRule(css, ".dsmn_providerToggle");
  const family = cssRule(css, ".dsmn_groupToggle");
  const section = cssRule(css, ".dsmn_menuGroupLabel");
  assert.deepEqual(
    [provider, cssRule(css, ".dsmn_modelName"), family, section].map((body) => cssNumber(body, "font-size")),
    [14, 13, 12, 11],
  );
  assert.deepEqual([provider, family].map((body) => cssNumber(body, "font-weight")), [600, 500]);
  assert.match(provider, /color:var\(--dsw-alias-label-primary\)/);
  assert.match(family, /color:var\(--dsw-alias-label-tertiary\)/);
  assert.match(section, /color:var\(--dsw-alias-label-caption\)/);
});

test("0.4.0 层级：「不可用」不是供应商，用分区标题的字阶并与上方分隔", () => {
  const css = styleTextOf(navigatorFixture({ directory: staticDirectory(SNAPSHOT) }));
  const toggle = cssRule(css, ".dsmn_section[data-section=unavailable] .dsmn_providerToggle");
  assert.equal(cssNumber(toggle, "font-size"), 11);
  assert.match(toggle, /color:var\(--dsw-alias-label-caption\)/);
  assert.match(css, /\.dsmn_section\+\.dsmn_section\[data-section=unavailable\]\{[^}]*border-top:1px solid/);
  assert.match(css, /\.dsmn_section\[data-section=recent\]\+\.dsmn_section\[data-section=provider\]/, "收藏/最近与供应商树之间也有分隔");
});

test("0.4.0 层级：半透明菜单上标题不吸顶，官方 MenuGroup 存在时也用自己的标题", () => {
  const harness = makeHarness();
  let officialGroups = 0;
  let stickyObservers = 0;
  harness.Primitives = {
    MenuGroup(props) {
      officialGroups += 1;
      return harness.React.createElement("div", {}, props.children);
    },
    observeStickyMenuGroups() {
      stickyObservers += 1;
      return () => {};
    },
  };
  const f = navigatorFixture({ directory: staticDirectory(searchable()), t: (key) => key }, harness);
  f.face.store.patch({ favorites: [JSON.stringify(["vendor-b", "qwen3-max"])] });
  const label = findElement(sectionOf(f.openModels(), "favorites"), n => n.props.className === "dsmn_menuGroupLabel");
  assert.equal(textOf(label), "favorites");
  assert.equal(officialGroups, 0);
  assert.equal(stickyObservers, 0);
  assert.ok(!styleTextOf(f).includes("position:sticky"), "吸顶后滚过的行会透出来和标题重叠");
});

test("0.4.0 层级：缩进由行前实际的标题层数决定", () => {
  const tree = TWO_PROVIDER_SNAPSHOT();
  const rows = (section) => collectElements(section, n => String(n.props.className).startsWith("dsmn_modelRow"));
  const families = (section) => collectElements(section, n => n.props["data-depth"] === "2");
  const indents = (nodes) => [...new Set(nodes.map(n => n.props["data-indent"]))];

  // 多供应商 + 多家族：家族 1 级，模型 2 级；单家族供应商的模型直接挂在供应商下
  const nested = navigatorFixture({ directory: staticDirectory(tree) });
  const opened = sectionOf(nested.openModels(), "provider", "workbuddy");
  assert.deepEqual(indents(families(opened)), ["1"]);
  assert.deepEqual(indents(rows(opened)), ["2"]);
  nested.expandProviders("deepseek-account");
  const single = sectionOf(nested.draw(), "provider", "deepseek-account");
  assert.equal(families(single).length, 0);
  assert.deepEqual(indents(rows(single)), ["1"]);

  // 单供应商没有供应商标题：整棵树上移一级
  const oneProvider = sectionOf(
    navigatorFixture({ directory: staticDirectory({ ...tree, groups: [tree.groups[0]] }) }).openModels(),
    "provider", "workbuddy",
  );
  assert.deepEqual(indents(families(oneProvider)), [undefined]);
  assert.deepEqual(indents(rows(oneProvider)), ["1"]);

  // 单供应商 + 单家族：没有任何折叠标题，不缩进
  const plainList = sectionOf(
    navigatorFixture({ directory: staticDirectory({ ...SNAPSHOT, groups: [SNAPSHOT.groups[0]] }) }).openModels(),
    "provider", "deepseek-account",
  );
  assert.deepEqual(indents(rows(plainList)), [undefined]);

  // 收藏不属于树，不缩进
  const f = navigatorFixture({ directory: staticDirectory(tree) });
  f.face.store.patch({ favorites: [JSON.stringify(["workbuddy", "glm-5.3"])] });
  assert.deepEqual(indents(rows(sectionOf(f.openModels(), "favorites"))), [undefined]);
});

test("0.4.0 层级：当前模型折叠时由蓝点标出所在分组，展开时由模型行标出", () => {
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()) });
  const mark = (node) => findElement(node, n => n.props.className === "dsmn_currentMark");
  const section = () => sectionOf(f.draw(), "provider", "workbuddy");
  const provider = () => findElement(section(), n => n.props["data-depth"] === "1");
  const family = () => findElement(section(), n => n.props["data-depth"] === "2" && n.props["aria-current"] === "true");

  f.openModels();
  assert.equal(mark(section()), null, "路径完全展开时不再重复标记");
  assert.match(textOf(findElement(section(), n => n.props["data-current"] === "true")), /Hy4 preview/);
  assert.equal(provider().props["aria-current"], "true");

  family().props.onClick();
  assert.equal(findElement(section(), n => n.props["data-current"] === "true"), null, "折叠后模型行不再构造");
  assert.ok(mark(family()), "家族折叠：蓝点落在家族上");
  assert.equal(mark(provider()), null);

  provider().props.onClick();
  assert.ok(mark(provider()), "供应商折叠：蓝点落在供应商上");
  f.expandProviders("deepseek-account");
  assert.equal(mark(sectionOf(f.draw(), "provider", "deepseek-account")), null, "其他供应商不带蓝点");
});

test("0.4.0 层级：收起供应商时连带收回家族，重新展开只见家族标题", () => {
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()) });
  const section = () => sectionOf(f.draw(), "provider", "workbuddy");
  const provider = () => findElement(section(), n => n.props["data-depth"] === "1");
  const families = () => collectElements(section(), n => n.props["data-depth"] === "2");
  const family = (label) => families().find(n => textOf(n).includes(label));
  const rows = () => collectElements(section(), n => n.props["data-depth"] === "3");
  const otherProvider = "deepseek-account\u0000deepseek";
  f.face.store.patch({ collapsedFamilies: { [otherProvider]: false } });

  f.openModels();
  family("Kimi").props.onClick();
  assert.ok(rows().some(n => textOf(n).includes("Kimi-K3.1")), "手动展开的家族");
  assert.ok(rows().some(n => textOf(n).includes("Hy4 preview")), "默认展开的当前家族");

  provider().props.onClick();
  assert.equal(provider().props["aria-expanded"], "false");
  provider().props.onClick();
  assert.equal(provider().props["aria-expanded"], "true");
  assert.ok(families().length > 1);
  assert.ok(families().every(n => n.props["aria-expanded"] === "false"), "家族全部收回，包括当前家族");
  assert.equal(rows().length, 0, "模型行也不再构造");
  assert.ok(findElement(families().find(n => n.props["aria-current"] === "true"), n => n.props.className === "dsmn_currentMark"), "蓝点标出当前模型所在的家族");
  assert.equal(f.face.store.getPreferences().collapsedFamilies[otherProvider], false, "其他供应商的展开状态不受影响");

  family("Kimi").props.onClick();
  assert.ok(rows().some(n => textOf(n).includes("Kimi-K3.1")), "收回后仍可逐个展开");
  assert.equal(f.selectCalls.length, 0);
});

test("0.4.0 层级：折叠箭头始终是同一个节点，由样式旋转", () => {
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()) });
  const glyphs = (tree) => collectElements(tree, n => n.props.className === "dsmn_groupChevron").map((n) => textOf(n));
  const all = glyphs(f.openModels());
  assert.ok(all.length > 2);
  assert.deepEqual([...new Set(all)], ["›"], "展开和折叠用同一个图标");
  assert.match(styleTextOf(f), /\.dsmn_providerToggle\[aria-expanded=true\] \.dsmn_groupChevron[^{]*\{transform:rotate\(90deg\)/);
  assert.match(styleTextOf(f), /prefers-reduced-motion:reduce\)\{[^}]*\.dsmn_groupChevron[^}]*\{transition:none/);
});

test("0.4.0 层级：高亮覆盖整行（含星标与 ›），星标列对齐", () => {
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()) });
  const rows = collectElements(f.openModels(), n => n.props["data-active"] === "true");
  assert.equal(rows.length, 1);
  assert.match(textOf(rows[0]), /Hy4 preview/);
  const css = styleTextOf(f);
  assert.match(cssRule(css, ".dsmn_modelRow[data-active=true]"), /interactive-bg-hover/);
  assert.match(css, /\.dsmn_modelRow\[data-active=true\] \.dsmn_pin/, "键盘高亮时也显示星标");
  assert.match(cssRule(css, ".dsmn_pin:last-child"), /margin-right:26px/, "没有 › 的行要给它留位");
});

test("0.4.0 层级：显示名与 ID 只差大小写时不重复一行，完整 ID 留在 title", () => {
  const snapshot = {
    ...SNAPSHOT,
    current: { provider: "p", model: "gpt-5.4" },
    groups: [{ id: "p", label: "P", models: [{ id: "gpt-5.4", name: "GPT-5.4" }, { id: "remote/gpt-6", name: "GPT-6" }] }],
  };
  const tree = navigatorFixture({ directory: staticDirectory(snapshot) }).openModels();
  const row = (name) => findElement(tree, n => n.props["data-depth"] === "3" && textOf(n).includes(name));
  const meta = (node) => findElement(node, n => n.props.className === "dsmn_modelMeta");
  assert.equal(meta(row("GPT-5.4")), null);
  assert.match(row("GPT-5.4").props.title, /gpt-5\.4/);
  assert.equal(textOf(meta(row("GPT-6"))), "remote/gpt-6", "ID 与名称不同时照常显示");
});

test("0.4.0 层级：模型页定宽，搜索框铺满整行", () => {
  const css = styleTextOf(navigatorFixture({ directory: staticDirectory(SNAPSHOT) }));
  assert.match(css, /\.dsmn_menu\[data-pane=model\]\{width:min\(400px,calc\(100vw - 24px\)\)\}/, "菜单靠右定位，内容宽度一变就会在光标下横移");
  const search = cssRule(css, ".dsmn_searchRow .dsmn_search");
  assert.match(search, /box-sizing:border-box/);
  assert.match(search, /width:100%/);
});

test("0.4.0 层级：只有供应商加载失败才点亮「不可用」计数；抽屉里的行缩进一级", () => {
  const key = JSON.stringify(["gone", "a"]);
  const toggleOf = (f) => findElement(sectionOf(f.draw(), "unavailable"), n => n.props["data-action"] === "toggle-unavailable");

  const stale = navigatorFixture({ directory: staticDirectory(SNAPSHOT) });
  stale.face.store.patch({ favorites: [key] });
  stale.openModels();
  assert.equal(toggleOf(stale).props["data-has-failure"], undefined, "失效收藏只是过期记录，不算故障");

  const failed = navigatorFixture({ directory: staticDirectory({ ...SNAPSHOT, failures: [{ id: "openai", name: "OpenAI", message: "401" }] }) });
  failed.face.store.patch({ favorites: [key], showUnavailable: true });
  failed.openModels();
  assert.equal(toggleOf(failed).props["data-has-failure"], "true");
  const row = findElement(sectionOf(failed.draw(), "unavailable"), n => n.props["data-unavailable-model"] === key);
  assert.equal(row.props["data-indent"], "1");
});

test("0.4.0 层级：子级不重复分组标题已说明的信息", () => {
  const f = navigatorFixture({ directory: staticDirectory(searchable(SNAPSHOT)) });
  const input = findElement(f.openModels(), n => n.props.role === "searchbox");
  input.props.onChange({ target: { value: "deepseek-chat" } });
  const group = findElement(f.draw(), n => n.props["data-section"] === "search");
  const heading = textOf(findElement(group, n => n.props.className === "dsmn_menuGroupLabel"));
  for (const meta of collectElements(group, n => n.props.className === "dsmn_modelMeta")) {
    assert.ok(!textOf(meta).includes(heading), "搜索结果的行里不再写一遍供应商");
  }

  const known = JSON.stringify([SNAPSHOT.current.provider, "retired-model"]);
  const malformed = "not-a-key";
  const stale = navigatorFixture({ directory: staticDirectory(SNAPSHOT) });
  stale.face.store.patch({ favorites: [known, malformed] });
  const drawer = stale.openUnavailable();
  const metaOf = (key) => findElement(findElement(drawer, n => n.props["data-unavailable-model"] === key), n => n.props.className === "dsmn_modelMeta");
  assert.equal(textOf(metaOf(known)), "DeepSeek 账户", "抽屉里的行只留供应商");
  assert.equal(metaOf(malformed), null, "解析不出供应商时不留空的第二行");
});

test("0.2.1：宿主 routable=false 时以宿主为准标注「当前选择不在目录中」", () => {
  const snapshot = { ...SNAPSHOT, routable: false };
  const f = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => snapshot } });
  assert.ok(findElement(f.open(), n => n.props.className === "dsmn_status" && textOf(n).includes("currentOutside")));
  const routable = navigatorFixture();
  assert.equal(findElement(routable.open(), n => n.props.className === "dsmn_status" && textOf(n).includes("currentOutside")), null);
});

test("0.2.1：选择失败把目录置为 error 时，只报「选择失败」，不误报目录加载失败，且可直接重选", async () => {
  let snapshot = SNAPSHOT;
  let calls = 0;
  const f = navigatorFixture({
    directory: { subscribe: () => () => {}, getSnapshot: () => snapshot },
    select: () => {
      calls++;
      // 复刻 0.2.1 ModelDirectory.select 的失败路径：store 进 error，再返回 { ok:false }
      snapshot = { ...SNAPSHOT, status: "error", pending: null, error: "session/writer-held: held by another writer" };
      return Promise.resolve({ ok: false, error: { code: "session/writer-held", message: "held by another writer" } });
    },
  });
  f.chooseChat().props.onClick();
  await Promise.resolve();
  await Promise.resolve();
  const tree = f.draw();
  assert.ok(findElement(tree, n => n.props.className === "dsmn_error" && textOf(n) === "sessionInUse"));
  assert.equal(findElement(tree, n => n.props["data-action"] === "retry-catalog"), null);
  const chat = findElement(tree, n => n.props["data-depth"] === "3" && textOf(n).includes("DeepSeek Chat"));
  assert.notEqual(chat.props.disabled, true);
  chat.props.onClick();
  assert.equal(calls, 2, "失败后无需等目录事件即可再次提交");
});

test("26.12.17：inject 声明 0.3.0-rc.2 完整服务依赖，冷启动可访问 remote.models / remote.subagents", () => {
  const { exports } = loadBundle(CLIENT);
  for (const dep of ["slots", "sessions", "modelDirectories", "locale", "remote", "remote.session", "remote.models", "remote.subagents", "uiResponsive"]) {
    assert.ok(exports.inject.includes(dep), `inject 必须声明 ${dep}`);
  }
  const { ctx, registrations, accesses } = fakeCtx({ coldDirectory: true });
  exports.apply(ctx);
  const face = registrations[0].options.inject("cold-030");
  assert.equal(face.available, true, JSON.stringify(face.lastError));
  for (const dotted of ["remote.session", "remote.models", "remote.subagents"]) {
    assert.ok(accesses.includes(dotted), `冷启动必须实际访问 ${dotted}`);
    assert.equal(ctx[dotted], ctx.get(dotted), `Cordis 点分服务 ${dotted} 的属性访问与 ctx.get 应一致`);
  }
  assert.doesNotThrow(() => ctx.uiResponsive, "声明 uiResponsive 后可读取 ctx.uiResponsive");

  // 缺 uiResponsive 时必须受属性门禁拦截
  const missingResponsive = fakeCtx({
    declared: exports.inject.filter((name) => name !== "uiResponsive"),
  });
  assert.throws(() => missingResponsive.ctx.uiResponsive, /cannot get property "uiResponsive" without inject/);

  // 缺 remote.models 时冷启动必须被门禁拦截
  const missingModels = fakeCtx({
    declared: exports.inject.filter((name) => name !== "remote.models"),
    coldDirectory: true,
  });
  exports.apply(missingModels.ctx);
  const blocked = missingModels.registrations[0].options.inject("cold-missing-models");
  assert.equal(blocked.available, false);
  assert.match(String(blocked.lastError), /remote\.models/);

  // 缺 remote.subagents 时冷启动同样必须被门禁拦截
  const missingSubagents = fakeCtx({
    declared: exports.inject.filter((name) => name !== "remote.subagents"),
    coldDirectory: true,
  });
  exports.apply(missingSubagents.ctx);
  const blockedSubagents = missingSubagents.registrations[0].options.inject("cold-missing-subagents");
  assert.equal(blockedSubagents.available, false);
  assert.match(String(blockedSubagents.lastError), /remote\.subagents/);
});

test("26.12.17：可续聊子代理（mode=continuable）可解析目录并切换模型，其余子代理继续静默跳过", async () => {
  const { exports, render, window } = loadBundle(CLIENT);
  let currentAddress = { mode: "continuable", parentSessionId: "root" };
  let directoryForCalls = 0;
  const { ctx, registrations, selectCalls } = fakeCtx();
  const origDirectoryFor = ctx.modelDirectories.directoryFor;
  ctx.modelDirectories.directoryFor = (...args) => {
    directoryForCalls += 1;
    return origDirectoryFor(...args);
  };
  ctx.sessions.subagentAddress = () => currentAddress;
  exports.apply(ctx);

  const continuableFace = registrations[0].options.inject("child-continuable");
  assert.equal(continuableFace.available, true);
  assert.ok(continuableFace.directory !== null);
  assert.equal(directoryForCalls, 1);
  const continuableTree = render(registrations[0].component({ ...continuableFace, t: (k) => k, locked: false }));
  assert.ok(findElement(continuableTree, (n) => n.props.className === "dsmn_trigger"), "可续聊子代理应正常渲染触发器");
  assert.equal(window.__DSMN_DIAG__.composer.subagentSkips, 0, "可续聊子代理不应计入 subagentSkips");
  const outcome = await continuableFace.select({ provider: "deepseek-account", model: "deepseek-chat" });
  assert.equal(outcome.ok, true);
  assert.equal(selectCalls.length, 1);

  const skippedCases = [
    ["child-ephemeral", { mode: "one-shot", parentSessionId: "root" }],
    ["child-empty-obj", {}],
    ["child-null-mode", { mode: null }],
  ];
  let expectedSkips = 0;
  for (const [sid, addr] of skippedCases) {
    currentAddress = addr;
    const beforeCalls = directoryForCalls;
    const nonContinuableFace = registrations[0].options.inject(sid);
    assert.equal(nonContinuableFace.available, false, `${sid} 不应可用`);
    assert.equal(nonContinuableFace.reason, "subagent-session", `${sid} reason 必须为 subagent-session`);
    assert.equal(nonContinuableFace.directory, null, `${sid} 不得保留 directory`);
    assert.equal(directoryForCalls, beforeCalls, `${sid} 不得调用 modelDirectories.directoryFor`);
    assert.equal(await nonContinuableFace.select({ provider: "deepseek-account", model: "deepseek-chat" }), false, `${sid} select 必须返回 false`);
    assert.equal(render(registrations[0].component({ ...nonContinuableFace, t: (k) => k })), null, `${sid} 必须静默渲染 null`);
    expectedSkips += 1;
    assert.equal(window.__DSMN_DIAG__.composer.subagentSkips, expectedSkips);
  }
});

test("26.12.17：resolve() 多次调用在目录失败与子代理状态之间切换时正确清理与恢复", async () => {
  const { exports, window } = loadBundle(CLIENT);
  let currentAddress = undefined;
  let shouldThrow = true;
  const { ctx, registrations, selectCalls } = fakeCtx();
  const origDirectoryFor = ctx.modelDirectories.directoryFor;
  ctx.modelDirectories.directoryFor = (...args) => {
    if (shouldThrow) throw new Error("catalog boot failed");
    return origDirectoryFor(...args);
  };
  ctx.sessions.subagentAddress = () => currentAddress;
  exports.apply(ctx);

  // 1) 先目录失败记 lastError，再切为非可续聊子代理时必须清空 lastError 与 directory
  const faceA = registrations[0].options.inject("session-err-to-subagent");
  assert.equal(faceA.available, false);
  assert.equal(faceA.reason, "directory-unavailable");
  assert.match(String(faceA.lastError), /catalog boot failed/);

  currentAddress = { mode: "one-shot", parentSessionId: "root" };
  assert.equal(faceA.resolve(), false);
  assert.equal(faceA.available, false);
  assert.equal(faceA.reason, "subagent-session");
  assert.equal(faceA.directory, null);
  assert.equal(faceA.lastError, null, "切到 subagent-session 时必须清空陈旧的 lastError");
  assert.equal(window.__DSMN_DIAG__.composer.lastError, null);

  // 2) 先 subagent-session，再切为可续聊子代理时必须能正常恢复目录并提交选择
  shouldThrow = false;
  currentAddress = { mode: "one-shot", parentSessionId: "root" };
  const faceB = registrations[0].options.inject("session-subagent-to-continuable");
  assert.equal(faceB.available, false);
  assert.equal(faceB.reason, "subagent-session");
  assert.equal(faceB.directory, null);

  currentAddress = { mode: "continuable", parentSessionId: "root" };
  assert.equal(faceB.resolve(), true);
  assert.equal(faceB.available, true);
  assert.equal(faceB.reason, null);
  assert.ok(faceB.directory !== null);
  assert.equal(faceB.lastError, null);
  const res = await faceB.select({ provider: "deepseek-account", model: "deepseek-chat" });
  assert.equal(res.ok, true);
  assert.equal(selectCalls.length, 1);
});

test("26.12.17：优先加载 @deepseek-ai/dsh-client-ui-primitives/client，缺失或无效导出时回退包根与原生元素", () => {
  // 1) /client 命中时直接使用（含 null-prototype ESM namespace 形状），且不再 require 包根
  const harness = makeHarness();
  const esmClient = Object.create(null);
  esmClient.MenuSurface = function MenuSurface(props) {
    return harness.React.createElement("div", { ...props, "data-atom": "PrimitivesClient" }, props.children);
  };
  harness.PrimitivesClient = esmClient;
  harness.Primitives = {
    MenuSurface(props) { return harness.React.createElement("div", { ...props, "data-atom": "PrimitivesRoot" }, props.children); },
  };
  const f = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()), t: (k) => k }, harness);
  const opened = f.open();
  assert.ok(findElement(opened, (n) => n.props["data-atom"] === "PrimitivesClient"), "应优先使用 /client 子路径导出");
  assert.ok(f.required.includes("@deepseek-ai/dsh-client-ui-primitives/client"));
  assert.ok(!f.required.includes("@deepseek-ai/dsh-client-ui-primitives"), "/client 命中时不得回退加载包根");

  // 2) /client 抛错不可用时回退包根
  const throwHarness = makeHarness();
  throwHarness.Primitives = {
    MenuSurface(props) { return throwHarness.React.createElement("div", { ...props, "data-atom": "PrimitivesRoot" }, props.children); },
  };
  const throwFallback = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()), t: (k) => k }, throwHarness);
  assert.ok(findElement(throwFallback.open(), (n) => n.props["data-atom"] === "PrimitivesRoot"), "/client 抛错时应回退包根");

  // 3) /client 不抛错但返回 null / false 等非对象值时回退包根
  for (const invalid of [null, false, "", 0]) {
    const invalidHarness = makeHarness();
    invalidHarness.PrimitivesClient = invalid;
    invalidHarness.Primitives = {
      MenuSurface(props) { return invalidHarness.React.createElement("div", { ...props, "data-atom": "PrimitivesRoot" }, props.children); },
    };
    const invalidFallback = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()), t: (k) => k }, invalidHarness);
    assert.ok(
      findElement(invalidFallback.open(), (n) => n.props["data-atom"] === "PrimitivesRoot"),
      `/client 返回 ${JSON.stringify(invalid)} 时应回退包根`,
    );
  }

  // 4) /client 与包根均返回非对象无效导出时，退回原生 div 正常渲染
  const bothInvalidHarness = makeHarness();
  bothInvalidHarness.PrimitivesClient = false;
  bothInvalidHarness.Primitives = "";
  const nativeFallback = navigatorFixture({ directory: staticDirectory(TWO_PROVIDER_SNAPSHOT()), t: (k) => k }, bothInvalidHarness);
  const nativeMenu = findElement(nativeFallback.open(), (n) => n.props.role === "menu");
  assert.ok(nativeMenu, "两者皆无效时必须退回原生菜单容器");
  assert.equal(nativeMenu.type, "div");
  assert.equal(nativeMenu.props["data-atom"], undefined);
});

test("26.12.17：优先使用宿主标准 prop useDocumentPortal，缺失或返回空时回退 ReactDOM.createPortal", () => {
  // 1) useDocumentPortal 返回有效组件时优先使用，且不调用 ReactDOM.createPortal
  const harness = makeHarness();
  harness.document.body = { tagName: "BODY" };
  let legacyPortalCalls = 0;
  harness.ReactDOM = {
    createPortal(node) {
      legacyPortalCalls += 1;
      return { type: "legacy-portal", props: { children: [node], "data-legacy-portal": "1" } };
    },
  };
  let docPortalCalls = 0;
  const FakeDocPortal = ({ children }) => {
    docPortalCalls += 1;
    return harness.React.createElement("dsmn-doc-portal", { "data-doc-portal": "1" }, children);
  };
  const f = navigatorFixture({ useDocumentPortal: () => FakeDocPortal }, harness);
  const opened = f.open();
  assert.equal(docPortalCalls, 1, "应优先使用 useDocumentPortal()");
  assert.equal(legacyPortalCalls, 0, "命中 useDocumentPortal 时不得调用 ReactDOM.createPortal");
  assert.ok(findElement(opened, (n) => n.props["data-doc-portal"] === "1"));
  assert.equal(f.window.__DSMN_DIAG__.dom.mode, "document-portal");
  const probed = f.inspectRegistrations[0].query("probe", null, {});
  assert.equal(probed.diag.dom.mode, "document-portal");
  assert.equal(probed.diag.styles.mode, "meta");

  // 2) useDocumentPortal 返回 null 时回退 ReactDOM.createPortal
  const nullHarness = makeHarness();
  nullHarness.document.body = { tagName: "BODY" };
  let fallbackPortalCalls = 0;
  nullHarness.ReactDOM = {
    createPortal(node) {
      fallbackPortalCalls += 1;
      return { type: "legacy-portal", props: { children: [node], "data-legacy-portal": "1" } };
    },
  };
  const fallback = navigatorFixture({ useDocumentPortal: () => null }, nullHarness);
  const openedFallback = fallback.open();
  assert.equal(fallbackPortalCalls, 1, "useDocumentPortal 返回 null 时应回退 ReactDOM.createPortal");
  assert.ok(findElement(openedFallback, (n) => n.props["data-legacy-portal"] === "1"));
  assert.equal(fallback.window.__DSMN_DIAG__.dom.mode, "portal");
});

test("26.12.17：useMobile() 为 true 时进入模型页不自动聚焦搜索框", () => {
  // 1) 当前模型在目录中：进入模型页聚焦已勾选行（DeepSeek Chat，第 2 项），而不是搜索框
  const checkedLog = [];
  const checkedSnapshot = searchable({ ...SNAPSHOT, current: { provider: "deepseek-account", model: "deepseek-chat" } });
  const checkedFixture = navigatorFixture({
    directory: staticDirectory(checkedSnapshot),
    useMobile: () => true,
  });
  checkedFixture.expandProviders("deepseek-account", "vendor-b");
  const getCheckedItems = placeMenu(checkedFixture, checkedLog);
  checkedFixture.open();
  checkedLog.length = 0;
  const checkedTree = checkedFixture.openModels();
  const checkedSearch = findElement(checkedTree, (n) => n.props.role === "searchbox");
  assert.ok(checkedSearch && checkedSearch.props.ref.current !== null, "搜索框必须已挂载且 ref 已回填");
  assert.ok(!checkedLog.includes("search"), "移动端不得自动聚焦搜索框以免弹出软键盘");
  assert.ok(checkedLog.length >= 1, "移动端仍必须把焦点落到菜单项上");
  const checkedItem = getCheckedItems().find((entry) => entry.element.props["aria-checked"] === "true");
  assert.ok(checkedItem, "必须存在已勾选的模型行");
  assert.equal(focused[focused.length - 1], checkedItem.node, "移动端有当前勾选行时应聚焦勾选行");

  // 2) 无当前模型（current=null）：打开直进模型页，聚焦首个可用行而不是搜索框
  const firstLog = [];
  const firstFixture = navigatorFixture({
    directory: staticDirectory(searchable({ ...SNAPSHOT, current: null })),
    useMobile: () => true,
  });
  firstFixture.expandProviders("deepseek-account", "vendor-b");
  const getFirstItems = placeMenu(firstFixture, firstLog);
  const firstTree = firstFixture.open();
  assert.equal(paneOf(firstTree), "model");
  assert.ok(findElement(firstTree, (n) => n.props.role === "searchbox").props.ref.current !== null);
  assert.ok(!firstLog.includes("search"), "移动端无当前选择直进模型页也不得聚焦搜索框");
  assert.deepEqual(firstLog, ["item-0"], "无勾选行时应聚焦首个可用行");
  assert.equal(focused[focused.length - 1], getFirstItems()[0].node);
});

test("26.12.17：打开菜单同时监听 pointerdown 与 mousedown 处理外部点击，关闭后全部释放", () => {
  const f = navigatorFixture();
  const tree = f.open();
  assert.equal(f.document.countOf("pointerdown"), 1);
  assert.equal(f.document.countOf("mousedown"), 1);

  const inside = { inside: true };
  findElement(tree, (n) => n.props.className === "dsmn_menu").props.ref.current = {
    contains: (target) => target === inside,
  };
  f.document.dispatch("mousedown", { target: inside });
  assert.equal(paneOf(f.draw()), "root", "菜单内部的 mousedown 不得关闭菜单");

  f.document.dispatch("mousedown", { target: { outside: true } });
  assert.equal(paneOf(f.draw()), null, "菜单外部的 mousedown 必须关闭菜单");
  assert.equal(f.document.countOf("pointerdown"), 0, "关闭后必须释放 pointerdown 监听");
  assert.equal(f.document.countOf("mousedown"), 0, "关闭后必须释放 mousedown 监听");
});

test("26.12.17：meta.stylesheets 导出不会向 window 泄漏全局变量", () => {
  const code = fs.readFileSync(CLIENT, "utf8");
  const loadCalls = [];
  const nativeCSS = { supports: () => true };
  const sandbox = {
    CSS: nativeCSS,
    __ModuleLoader__: {
      load(registration) {
        loadCalls.push(registration);
      },
    },
    console,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const beforeKeys = new Set(Object.keys(sandbox));
  vm.runInContext(code, sandbox, { filename: CLIENT });
  assert.equal(loadCalls.length, 1);
  assert.equal(typeof loadCalls[0].meta, "function");
  const css = loadCalls[0].meta().stylesheets["src/client/model-navigator.css"].text({ asset: (ref) => ref });
  assert.ok(css.length > 0);
  const leaked = Object.keys(sandbox).filter((key) => !beforeKeys.has(key));
  assert.deepEqual(leaked, [], "bundle 执行及读取 meta.stylesheets 不得向 window 泄漏全局变量");
  assert.equal(sandbox.CSS, nativeCSS, "不得覆盖原生 window.CSS");
});

test("26.12.17：ComposerEntry 透传 standardProps 保留 sessionId 与宿主标准 hooks，剔除 children 与插件私有字段", () => {
  const harness = makeHarness();
  let capturedView = null;
  const origCreateElement = harness.React.createElement;
  harness.React.createElement = (type, props, ...children) => {
    if (typeof type === "function" && type.name === "ModelNavigator") capturedView = props;
    return origCreateElement(type, props, ...children);
  };
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const face = registrations[0].options.inject("session-std");
  const useSession = () => ({ id: "session-std" });
  const useProjection = () => null;
  const useTheme = () => "dark";
  const useMobile = () => false;
  const useDocumentPortal = () => null;

  render(registrations[0].component({
    ...face,
    t: (k) => k,
    locked: false,
    children: ["host-child-must-not-leak"],
    childSlots: { internal: true },
    resolveText: (v) => String(v),
    useSession,
    useProjection,
    useTheme,
    useMobile,
    useDocumentPortal,
    customHostProp: "preserved",
  }));

  assert.ok(capturedView && capturedView.standardProps, "ModelNavigator 必须收到 standardProps");
  const std = capturedView.standardProps;
  assert.equal(std.sessionId, "session-std", "standardProps 必须保留 sessionId");
  assert.equal(std.useSession, useSession);
  assert.equal(std.useProjection, useProjection);
  assert.equal(std.useTheme, useTheme);
  assert.equal(std.useMobile, useMobile);
  assert.equal(std.useDocumentPortal, useDocumentPortal);
  assert.equal(std.customHostProp, "preserved");
  assert.equal("children" in std, false, "standardProps 必须排除 children 以免污染子槽位组件");
  for (const own of [
    "available", "store", "draftStore", "directory", "reason", "lastError",
    "resolve", "load", "select", "labels", "childSlots", "resolveText", "t", "locked",
  ]) {
    assert.equal(own in std, false, `standardProps 不得包含插件私有字段 ${own}`);
  }
});

test("26.12.17：useDocumentPortal 与 useMobile 异常及非法返回值安全降级（$$typeof 校验 + DIAG.dom.portalError 同步）", () => {
  // 1) useDocumentPortal 抛错时，有 ReactDOM 回退到 portal 并记录 portalError；随后正常回退清空 portalError
  const h1 = makeHarness();
  h1.document.body = { tagName: "BODY" };
  let portalCalls = 0;
  h1.ReactDOM = {
    createPortal(node) {
      portalCalls += 1;
      return { type: "legacy-portal", props: { children: [node], "data-legacy-portal": "1" } };
    },
  };
  let shouldThrowPortal = true;
  const f1 = navigatorFixture({
    useDocumentPortal: () => {
      if (shouldThrowPortal) throw new Error("doc portal hook boom");
      return null;
    },
  }, h1);
  assert.doesNotThrow(() => f1.open());
  assert.equal(portalCalls, 1);
  assert.equal(f1.window.__DSMN_DIAG__.dom.mode, "portal");
  assert.equal(f1.window.__DSMN_DIAG__.dom.portalAvailable, true);
  assert.equal(f1.window.__DSMN_DIAG__.dom.portalError, "doc portal hook boom");

  // 本轮不再抛错、正常回退 ReactDOM.createPortal 时必须清空陈旧 portalError
  shouldThrowPortal = false;
  f1.draw();
  assert.equal(f1.window.__DSMN_DIAG__.dom.mode, "portal");
  assert.equal(f1.window.__DSMN_DIAG__.dom.portalError, null, "正常回退且本轮无错时必须清空 portalError");

  // 2) 无 ReactDOM 时 useDocumentPortal 抛错退回 inline，并保留 portalError；随后无错退回 inline 清空 portalError
  let throwInline = true;
  const f2 = navigatorFixture({
    useDocumentPortal: () => {
      if (throwInline) throw new Error("inline hook boom");
      return null;
    },
  });
  assert.doesNotThrow(() => f2.open());
  assert.equal(f2.window.__DSMN_DIAG__.dom.mode, "inline");
  assert.equal(f2.window.__DSMN_DIAG__.dom.portalAvailable, false);
  assert.equal(f2.window.__DSMN_DIAG__.dom.portalError, "inline hook boom");
  throwInline = false;
  f2.draw();
  assert.equal(f2.window.__DSMN_DIAG__.dom.mode, "inline");
  assert.equal(f2.window.__DSMN_DIAG__.dom.portalError, null);

  // 3) useDocumentPortal 返回普通对象 / DOM 样对象（无 $$typeof）必须被拦截并回退
  for (const invalidObj of [{}, { nodeType: 1, tagName: "DIV" }]) {
    const hInvalid = makeHarness();
    hInvalid.document.body = { tagName: "BODY" };
    let fallbackCalls = 0;
    hInvalid.ReactDOM = {
      createPortal(node) {
        fallbackCalls += 1;
        return { type: "legacy-portal", props: { children: [node] } };
      },
    };
    const fInvalid = navigatorFixture({ useDocumentPortal: () => invalidObj }, hInvalid);
    fInvalid.open();
    assert.equal(fallbackCalls, 1, "无 $$typeof 的对象必须回退 ReactDOM.createPortal");
    assert.equal(fInvalid.window.__DSMN_DIAG__.dom.mode, "portal");

    const fInvalidInline = navigatorFixture({ useDocumentPortal: () => invalidObj });
    fInvalidInline.open();
    assert.equal(fInvalidInline.window.__DSMN_DIAG__.dom.mode, "inline");
    assert.equal(fInvalidInline.window.__DSMN_DIAG__.dom.portalAvailable, false);
  }

  // 4) 带 $$typeof 的 React exotic 组件对象被接受为有效 DocumentPortal
  const exoticPortal = { $$typeof: Symbol.for("react.memo"), type: () => null };
  const fExotic = navigatorFixture({ useDocumentPortal: () => exoticPortal });
  const exoticOpened = fExotic.open();
  assert.ok(findElement(exoticOpened, (n) => n.type === exoticPortal));
  assert.equal(fExotic.window.__DSMN_DIAG__.dom.mode, "document-portal");
  assert.equal(fExotic.window.__DSMN_DIAG__.dom.portalAvailable, true);

  // 5) useMobile 抛错时安全降级为 false（不崩溃，桌面端仍自动聚焦搜索框）
  const log = [];
  const fMobileThrow = navigatorFixture({
    directory: staticDirectory(searchable({ ...SNAPSHOT, current: null })),
    useMobile: () => { throw new Error("responsive context missing"); },
  });
  fMobileThrow.expandProviders("deepseek-account", "vendor-b");
  placeMenu(fMobileThrow, log);
  assert.doesNotThrow(() => fMobileThrow.open());
  assert.deepEqual(log, ["search"], "useMobile 抛错降级为 false 后应按桌面端聚焦搜索框");
});

test("26.12.17：DIAG.dom 关闭复位、仅 useDocumentPortal 时 portalAvailable 为 true 及识别 data-document-portal", () => {
  const harness = makeHarness();
  const FakeDocPortal = ({ children }) => harness.React.createElement("div", { "data-document-portal": "" }, children);
  const portalHost = {
    tagName: "DIV",
    getAttribute(name) { return name === "data-document-portal" ? "" : null; },
  };
  const f = navigatorFixture({ useDocumentPortal: () => FakeDocPortal }, harness);
  const log = [];
  placeMenu(f, log, { menuParent: portalHost });

  // 关闭态：虽无 react-dom，但 useDocumentPortal 有效，portalAvailable 应为 true
  f.draw();
  assert.equal(f.window.__DSMN_DIAG__.dom.portalAvailable, true, "无 react-dom 但有有效 useDocumentPortal 时 portalAvailable 必须为 true");
  assert.equal(f.window.__DSMN_DIAG__.dom.mode, "closed");
  assert.equal(f.window.__DSMN_DIAG__.dom.panelAncestorSlot, null);

  // 打开态：识别宿主 data-document-portal 容器
  const opened = f.open();
  const menuRef = findElement(opened, (n) => n.props.className === "dsmn_menu").props.ref;
  assert.ok(menuRef.current !== null);
  assert.equal(f.window.__DSMN_DIAG__.dom.mode, "document-portal");
  assert.equal(f.window.__DSMN_DIAG__.dom.panelAncestorSlot, "div[data-document-portal]");

  // 关闭后：复位 mode="closed" 与 panelAncestorSlot=null，且 placeMenu 清理旧 ref
  f.trigger().props.onClick();
  f.draw();
  assert.equal(f.window.__DSMN_DIAG__.dom.mode, "closed", "关闭菜单后 DIAG.dom.mode 必须复位为 closed");
  assert.equal(f.window.__DSMN_DIAG__.dom.panelAncestorSlot, null, "关闭菜单后 panelAncestorSlot 必须复位为 null");
  assert.equal(menuRef.current, null, "placeMenu 应在菜单关闭时清理旧 menuRef.current");
});

test("26.12.17：CSS anchor 名清洗 React 19 «r0» / React 18 :r0:，无 useId 或清洗为空时按实例递增且无双重前缀", () => {
  const anchorOf = (useIdImpl, sessionId = "session-1") => {
    const harness = makeHarness();
    if (useIdImpl !== undefined) harness.React.useId = useIdImpl;
    const f = navigatorFixture({ sessionId }, harness);
    const tree = f.open();
    const trigger = findElement(tree, (n) => n.props.className === "dsmn_trigger");
    const menu = findElement(tree, (n) => n.props.className === "dsmn_menu");
    assert.equal(menu.props.style["--dsh-model-anchor"], trigger.props.style["--dsh-model-anchor"]);
    return trigger.props.style["--dsh-model-anchor"];
  };

  assert.equal(anchorOf(() => "«r0»"), "--dsmn-r0", "React 19 useId 格式 «r0» 应清洗为 --dsmn-r0");
  assert.equal(anchorOf(() => ":r0:"), "--dsmn-r0", "React 18 useId 格式 :r0: 应清洗为 --dsmn-r0");
  assert.equal(anchorOf(() => "dsmn-r2"), "--dsmn-r2", "已有 dsmn- 前缀不得拼成 --dsmn-dsmn-");

  // 同一 bundle 内的两个实例：无 useId（且 sessionId 含非 ASCII 易冲突）或 useId 清洗为空时必须按实例递增互不冲突
  const harness = makeHarness();
  const { exports, render } = loadBundle(CLIENT, harness);
  const { ctx, registrations } = fakeCtx();
  exports.apply(ctx);
  const faceA = registrations[0].options.inject("会话-1");
  const faceB = registrations[0].options.inject("对话-1");
  const renderPair = () => render(harness.React.createElement(
    "div",
    null,
    registrations[0].component({ ...faceA, t: T, locked: false }),
    registrations[0].component({ ...faceB, t: T, locked: false }),
  ));
  const pair1 = renderPair();
  const triggers1 = collectElements(pair1, (n) => n.props.className === "dsmn_trigger");
  assert.equal(triggers1.length, 2);
  const a1 = triggers1[0].props.style["--dsh-model-anchor"];
  const b1 = triggers1[1].props.style["--dsh-model-anchor"];
  assert.notEqual(a1, b1, "无 useId 且非 ASCII sessionId 的两个实例不得锚点冲突");
  assert.match(a1, /^--dsmn-i\d+$/);
  assert.match(b1, /^--dsmn-i\d+$/);

  // 重渲染时每个实例保持自己的锚点不变
  const pair2 = renderPair();
  const triggers2 = collectElements(pair2, (n) => n.props.className === "dsmn_trigger");
  assert.equal(triggers2[0].props.style["--dsh-model-anchor"], a1);
  assert.equal(triggers2[1].props.style["--dsh-model-anchor"], b1);

  // useId 清洗后为空字符时同样回退到实例递增序号
  const emptyIdHarness = makeHarness();
  emptyIdHarness.React.useId = () => "«»";
  const emptyBundle = loadBundle(CLIENT, emptyIdHarness);
  const emptyCtx = fakeCtx();
  emptyBundle.exports.apply(emptyCtx.ctx);
  const eFaceA = emptyCtx.registrations[0].options.inject("s-a");
  const eFaceB = emptyCtx.registrations[0].options.inject("s-b");
  const ePair = emptyBundle.render(emptyIdHarness.React.createElement(
    "div",
    null,
    emptyCtx.registrations[0].component({ ...eFaceA, t: T, locked: false }),
    emptyCtx.registrations[0].component({ ...eFaceB, t: T, locked: false }),
  ));
  const eTriggers = collectElements(ePair, (n) => n.props.className === "dsmn_trigger");
  assert.notEqual(eTriggers[0].props.style["--dsh-model-anchor"], eTriggers[1].props.style["--dsh-model-anchor"]);
  assert.match(eTriggers[0].props.style["--dsh-model-anchor"], /^--dsmn-i\d+$/);
  assert.match(eTriggers[1].props.style["--dsh-model-anchor"], /^--dsmn-i\d+$/);
});

function makeTagHarness() {
  const harness = makeHarness();
  harness.PrimitivesClient = {
    Tag(props) {
      return harness.React.createElement(
        "span",
        { "data-atom": "Tag", className: props.className, tone: props.tone },
        props.children,
      );
    },
  };
  return harness;
}

function makeBadgedSnapshot() {
  return {
    ...SNAPSHOT,
    current: { provider: "deepseek-account", model: "deepseek-flash" },
    groups: [
      {
        id: "deepseek-account",
        label: "DeepSeek",
        models: [
          {
            id: "deepseek-flash",
            name: "DeepSeek Flash",
            badge: { text: { zh: "限免", en: "Free" }, tone: "info" },
            reasoning: { efforts: [{ id: "low", name: "低" }, { id: "high", name: "高" }], defaultEffort: "low" },
          },
          { id: "deepseek-chat", name: "DeepSeek Chat" },
        ],
      },
      {
        id: "vendor-b",
        label: "Vendor B",
        models: [
          { id: "qwen3-max", name: "Qwen3 Max", badge: { text: "NEW", tone: " success " } },
          { id: "qwen3-en", name: "Qwen3 EN", badge: { text: { zh: "   ", en: "Beta" }, tone: "   " } },
          { id: "qwen3-ja", name: "Qwen3 JA", badge: { text: { ja: "高速" }, tone: "warn" } },
          { id: "qwen3-empty", name: "Qwen3 Empty", badge: { text: "" } },
          { id: "qwen3-blank", name: "Qwen3 Blank", badge: { text: "   " } },
          { id: "qwen3-empty-obj", name: "Qwen3 EmptyObj", badge: { text: {} } },
          { id: "qwen3-null", name: "Qwen3 Null", badge: null },
          { id: "qwen3-str-badge", name: "Qwen3 StrBadge", badge: "invalid" },
          { id: "qwen3-arr-badge", name: "Qwen3 ArrBadge", badge: ["bad"] },
          { id: "qwen3-num-text", name: "Qwen3 NumText", badge: { text: 123 } },
          { id: "qwen3-arr-text", name: "Qwen3 ArrText", badge: { text: ["bad"] } },
        ],
      },
    ],
  };
}

const elementChildren = (node) => (node.children || []).filter((child) => typeof child === "object" && child !== null);
const findModelRowById = (tree, id) => findElement(
  tree,
  (n) => n.props["data-depth"] === "3" && findElement(n, (c) => c.props["data-model-id"] === id) !== null,
);

test("26.12.17：无标签插件时渲染目录内建 model.badge（触发器在前、菜单与模型行在后），无 Tag 回退 span", () => {
  const snapshot = makeBadgedSnapshot();
  const resolveCalls = [];
  const withTag = navigatorFixture(
    { directory: staticDirectory(snapshot) },
    makeTagHarness(),
    {
      resolveText: (text) => {
        resolveCalls.push(text);
        return typeof text === "object" && text !== null ? (text.en ?? text.zh ?? "") : String(text);
      },
    },
  );

  const trig = withTag.trigger();
  assert.equal(trig.props["aria-label"], "triggerAria：DeepSeek Flash，低", "触发器 aria-label 只朗读模型名与思维强度");
  const trigBadged = findElement(trig, (n) => n.props.className === "dsmn_badgedName");
  assert.ok(trigBadged, "触发器应渲染 .dsmn_badgedName");
  const trigParts = elementChildren(trigBadged);
  assert.equal(trigParts.length, 2);
  assert.equal(trigBadged.children[0], trigParts[0], "触发器中 Tag 必须作为首个子元素");
  assert.equal(trigParts[0].props["data-atom"], "Tag");
  assert.equal(trigParts[0].props.className, "dsmn_badge");
  assert.equal(trigParts[0].props.tone, "info");
  assert.equal(textOf(trigParts[0]), "Free", "应通过 ctx.locale.resolveText 解析本地化文案");
  assert.equal(trigParts[1].props.className, "dsmn_badgedNameText");
  assert.equal(textOf(trigParts[1]), "DeepSeek Flash");
  assert.ok(resolveCalls.length >= 1, "必须实际调用 ctx.locale.resolveText");

  const rootCell = findElement(withTag.open(), (n) => n.props["data-cell"] === "model");
  const rootBadged = findElement(rootCell, (n) => n.props.className === "dsmn_badgedName");
  assert.ok(rootBadged, "根层模型 cell 应渲染 .dsmn_badgedName");
  const rootParts = elementChildren(rootBadged);
  assert.equal(rootParts.length, 2);
  assert.equal(rootParts[0].props.className, "dsmn_badgedNameText", "根层模型 cell 中名称在前");
  assert.equal(textOf(rootParts[0]), "DeepSeek Flash");
  assert.equal(rootParts[1].props["data-atom"], "Tag", "根层模型 cell 中 Tag 在后");
  assert.equal(rootParts[1].props.tone, "info");
  assert.equal(textOf(rootParts[1]), "Free");

  const modelsTree = withTag.openModels();
  const flashRow = findModelRowById(modelsTree, "deepseek-flash");
  const rowBadged = findElement(flashRow, (n) => n.props.className === "dsmn_badgedName");
  assert.ok(rowBadged, "模型页行应渲染 .dsmn_badgedName");
  const rowParts = elementChildren(rowBadged);
  assert.equal(rowParts.length, 2);
  assert.equal(rowParts[0].props.className, "dsmn_badgedNameText", "模型行中名称在前");
  assert.equal(textOf(rowParts[0]), "DeepSeek Flash");
  assert.equal(rowParts[1].props["data-atom"], "Tag", "模型行中 Tag 在后");
  assert.equal(rowParts[1].props.tone, "info");
  assert.equal(textOf(rowParts[1]), "Free");

  // 无 badge 的模型保持纯文本，不包 .dsmn_badgedName
  assert.equal(findElement(findModelRowById(modelsTree, "deepseek-chat"), (n) => n.props.className === "dsmn_badgedName"), null);

  // 无 Tag 时退回 <span class="dsmn_badge" data-tone>，tone 经过 trim，非法/空 badge 退回纯文本
  const fallbackFixture = navigatorFixture({ directory: staticDirectory(snapshot) });
  fallbackFixture.expandProviders("vendor-b");
  const fbTrigParts = elementChildren(findElement(fallbackFixture.trigger(), (n) => n.props.className === "dsmn_badgedName"));
  assert.equal(fbTrigParts[0].type, "span");
  assert.equal(fbTrigParts[0].props.className, "dsmn_badge");
  assert.equal(fbTrigParts[0].props["data-tone"], "info");
  assert.equal(textOf(fbTrigParts[0]), "限免");

  const fbModels = fallbackFixture.openModels();
  const trimmedToneBadge = findElement(findModelRowById(fbModels, "qwen3-max"), (n) => n.props.className === "dsmn_badge");
  assert.equal(trimmedToneBadge.props["data-tone"], "success", "badge.tone 应做 trim 后透传");
  assert.equal(textOf(trimmedToneBadge), "NEW");
  const blankToneBadge = findElement(findModelRowById(fbModels, "qwen3-en"), (n) => n.props.className === "dsmn_badge");
  assert.equal(blankToneBadge.props["data-tone"], undefined, "纯空白 badge.tone 应视为 undefined");
  assert.equal(textOf(blankToneBadge), "Beta");

  for (const [id, name] of [
    ["qwen3-empty", "Qwen3 Empty"],
    ["qwen3-blank", "Qwen3 Blank"],
    ["qwen3-empty-obj", "Qwen3 EmptyObj"],
    ["qwen3-null", "Qwen3 Null"],
    ["qwen3-str-badge", "Qwen3 StrBadge"],
    ["qwen3-arr-badge", "Qwen3 ArrBadge"],
    ["qwen3-num-text", "Qwen3 NumText"],
    ["qwen3-arr-text", "Qwen3 ArrText"],
  ]) {
    const row = findModelRowById(fbModels, id);
    assert.ok(row, `应渲染模型行 ${id}`);
    assert.equal(findElement(row, (n) => n.props.className === "dsmn_badgedName"), null, `${id} 非法/空 badge 不得渲染 .dsmn_badgedName`);
    assert.equal(textOf(findElement(row, (n) => n.props.className === "dsmn_label")), name);
  }
});

test("26.12.17：model.badge 多语言解析与 ctx.locale.resolveText 异常/空值回退", () => {
  const snapshot = makeBadgedSnapshot();

  // 1) 无 ctx.locale.resolveText 时 fallbackResolveText 解析 { zh:"   ", en:"Beta" } 与 { ja:"高速" }
  const localOnly = navigatorFixture({ directory: staticDirectory(snapshot) });
  localOnly.expandProviders("vendor-b");
  const localModels = localOnly.openModels();
  assert.equal(textOf(findElement(localOnly.trigger(), (n) => n.props.className === "dsmn_badge")), "限免");
  assert.equal(
    textOf(findElement(findModelRowById(localModels, "qwen3-en"), (n) => n.props.className === "dsmn_badge")),
    "Beta",
    "zh 为纯空白时应回退到非空 en",
  );
  assert.equal(
    textOf(findElement(findModelRowById(localModels, "qwen3-ja"), (n) => n.props.className === "dsmn_badge")),
    "高速",
    "无 zh/en 时应回退到对象中首个非空字符串字段",
  );

  // 2) ctx.locale.resolveText 返回空串/空白/null/undefined/对象/数字/布尔值时一律回退本地解析，不得强转成 "[object Object]" 或丢掉角标
  for (const badReturn of ["", "   ", null, undefined, {}, 123, false]) {
    const f = navigatorFixture(
      { directory: staticDirectory(snapshot) },
      makeHarness(),
      { resolveText: () => badReturn },
    );
    const badge = findElement(f.trigger(), (n) => n.props.className === "dsmn_badge");
    assert.ok(badge, `resolveText 返回 ${JSON.stringify(badReturn)} 时必须回退本地解析保留角标`);
    assert.equal(textOf(badge), "限免", `resolveText 返回 ${JSON.stringify(badReturn)} 时应回退到 "限免"`);
  }

  // 3) ctx.locale.resolveText 抛错时回退本地解析
  const throwingLocale = navigatorFixture(
    { directory: staticDirectory(snapshot) },
    makeHarness(),
    { resolveText: () => { throw new Error("locale resolveText boom"); } },
  );
  assert.equal(textOf(findElement(throwingLocale.trigger(), (n) => n.props.className === "dsmn_badge")), "限免");

  // 4) props.labels.resolveText 本身抛错时 renderDefaultLabel 的 try/catch 回退本地解析
  const throwingProp = navigatorFixture({
    directory: staticDirectory(snapshot),
    labels: {
      slots: null,
      bind: () => (k) => k,
      resolveText: () => { throw new Error("props.labels.resolveText boom"); },
    },
  });
  assert.equal(textOf(findElement(throwingProp.trigger(), (n) => n.props.className === "dsmn_badge")), "限免");
});

test("26.12.17：label 槽位优先于目录内建 model.badge，标签组件崩溃时回退到带 badge 的默认展示", () => {
  const snapshot = makeBadgedSnapshot();
  const seenProps = [];
  const labelHarness = makeTagHarness();
  const CustomLabel = (p) => {
    seenProps.push(p);
    return labelHarness.React.createElement("b", { className: "badge-1017" }, "CUSTOM:" + p.model.name);
  };
  const withCustom = navigatorFixture(
    { directory: staticDirectory(snapshot) },
    labelHarness,
    { labelEntries: [labelEntry(CustomLabel)], resolveText: (t) => t.en ?? t.zh },
  );
  assert.ok(findElement(withCustom.trigger(), (n) => n.props.className === "badge-1017"), "正常 label 槽位组件应优先于内建 badge");
  assert.equal(findElement(withCustom.trigger(), (n) => n.props.className === "dsmn_badgedName"), null);
  assert.deepEqual(plain(seenProps[0].model.badge), { text: { zh: "限免", en: "Free" }, tone: "info" }, "原始 model.badge 应透传给 label 槽位插件");

  const withCrash = navigatorFixture(
    { directory: staticDirectory(snapshot) },
    makeTagHarness(),
    {
      labelEntries: [labelEntry(() => { throw new Error("label crash"); })],
      resolveText: (t) => (typeof t === "object" && t !== null ? (t.en ?? t.zh ?? "") : String(t)),
    },
  );
  const crashTrigParts = elementChildren(findElement(withCrash.trigger(), (n) => n.props.className === "dsmn_badgedName"));
  assert.equal(crashTrigParts[0].props["data-atom"], "Tag", "标签插件崩溃时触发器回退到 Tag 在前");
  assert.equal(textOf(crashTrigParts[0]), "Free");
  assert.equal(textOf(crashTrigParts[1]), "DeepSeek Flash");

  const crashRootParts = elementChildren(
    findElement(findElement(withCrash.open(), (n) => n.props["data-cell"] === "model"), (n) => n.props.className === "dsmn_badgedName"),
  );
  assert.equal(crashRootParts[0].props.className, "dsmn_badgedNameText");
  assert.equal(crashRootParts[1].props["data-atom"], "Tag");

  const crashRowParts = elementChildren(
    findElement(findModelRowById(withCrash.openModels(), "deepseek-flash"), (n) => n.props.className === "dsmn_badgedName"),
  );
  assert.equal(crashRowParts[0].props.className, "dsmn_badgedNameText");
  assert.equal(crashRowParts[1].props["data-atom"], "Tag");
  assert.ok(withCrash.window.__DSMN_DIAG__.label.errors >= 1);
  assert.ok(withCrash.window.__DSMN_DIAG__.label.fallbacks >= 1);
});

const EFFORTS_3 = [
  { id: "off", name: "关闭" },
  { id: "low", name: "低" },
  { id: "high", name: "高" },
];
const EFFORTS_2 = [
  { id: "off", name: "关闭" },
  { id: "high", name: "高" },
];
const effortLabelOf = (node) => textOf(findElement(node, (c) => c.props.className === "dsmn_modelName"));

function makeDeepSeekEffortSnapshot(current = { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "off" }) {
  return {
    current,
    routable: true,
    groups: [
      {
        id: "deepseek-account",
        label: "DeepSeek",
        models: [
          { id: "deepseek-flash", name: "DeepSeek Flash", reasoning: { efforts: EFFORTS_3, defaultEffort: "high" } },
          { id: "deepseek-default-off", name: "DeepSeek DefaultOff", reasoning: { efforts: EFFORTS_2, defaultEffort: "off" } },
          { id: "deepseek-only-high", name: "DeepSeek OnlyHigh", reasoning: { efforts: EFFORTS_2, defaultEffort: "high" } },
          { id: "deepseek-only-off", name: "DeepSeek OnlyOff", reasoning: { efforts: [{ id: "off", name: "关闭" }], defaultEffort: "high" } },
          { id: "deepseek-chat", name: "DeepSeek Chat" },
        ],
      },
      {
        id: "deepseek-official",
        label: "DeepSeek Official",
        models: [
          { id: "deepseek-reasoner", name: "DeepSeek Reasoner", reasoning: { efforts: EFFORTS_3, defaultEffort: "high" } },
        ],
      },
      {
        id: "vendor-b",
        label: "Vendor B",
        models: [
          { id: "qwen3-max", name: "Qwen3 Max", reasoning: { efforts: EFFORTS_3, defaultEffort: "high" } },
          { id: "qwen3-two", name: "Qwen3 Two", reasoning: { efforts: EFFORTS_2, defaultEffort: "high" } },
        ],
      },
    ],
    failures: [],
    status: "ready",
  };
}

test("26.12.17：DeepSeek 路由思维强度页隐藏非默认 off，触发器仍如实显示宿主当前 off；非 DeepSeek 与默认 off 保留", () => {
  // 1) deepseek-account 当前档位是宿主已有 off：触发器与根层仍如实显示「关闭」，思维强度页仅列 ["低", "高"]
  const fAccount = navigatorFixture({ directory: staticDirectory(makeDeepSeekEffortSnapshot()) });
  assert.equal(textOf(findElement(fAccount.trigger(), (n) => n.props.className === "dsmn_triggerEffort")), "关闭", "触发器必须如实显示宿主当前 off");
  const effortCell = findElement(fAccount.open(), (n) => n.props["data-cell"] === "effort");
  assert.equal(textOf(findElement(effortCell, (n) => n.props.className === "dsmn_cellValue")), "关闭", "根层 cell 应如实显示宿主当前 off");
  effortCell.props.onClick();
  const effortTree = fAccount.draw();
  assert.equal(paneOf(effortTree), "effort");
  assert.deepEqual(collectElements(effortTree, (n) => n.props["data-depth"] === "4").map(effortLabelOf), ["低", "高"]);

  // 2) deepseek-official 同样隐藏非默认 off，且触发器如实显示宿主当前 off
  const fOfficial = navigatorFixture({
    directory: staticDirectory(makeDeepSeekEffortSnapshot({ provider: "deepseek-official", model: "deepseek-reasoner", reasoningEffort: "off" })),
  });
  assert.equal(textOf(findElement(fOfficial.trigger(), (n) => n.props.className === "dsmn_triggerEffort")), "关闭");
  findElement(fOfficial.open(), (n) => n.props["data-cell"] === "effort").props.onClick();
  assert.deepEqual(collectElements(fOfficial.draw(), (n) => n.props["data-depth"] === "4").map(effortLabelOf), ["低", "高"]);

  // 3) DeepSeek 模型 defaultEffort === "off" 时保留「关闭」
  const fDefaultOff = navigatorFixture({
    directory: staticDirectory(makeDeepSeekEffortSnapshot({ provider: "deepseek-account", model: "deepseek-chat" })),
  });
  findModelRowById(fDefaultOff.openModels(), "deepseek-default-off").props.onClick();
  const defaultOffTree = fDefaultOff.draw();
  assert.equal(paneOf(defaultOffTree), "effort");
  assert.deepEqual(collectElements(defaultOffTree, (n) => n.props["data-depth"] === "4").map(effortLabelOf), ["关闭", "高"]);

  // 4) 非 DeepSeek 供应商（vendor-b）照常保留 off，记住的 off 照常预选，[off, high] 仍进入思维强度页
  const fVendor = navigatorFixture({
    directory: staticDirectory(makeDeepSeekEffortSnapshot({ provider: "deepseek-account", model: "deepseek-chat" })),
  });
  fVendor.expandProviders("vendor-b");
  fVendor.face.store.patch({ effortByModel: { [JSON.stringify(["vendor-b", "qwen3-max"])]: "off" } });
  findModelRowById(fVendor.openModels(), "qwen3-max").props.onClick();
  const vendorLevels = collectElements(fVendor.draw(), (n) => n.props["data-depth"] === "4");
  assert.deepEqual(vendorLevels.map(effortLabelOf), ["关闭", "低", "高"]);
  assert.equal(vendorLevels.find((n) => effortLabelOf(n) === "关闭").props["aria-checked"], "true");

  const fVendorTwo = navigatorFixture({
    directory: staticDirectory(makeDeepSeekEffortSnapshot({ provider: "deepseek-account", model: "deepseek-chat" })),
  });
  fVendorTwo.expandProviders("vendor-b");
  findModelRowById(fVendorTwo.openModels(), "qwen3-two").props.onClick();
  assert.equal(paneOf(fVendorTwo.draw()), "effort");
  assert.equal(fVendorTwo.selectCalls.length, 0);
});

test("26.12.17：DeepSeek 过滤 off 后的单档/零档交互、过期 effortByModel 回退与提交前校验", () => {
  // 1) 过滤后仅剩 1 档：点击模型直接提交；过滤后 0 档：不显示 › 按钮且作为当前模型时隐藏根层 cell（触发器仍显示「关闭」）
  const fSingle = navigatorFixture({
    directory: staticDirectory(makeDeepSeekEffortSnapshot({ provider: "deepseek-account", model: "deepseek-chat" })),
  });
  const modelsSingle = fSingle.openModels();
  const onlyOffRow = findElement(modelsSingle, (n) => n.props.className === "dsmn_modelRow" && textOf(n).includes("DeepSeek OnlyOff"));
  assert.equal(findElement(onlyOffRow, (n) => n.props["data-action"] === "open-effort"), null);
  findModelRowById(modelsSingle, "deepseek-only-high").props.onClick();
  assert.notEqual(paneOf(fSingle.draw()), "effort");
  assert.deepEqual(plain(fSingle.selectCalls), [{ provider: "deepseek-account", model: "deepseek-only-high" }]);

  const fOnlyOffCurrent = navigatorFixture({
    directory: staticDirectory(makeDeepSeekEffortSnapshot({ provider: "deepseek-account", model: "deepseek-only-off", reasoningEffort: "off" })),
  });
  assert.equal(textOf(findElement(fOnlyOffCurrent.trigger(), (n) => n.props.className === "dsmn_triggerEffort")), "关闭");
  assert.equal(findElement(fOnlyOffCurrent.open(), (n) => n.props["data-cell"] === "effort"), null);

  // 2) effortByModel 记住 DeepSeek 模型的 "off" 时，进入思维强度页预选模型默认档（高）
  const fRemembered = navigatorFixture({
    directory: staticDirectory(makeDeepSeekEffortSnapshot({ provider: "deepseek-account", model: "deepseek-chat" })),
  });
  fRemembered.face.store.patch({ effortByModel: { [JSON.stringify(["deepseek-account", "deepseek-flash"])]: "off" } });
  findModelRowById(fRemembered.openModels(), "deepseek-flash").props.onClick();
  const remLevels = collectElements(fRemembered.draw(), (n) => n.props["data-depth"] === "4");
  assert.deepEqual(remLevels.map(effortLabelOf), ["低", "高"]);
  assert.equal(remLevels.find((n) => effortLabelOf(n) === "高").props["aria-checked"], "true");
  assert.equal(remLevels.find((n) => effortLabelOf(n) === "低").props["aria-checked"], "false");

  // 3) 提交前校验：对 deepseek-account 尝试通过旧按钮提交已被隐藏的非默认 "off"，必须被校验拒绝
  let liveSnapshot = {
    current: { provider: "deepseek-account", model: "deepseek-chat" },
    routable: true,
    groups: [
      {
        id: "deepseek-account",
        label: "DeepSeek",
        models: [
          { id: "deepseek-chat", name: "DeepSeek Chat" },
          { id: "deepseek-dynamic", name: "DeepSeek Dynamic", reasoning: { efforts: EFFORTS_2, defaultEffort: "off" } },
        ],
      },
    ],
    failures: [],
    status: "ready",
  };
  const fCommit = navigatorFixture({ directory: { subscribe: () => () => {}, getSnapshot: () => liveSnapshot } });
  findModelRowById(fCommit.openModels(), "deepseek-dynamic").props.onClick();
  const staleOffButton = findElement(fCommit.draw(), (n) => n.props["data-depth"] === "4" && effortLabelOf(n) === "关闭");
  assert.ok(staleOffButton);
  liveSnapshot = {
    ...liveSnapshot,
    groups: [
      {
        id: "deepseek-account",
        label: "DeepSeek",
        models: [
          { id: "deepseek-chat", name: "DeepSeek Chat" },
          { id: "deepseek-dynamic", name: "DeepSeek Dynamic", reasoning: { efforts: EFFORTS_2, defaultEffort: "high" } },
        ],
      },
    ],
  };
  staleOffButton.props.onClick();
  assert.equal(fCommit.selectCalls.length, 0);
  assert.ok(findElement(fCommit.draw(), (n) => n.props.className === "dsmn_error" && textOf(n) === "effortUnavailable"));
});

test("26.12.17：currentEffortLabel 在畸形 efforts 与空/null reasoningEffort 下安全回退", () => {
  const makeMalformedSnapshot = (reasoningEffort) => ({
    current: { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort },
    routable: true,
    groups: [
      {
        id: "deepseek-account",
        label: "DeepSeek",
        models: [
          {
            id: "deepseek-flash",
            name: "DeepSeek Flash",
            reasoning: {
              efforts: [null, { id: null, name: "bad" }, { id: "off", name: "   " }, { id: "high", name: "高" }],
              defaultEffort: "high",
            },
          },
        ],
      },
    ],
    failures: [],
    status: "ready",
  });

  // 1) reasoningEffort === "off" 且该项 name 为空白：跳过 null / id:null，回退显示 id "off"
  const fBlankName = navigatorFixture({ directory: staticDirectory(makeMalformedSnapshot("off")) });
  assert.equal(
    textOf(findElement(fBlankName.trigger(), (n) => n.props.className === "dsmn_triggerEffort")),
    "off",
    "隐藏档位 name 为纯空白时应回退到 effort.id 而非渲染空白",
  );

  // 2) reasoningEffort === null：不得误匹配 { id: null, name: "bad" }，也不得渲染空档位元素
  const fNullEffort = navigatorFixture({ directory: staticDirectory(makeMalformedSnapshot(null)) });
  assert.equal(
    findElement(fNullEffort.trigger(), (n) => n.props.className === "dsmn_triggerEffort"),
    null,
    "reasoningEffort 为 null 时不得误匹配 id:null 条目或渲染空标签",
  );

  // 3) reasoningEffort === ""：不得把空串兜底为 currentEffortLabel 渲染空 span
  const fEmptyEffort = navigatorFixture({ directory: staticDirectory(makeMalformedSnapshot("")) });
  assert.equal(
    findElement(fEmptyEffort.trigger(), (n) => n.props.className === "dsmn_triggerEffort"),
    null,
    "reasoningEffort 为空串时不得渲染空 .dsmn_triggerEffort",
  );
  assert.equal(fEmptyEffort.trigger().props["aria-label"], "triggerAria：DeepSeek Flash");
});

/* ================================================================== *
 * 26.12.17：统一子槽位桥接（label / options / pane）与详情页交互、键盘、焦点
 * ================================================================== */

test("26.12.17：options 与 pane 子槽位桥接支持 Agent Teams 形态（排序、标准 props、data-plugin、openPane/reportFailure/dismiss）", () => {
  const harness = makeHarness();
  const renderedToasts = [];
  harness.PrimitivesClient = {
    Toast(props) {
      renderedToasts.push(props);
      return harness.React.createElement("div", { "data-atom": "Toast" }, props.text);
    },
  };
  const seenLabelProps = [];
  const seenOptionProps = [];
  const seenPaneProps = [];
  const useProjection = (name) => (name === "agentTeam" ? { enabled: false } : undefined);
  const useSession = (sel) => sel({ subagent: null });

  const LabelComp = (p) => {
    seenLabelProps.push(p);
    return harness.React.createElement("b", { className: "custom-lbl" }, p.model.name);
  };
  const OptionAgentTeam = (p) => {
    seenOptionProps.push(p);
    return harness.React.createElement("button", {
      type: "button",
      role: "menuitem",
      "data-model-menu-pane": "agent-team",
      disabled: p.locked,
      onClick: () => p.openPane({ key: "agent-team", title: p.t("team.title", { who: "Team" }) }),
    }, p.t("team.title", { who: "Team" }) + ":" + (p.useProjection("agentTeam").enabled ? "on" : "off"));
  };
  const OptionEarly = () => harness.React.createElement("button", { type: "button", role: "menuitem", "data-early": "1" }, "Early");
  const TeamPane = (p) => {
    seenPaneProps.push(p);
    return harness.React.createElement("div", { className: "team-pane" },
      harness.React.createElement("button", {
        type: "button",
        role: "switch",
        onClick: () => p.reportFailure("team error"),
      }, p.t("team.toggle")),
      harness.React.createElement("button", {
        type: "button",
        "data-dismiss": "1",
        onClick: () => p.dismiss(),
      }, "Dismiss"),
    );
  };

  const ctxOptions = {
    labelEntries: [{ component: LabelComp, locale: "lbl-ns", module: "@local/label" }],
    optionEntries: [
      { component: OptionAgentTeam, options: { id: "agent-team", order: 20 }, locale: "agent-team", module: "@deepseek-ai/dsh-client-ui-agent-team" },
      { component: OptionEarly, options: { id: "early", order: 5 }, module: "@local/early" },
    ],
    paneEntries: [
      {
        component: TeamPane,
        options: { key: "agent-team" },
        locale: "agent-team",
        module: "@deepseek-ai/dsh-client-ui-agent-team",
        inject: (sessionId) => ({ injectedSession: sessionId }),
      },
    ],
    localeBind: (ns) => (key, params) => `${ns}:${key}${params && params.who ? "(" + params.who + ")" : ""}`,
  };
  const f = navigatorFixture({ useProjection, useSession }, harness, ctxOptions);

  // label 槽位收到 standardProps 且包 data-plugin + data-slot + display:contents
  const triggerTree = f.trigger();
  const labelAnchor = findElement(triggerTree, (n) => n.props["data-slot"] === "conversation.input.model.label");
  assert.ok(labelAnchor, "label 槽位必须包裹 [data-slot=conversation.input.model.label]");
  assert.equal(labelAnchor.type, "span");
  assert.equal(labelAnchor.props["data-plugin"], "@local/label");
  assert.deepEqual(plain(labelAnchor.props.style), { display: "contents" });
  assert.equal(seenLabelProps[0].useSession, useSession, "label 条目必须收到透传的 standardProps.useSession");
  assert.equal(seenLabelProps[0].useProjection, useProjection, "label 条目必须收到透传的 standardProps.useProjection");
  assert.equal(seenLabelProps[0].sessionId, "session-regression");

  // 根菜单渲染 options 槽位，按 order 升序排列并带 data-plugin
  const rootTree = f.open();
  const optionsSlot = findElement(rootTree, (n) => n.props["data-slot"] === "conversation.input.model.options");
  assert.ok(optionsSlot, "根菜单必须渲染 options 子槽位容器");
  assert.deepEqual(plain(optionsSlot.props.style), { display: "contents" });
  const items = collectElements(optionsSlot, (n) => n.props["data-slot-item"] === "");
  assert.equal(items.length, 2);
  assert.equal(items[0].props["data-plugin"], "@local/early", "options 必须按 order 升序排列");
  assert.equal(items[1].props["data-plugin"], "@deepseek-ai/dsh-client-ui-agent-team", "options 项必须带 data-plugin 兼容样式作用域");
  assert.deepEqual(plain(items[1].props.style), { display: "contents" });

  // 验证 options 条目收到 standardProps、t(key, params)、locked、openPane、dismiss、reportFailure
  const optProps = seenOptionProps[0];
  assert.equal(optProps.useSession, useSession);
  assert.equal(optProps.useProjection, useProjection);
  assert.equal(optProps.sessionId, "session-regression");
  assert.equal(optProps.t("team.title", { who: "Team" }), "agent-team:team.title(Team)");
  assert.equal(optProps.locked, false);
  assert.equal(typeof optProps.openPane, "function");
  assert.equal(typeof optProps.dismiss, "function");
  assert.equal(typeof optProps.reportFailure, "function");

  // 点击 openPane 切入 detail 页
  findElement(rootTree, (n) => n.props["data-model-menu-pane"] === "agent-team").props.onClick();
  const detailTree = f.draw();
  const menu = findElement(detailTree, (n) => n.props.className === "dsmn_menu");
  assert.equal(menu.props["data-pane"], "detail");
  assert.equal(menu.props.role, "group");
  assert.equal(menu.props["aria-label"], "agent-team:team.title(Team)");
  assert.equal(menu.props.tabIndex, -1);
  const paneSlot = findElement(detailTree, (n) => n.props["data-slot"] === "conversation.input.model.pane");
  assert.ok(paneSlot, "detail 页必须渲染 [data-slot=conversation.input.model.pane]");
  assert.equal(paneSlot.props["data-plugin"], "@deepseek-ai/dsh-client-ui-agent-team");
  assert.deepEqual(plain(paneSlot.props.style), { display: "contents" });
  assert.equal(seenPaneProps[0].injectedSession, "session-regression");
  assert.equal(seenPaneProps[0].useSession, useSession);
  assert.equal(seenPaneProps[0].useProjection, useProjection);
  assert.equal(seenPaneProps[0].locked, false);
  assert.equal(seenPaneProps[0].t("team.toggle"), "agent-team:team.toggle");

  // 验证 DIAG.childSlots 与 ModelNavigatorDiag.probe 在 detail 打开态的计数
  const diagOpen = f.window.__DSMN_DIAG__.childSlots;
  assert.equal(diagOpen.options.api, true);
  assert.equal(diagOpen.options.count, 2);
  assert.ok(diagOpen.options.renders >= 2);
  assert.equal(diagOpen.options.errors, 0);
  assert.equal(diagOpen.pane.api, true);
  assert.equal(diagOpen.pane.activeKey, "agent-team");
  assert.ok(diagOpen.pane.renders >= 1);
  assert.equal(diagOpen.pane.errors, 0);
  const probed = f.inspectRegistrations[0].query("probe", null, {});
  assert.deepEqual(plain(probed.diag.childSlots), plain(diagOpen), "ModelNavigatorDiag.probe 必须导出完整 childSlots 诊断");
  assert.equal(JSON.parse(JSON.stringify(probed)).diag.childSlots.pane.activeKey, "agent-team");

  // reportFailure 同时触发界面 notice 与官方 Toast
  findElement(detailTree, (n) => n.props.role === "switch").props.onClick();
  const afterFailure = f.draw();
  assert.ok(findElement(afterFailure, (n) => n.props.className === "dsmn_error" && textOf(n).includes("team error")), "reportFailure 应在菜单内显示错误提示");
  assert.ok(findElement(afterFailure, (n) => n.props["data-atom"] === "Toast" && textOf(n) === "team error"), "有 Toast 时 reportFailure 也必须触发 Toast");
  assert.equal(renderedToasts[renderedToasts.length - 1].text, "team error");

  // dismiss 立即关闭并同步将焦点还给触发器
  const focusLog = [];
  findElement(afterFailure, (n) => n.props.className === "dsmn_trigger").props.ref.current = { focus() { focusLog.push("trigger"); } };
  findElement(afterFailure, (n) => n.props["data-dismiss"] === "1").props.onClick();
  assert.deepEqual(focusLog, ["trigger"], "dismiss 必须同步（不经微任务）将焦点还给触发器");
  assert.equal(paneOf(f.draw()), null);
  assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.activeKey, null, "关闭后 pane.activeKey 必须复位为 null");
});

test("26.12.17：detail 页键盘与焦点（自动聚焦菜单容器、Escape/Shift+Tab 返回并聚焦 data-model-menu-pane、Tab 关闭、条目卸载退回 root、detail 页文字可选中）", async () => {
  const harness = makeHarness();
  const paneEntries = [{
    component: () => harness.React.createElement("div", { className: "pane-body" }, "detail prose"),
    options: { key: "team" },
    module: "@deepseek-ai/dsh-client-ui-agent-team",
  }];
  const ctxOptions = {
    optionEntries: [{
      component: (p) => harness.React.createElement("button", {
        type: "button",
        role: "menuitem",
        "data-model-menu-pane": "team",
        onClick: () => p.openPane({ key: "team", title: "Team" }),
      }, "Team"),
      options: { id: "team" },
    }],
    paneEntries,
    paneVersion: 0,
  };
  const f = navigatorFixture({}, harness, ctxOptions);
  const log = [];
  const teamBtn = {
    getAttribute(name) { return name === "data-model-menu-pane" ? "team" : null; },
    disabled: false,
    focus() { log.push("team-btn"); },
  };
  const proseNode = {
    closest() { return null; },
  };
  const buttonNode = {
    closest(sel) { return sel === "button" ? buttonNode : null; },
  };
  const inputNode = {
    closest(sel) { return sel.includes("input") ? inputNode : null; },
  };
  const insideNodes = new Set([proseNode, buttonNode, inputNode]);
  let activeInMenu = false;
  const menuNode = {
    contains(target) {
      if (target === f.document.activeElement) return activeInMenu;
      return insideNodes.has(target);
    },
    focus() { log.push("menu"); },
    querySelectorAll(sel) { return sel.includes("data-model-menu-pane") ? [teamBtn] : [teamBtn]; },
  };
  const triggerNode = { focus() { log.push("trigger"); } };
  f.harness.onCommit = (tree) => {
    const trig = findElement(tree, (n) => n.props.className === "dsmn_trigger");
    if (trig && trig.props.ref) trig.props.ref.current = triggerNode;
    const menu = findElement(tree, (n) => n.props.className === "dsmn_menu");
    if (menu && menu.props.ref) menu.props.ref.current = menuNode;
  };

  // 1) 进入 detail 页且 document.activeElement 不在菜单内时聚焦 popoverRef.current
  let tree = f.open();
  f.document.activeElement = triggerNode;
  activeInMenu = false;
  log.length = 0;
  findElement(tree, (n) => n.props["data-model-menu-pane"] === "team").props.onClick();
  tree = f.draw();
  assert.equal(paneOf(tree), "detail");
  assert.deepEqual(log, ["menu"], "detail 子面板未 autoFocus 时应聚焦菜单容器");

  // 2) detail 页内方向键不被根 onKeyDown 劫持或退回
  for (const arrow of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"]) {
    let prevented = false;
    findElement(tree, (n) => n.props.className === "dsmn_root").props.onKeyDown(
      keyEvent(arrow, menuNode, { preventDefault() { prevented = true; } }),
    );
    assert.equal(prevented, false, `detail 页内 ${arrow} 不得被菜单根 preventDefault`);
    assert.equal(paneOf(f.draw()), "detail", `detail 页内 ${arrow} 不得退回 root`);
  }

  // 3) detail 页 onMouseDown：点非按钮说明文字不 preventDefault，点按钮仍 preventDefault
  let detailProsePrevented = false;
  findElement(tree, (n) => n.props.className === "dsmn_root").props.onMouseDown({
    target: proseNode,
    preventDefault() { detailProsePrevented = true; },
  });
  assert.equal(detailProsePrevented, false, "detail 页点击说明文字不得 preventDefault，保留文字可选中");

  let detailBtnPrevented = false;
  findElement(tree, (n) => n.props.className === "dsmn_root").props.onMouseDown({
    target: buttonNode,
    preventDefault() { detailBtnPrevented = true; },
  });
  assert.equal(detailBtnPrevented, true, "detail 页点击按钮仍应 preventDefault 防止 WebKit 先失焦");

  // 4) Escape 返回 root 并聚焦 [data-model-menu-pane="team"]
  log.length = 0;
  findElement(tree, (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Escape", menuNode));
  tree = f.draw();
  assert.equal(paneOf(tree), "root");
  assert.deepEqual(log, ["team-btn"], "Escape 从 detail 返回应聚焦匹配 data-model-menu-pane 的按钮");

  // 5) 非 detail 页 onMouseDown：点非交互 chrome 时 preventDefault，点 input 时不 preventDefault
  let rootChromePrevented = false;
  findElement(tree, (n) => n.props.className === "dsmn_root").props.onMouseDown({
    target: proseNode,
    preventDefault() { rootChromePrevented = true; },
  });
  assert.equal(rootChromePrevented, true, "非 detail 页点击菜单内非交互 chrome 应 preventDefault 防失焦关闭");

  let rootInputPrevented = false;
  findElement(tree, (n) => n.props.className === "dsmn_root").props.onMouseDown({
    target: inputNode,
    preventDefault() { rootInputPrevented = true; },
  });
  assert.equal(rootInputPrevented, false, "非 detail 页点击 input 等可聚焦控件不得 preventDefault");

  // 6) 若 detail 子面板已把焦点放入菜单内（autoFocus），不得抢回焦点到 menu 容器
  activeInMenu = true;
  f.document.activeElement = { autoFocused: true };
  log.length = 0;
  findElement(tree, (n) => n.props["data-model-menu-pane"] === "team").props.onClick();
  tree = f.draw();
  assert.equal(paneOf(tree), "detail");
  assert.deepEqual(log, [], "activeElement 已在菜单内时不得抢夺焦点");

  // 7) Shift+Tab 返回 root 并恢复焦点
  activeInMenu = false;
  f.document.activeElement = triggerNode;
  log.length = 0;
  findElement(tree, (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Tab", menuNode, { shiftKey: true }));
  tree = f.draw();
  assert.equal(paneOf(tree), "root");
  assert.deepEqual(log, ["team-btn"], "Shift+Tab 从 detail 返回应聚焦匹配按钮");

  // 8) 普通 Tab 关闭菜单并归还焦点到触发器
  findElement(tree, (n) => n.props["data-model-menu-pane"] === "team").props.onClick();
  tree = f.draw();
  log.length = 0;
  findElement(tree, (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Tab", menuNode));
  assert.equal(paneOf(f.draw()), null, "detail 页按普通 Tab 应关闭菜单");
  await flush();
  assert.deepEqual(log, ["trigger"], "detail 页普通 Tab 关闭后应归还焦点到触发器");

  // 9) 打开 detail 页期间对应 pane 注册被卸载并触发 slot 版本更新后自动退回 root
  tree = f.open();
  findElement(tree, (n) => n.props["data-model-menu-pane"] === "team").props.onClick();
  assert.equal(paneOf(f.draw()), "detail");
  log.length = 0;
  paneEntries.length = 0;
  ctxOptions.paneVersion = 1;
  for (const fn of f.labelSubscribers.slice()) fn();
  f.draw();
  tree = f.draw();
  assert.equal(paneOf(tree), "root", "detail 条目卸载后必须自动退回 root");
  assert.deepEqual(log, ["team-btn"], "卸载退回 root 后也应恢复焦点");
});

test("26.12.17：子槽位 entry.inject 的 hooks 与 keyedHooks 自动绑定为 selector hook，且不透传原始键", () => {
  const harness = makeHarness();
  let counterSubscribed = 0;
  const counterSource = {
    value: { count: 7, tag: "a" },
    subscribe() { counterSubscribed += 1; return () => {}; },
    getSnapshot() { return this.value; },
  };
  const keyedSnapshots = new Map([
    ["session-regression", { id: "session-regression", label: "default" }],
    ["other-session", { id: "other-session", label: "other" }],
    ["other-session::status", { state: "active" }],
  ]);
  const itemResolver = (key, member) => {
    if (key === "boom") throw new Error("resolver boom");
    const lookupKey = member === undefined ? key : `${key}::${member}`;
    if (!keyedSnapshots.has(lookupKey)) return undefined;
    return {
      subscribe: () => () => {},
      getSnapshot: () => keyedSnapshots.get(lookupKey),
    };
  };

  const observed = [];
  const HookConsumer = (p) => {
    const raw = p.useCounter();
    const count = p.useCounter((s) => s.count);
    const stableSlice = p.useCounter(
      (s) => ({ count: s.count }),
      (left, right) => left.count === right.count,
    );
    const defaultKeyed = p.useItem((s) => s.id);
    const explicitKeyed = p.useItem("other-session", (s) => s.label);
    const memberKeyed = p.useItem("other-session", "status");
    const absentKeyed = p.useItem("boom", (s) => s);
    observed.push({
      hasRawHooks: "hooks" in p,
      hasRawKeyed: "keyedHooks" in p,
      hasDummy: "useDummy" in p,
      hasBadObs: "useBadObs" in p,
      hasBadKeyed: "useBadKeyed" in p,
      raw,
      count,
      stableSlice,
      defaultKeyed,
      explicitKeyed,
      memberKeyed,
      absentKeyed,
    });
    return harness.React.createElement("button", { type: "button", role: "menuitem" }, String(count));
  };

  const f = navigatorFixture({}, harness, {
    optionEntries: [{
      component: HookConsumer,
      options: { id: "hooks-test", order: 1 },
      inject: () => ({
        plainValue: 42,
        hooks: {
          counter: counterSource,
          dummy() {},
          badObs: { subscribe: "nope" },
        },
        keyedHooks: {
          item: itemResolver,
          badKeyed: { notAFunction: true },
        },
      }),
    }],
  });

  f.open();
  assert.equal(observed.length, 1);
  const first = observed[0];
  assert.equal(first.hasRawHooks, false, "不得透传原始 hooks 键");
  assert.equal(first.hasRawKeyed, false, "不得透传原始 keyedHooks 键");
  assert.equal(first.hasDummy, false, "非 observable 函数成员应安全忽略");
  assert.equal(first.hasBadObs, false, "非 observable 对象成员应安全忽略");
  assert.equal(first.hasBadKeyed, false, "非函数 keyedHooks 成员应安全忽略");
  assert.equal(first.raw.count, 7);
  assert.equal(first.count, 7);
  assert.equal(first.stableSlice.count, 7);
  assert.equal(first.defaultKeyed, "session-regression", "keyedHooks 单参 selector 应默认使用 sessionId");
  assert.equal(first.explicitKeyed, "other", "keyedHooks 应支持 (key, selector)");
  assert.deepEqual(plain(first.memberKeyed), { state: "active" }, "keyedHooks 应支持 (key, member)");
  assert.equal(first.absentKeyed, undefined, "resolver 抛错时应安全退回 undefined");
  assert.ok(counterSubscribed >= 1, "bindObservableHook 必须订阅底层 observable");

  // 修改无关字段 tag：custom equal 返回 true，保持同一对象引用
  counterSource.value = { count: 7, tag: "b" };
  f.draw();
  assert.equal(observed[1].stableSlice, first.stableSlice, "custom equal 判定相等时应复用上次缓存引用");

  // 修改 count 字段：反映新值并更新引用
  counterSource.value = { count: 8, tag: "b" };
  f.draw();
  assert.equal(observed[2].count, 8);
  assert.equal(observed[2].stableSlice.count, 8);
  assert.notEqual(observed[2].stableSlice, first.stableSlice);
});

test("26.12.17：options 与 pane 条目抛错由独立错误边界隔离为 data-slot-error，不影响主菜单与兄弟条目", () => {
  const harness = makeHarness();
  const GoodOption = (p) => harness.React.createElement("div", null,
    harness.React.createElement("button", {
      type: "button", role: "menuitem", "data-good-option": "1",
      onClick: () => p.openPane({ key: "crash-render", title: "Crash Render" }),
    }, "Open Crash Render"),
    harness.React.createElement("button", {
      type: "button", role: "menuitem", "data-open-inject-crash": "1",
      onClick: () => p.openPane({ key: "crash-inject", title: "Crash Inject" }),
    }, "Open Crash Inject"),
  );
  const BadOption = () => { throw new Error("option render boom"); };
  const BadInjectOption = () => harness.React.createElement("button", { type: "button" }, "never");
  const CrashPane = () => { throw new Error("pane render boom"); };
  const InjectCrashPane = () => harness.React.createElement("div", null, "never");

  const f = navigatorFixture({}, harness, {
    optionEntries: [
      { component: GoodOption, options: { id: "good", order: 1 }, module: "@local/good" },
      { component: BadOption, options: { id: "bad-render", order: 2 }, module: "@local/bad-render" },
      {
        component: BadInjectOption,
        options: { id: "bad-inject", order: 3 },
        module: "@local/bad-inject",
        inject: () => { throw new Error("option inject boom"); },
      },
    ],
    paneEntries: [
      { component: CrashPane, options: { key: "crash-render" }, module: "@local/crash-render" },
      {
        component: InjectCrashPane,
        options: { key: "crash-inject" },
        module: "@local/crash-inject",
        inject: () => { throw new Error("pane inject boom"); },
      },
    ],
  });

  // 1) options 渲染抛错与 inject 抛错各自隔离为 data-slot-error，主菜单与兄弟条目照常渲染
  const rootTree = f.open();
  const optionErrors = collectElements(rootTree, (n) => n.props["data-slot-error"] === "conversation.input.model.options");
  assert.equal(optionErrors.length, 2, "options 渲染崩溃与 inject 崩溃均应隔离为 data-slot-error");
  assert.ok(findElement(rootTree, (n) => n.props["data-good-option"] === "1"), "兄弟 options 条目必须照常渲染");
  assert.ok(findElement(rootTree, (n) => n.props["data-cell"] === "model"), "主菜单模型 cell 不受影响");
  assert.ok(findElement(rootTree, (n) => n.props["data-cell"] === "effort"), "主菜单思维强度 cell 不受影响");
  assert.equal(f.window.__DSMN_DIAG__.childSlots.options.errors, 2);

  // 2) pane 渲染抛错隔离为 data-slot-error，且 Escape 仍可返回 root
  findElement(rootTree, (n) => n.props["data-good-option"] === "1").props.onClick();
  const crashPaneTree = f.draw();
  assert.equal(paneOf(crashPaneTree), "detail");
  assert.ok(findElement(crashPaneTree, (n) => n.props["data-slot-error"] === "conversation.input.model.pane"), "pane 渲染抛错应呈现 data-slot-error");
  assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.errors, 1);
  assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.lastError, "pane render boom");
  findElement(crashPaneTree, (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Escape", null));
  const backTree = f.draw();
  assert.equal(paneOf(backTree), "root", "pane 崩溃后按 Escape 仍必须可返回 root");

  // 3) pane 的 entry.inject 抛错同样隔离为 data-slot-error，且 Escape 仍可返回 root
  findElement(backTree, (n) => n.props["data-open-inject-crash"] === "1").props.onClick();
  const injectCrashTree = f.draw();
  assert.equal(paneOf(injectCrashTree), "detail");
  assert.ok(findElement(injectCrashTree, (n) => n.props["data-slot-error"] === "conversation.input.model.pane"), "pane inject 抛错应呈现 data-slot-error");
  assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.errors, 2);
  assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.lastError, "pane inject boom");
  findElement(injectCrashTree, (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Escape", null));
  assert.equal(paneOf(f.draw()), "root", "pane inject 崩溃后按 Escape 仍必须可返回 root");
});

test("26.12.17：根层方向键可遍历插件 options 菜单项，locale revision 变化时子条目拿到新 t 引用与新文案", () => {
  const harness = makeHarness();
  let lang = "zh";
  let localeRev = 0;
  const localeListeners = [];
  const seenT = [];
  // 模拟真实宿主 locale.bind(ns) 返回稳定底层函数，校验桥接层在 revision 变化时仍派发新 t 引用
  const stableTranslators = new Map();
  const OptionBtn = (p) => {
    seenT.push(p.t);
    return harness.React.createElement(
      "button",
      { type: "button", role: "menuitem" },
      p.t("team.greet", { name: "DSH" }),
    );
  };
  const f = navigatorFixture({}, harness, {
    optionEntries: [{ component: OptionBtn, options: { id: "team" }, locale: "agent-team" }],
    localeBind: (ns) => {
      if (!stableTranslators.has(ns)) {
        stableTranslators.set(ns, (key, params) => `${lang}:${ns}:${key}:${params?.name ?? ""}`);
      }
      return stableTranslators.get(ns);
    },
    localeSubscribe: (fn) => {
      localeListeners.push(fn);
      return () => {
        const at = localeListeners.indexOf(fn);
        if (at >= 0) localeListeners.splice(at, 1);
      };
    },
    localeSnapshot: () => ({ revision: localeRev }),
  });

  const tree = f.open();
  const focusLog = [];
  let teamClicked = 0;
  const modelCell = { disabled: false, focus() { focusLog.push("model"); } };
  const effortCell = { disabled: false, focus() { focusLog.push("effort"); } };
  const teamCell = {
    disabled: false,
    focus() { focusLog.push("team"); },
    click() { teamClicked += 1; },
  };
  const menuEl = findElement(tree, (n) => n.props.className === "dsmn_menu");
  menuEl.props.ref.current = {
    querySelectorAll() { return [modelCell, effortCell, teamCell]; },
  };

  // ArrowDown / ArrowUp 穿过模型、思维强度与插件按钮
  const rootEl = findElement(tree, (n) => n.props.className === "dsmn_root");
  rootEl.props.onKeyDown(keyEvent("ArrowDown", effortCell));
  assert.equal(focusLog[focusLog.length - 1], "team", "ArrowDown 应能落到插件注入的 options 按钮");
  rootEl.props.onKeyDown(keyEvent("ArrowUp", teamCell));
  assert.equal(focusLog[focusLog.length - 1], "effort", "ArrowUp 应能从插件按钮返回上一项");

  // ArrowRight 可激活插件按钮
  let rightPrevented = false;
  rootEl.props.onKeyDown(keyEvent("ArrowRight", teamCell, { preventDefault() { rightPrevented = true; } }));
  assert.equal(rightPrevented, true);
  assert.equal(teamClicked, 1, "根层 ArrowRight 应激活聚焦的插件 options 按钮");

  // 无 querySelectorAll 时回退到 itemRefs
  menuEl.props.ref.current = {};
  const fallbackLog = [];
  const itemNodes = attachFocusRefs(tree, fallbackLog);
  assert.equal(itemNodes.length, 2, "根层内置 cell 应为模型与思维强度 2 项");
  rootEl.props.onKeyDown(keyEvent("ArrowDown", itemNodes[0].node));
  assert.equal(fallbackLog[fallbackLog.length - 1], "item-1", "无 querySelectorAll 时应回退 itemRefs 移动焦点");

  // locale revision 变化后子条目收到新函数引用的 t 并渲染带参数的新文案
  assert.ok(textOf(tree).includes("zh:agent-team:team.greet:DSH"));
  assert.equal(localeListeners.length, 1, "ModelNavigator 顶层只应向宿主 locale.subscribe 注册一份订阅");
  lang = "en";
  localeRev = 1;
  for (const fn of localeListeners.slice()) fn();
  const updated = f.draw();
  assert.ok(textOf(updated).includes("en:agent-team:team.greet:DSH"), "locale 切换后应渲染新语言及模板参数文案");
  assert.notEqual(seenT[0], seenT[seenT.length - 1], "locale revision 变化后子条目应拿到新函数引用的 t");
});

test("26.12.17：detail 页 onBlur 契约与返回 root 时缺失/禁用目标按钮的焦点回退", () => {
  const harness = makeHarness();
  const ctxOptions = {
    optionEntries: [{
      component: (p) => harness.React.createElement("button", {
        type: "button",
        role: "menuitem",
        "data-model-menu-pane": "team",
        onClick: () => p.openPane({ key: "team", title: "Team" }),
      }, "Team"),
      options: { id: "team" },
    }],
    paneEntries: [{
      component: () => harness.React.createElement("div", { className: "pane-body" }, "detail prose"),
      options: { key: "team" },
      module: "@deepseek-ai/dsh-client-ui-agent-team",
    }],
  };
  const f = navigatorFixture({}, harness, ctxOptions);
  const log = [];
  const insideMenuNode = { insideMenu: true };
  const insideRootNode = { insideRoot: true };
  const outsideNode = { outside: true };
  let paneButtons = [];
  const rootNode = {
    contains(target) { return target === insideRootNode; },
  };
  const menuNode = {
    contains(target) { return target === insideMenuNode; },
    focus() { log.push("menu"); },
    querySelectorAll(sel) { return sel.includes("data-model-menu-pane") ? paneButtons : []; },
  };
  const triggerNode = { focus() { log.push("trigger"); } };
  f.harness.onCommit = (tree) => {
    const root = findElement(tree, (n) => n.props.className === "dsmn_root");
    if (root && root.props.ref) root.props.ref.current = rootNode;
    const trig = findElement(tree, (n) => n.props.className === "dsmn_trigger");
    if (trig && trig.props.ref) trig.props.ref.current = triggerNode;
    const menu = findElement(tree, (n) => n.props.className === "dsmn_menu");
    if (menu && menu.props.ref) menu.props.ref.current = menuNode;
  };

  // 进入 detail 页
  const openDetail = () => {
    const rootTree = f.open();
    findElement(rootTree, (n) => n.props["data-model-menu-pane"] === "team").props.onClick();
    const detailTree = f.draw();
    assert.equal(paneOf(detailTree), "detail");
    assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.activeKey, "team");
    return detailTree;
  };

  let detailTree = openDetail();

  // 1) detail + onBlur(relatedTarget: null)：不关闭菜单（点击说明文字清焦不误关）
  findElement(detailTree, (n) => n.props.className === "dsmn_root").props.onBlur({ relatedTarget: null });
  detailTree = f.draw();
  assert.equal(paneOf(detailTree), "detail", "detail 页 relatedTarget 为 null 时不得关闭菜单");
  assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.activeKey, "team");

  // 2) detail + onBlur(relatedTarget 在 popoverRef.current 内)：不关闭菜单
  findElement(detailTree, (n) => n.props.className === "dsmn_root").props.onBlur({ relatedTarget: insideMenuNode });
  detailTree = f.draw();
  assert.equal(paneOf(detailTree), "detail", "relatedTarget 仍在菜单内时不得关闭菜单");

  // 3) detail + onBlur(relatedTarget 在 rootRef.current 内)：不关闭菜单
  findElement(detailTree, (n) => n.props.className === "dsmn_root").props.onBlur({ relatedTarget: insideRootNode });
  detailTree = f.draw();
  assert.equal(paneOf(detailTree), "detail", "relatedTarget 仍在 rootRef 内时不得关闭菜单");

  // 4) detail + onBlur(relatedTarget 在菜单与根之外)：正常关闭并复位 pane.activeKey
  findElement(detailTree, (n) => n.props.className === "dsmn_root").props.onBlur({ relatedTarget: outsideNode });
  assert.equal(paneOf(f.draw()), null, "relatedTarget 离开菜单与根容器时必须关闭菜单");
  assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.activeKey, null, "失焦关闭后 pane.activeKey 必须复位为 null");

  // 5) 从 detail 返回 root 时匹配不到 [data-model-menu-pane="team"]：焦点回退到 triggerRef.current
  detailTree = openDetail();
  paneButtons = [{ dataset: { modelMenuPane: "other-pane" }, disabled: false, focus() { log.push("other"); } }];
  log.length = 0;
  findElement(detailTree, (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Escape", menuNode));
  assert.equal(paneOf(f.draw()), "root");
  assert.deepEqual(log, ["trigger"], "匹配不到对应 data-model-menu-pane 按钮时应回退聚焦触发器");

  // 6) 从 detail 返回 root 时匹配到按钮但按钮已禁用：焦点回退到 triggerRef.current
  findElement(f.draw(), (n) => n.props["data-model-menu-pane"] === "team").props.onClick();
  detailTree = f.draw();
  paneButtons = [{ dataset: { modelMenuPane: "team" }, disabled: true, focus() { log.push("disabled-team"); } }];
  log.length = 0;
  findElement(detailTree, (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Escape", menuNode));
  assert.equal(paneOf(f.draw()), "root");
  assert.deepEqual(log, ["trigger"], "匹配的 data-model-menu-pane 按钮被禁用时应回退聚焦触发器");
});

test("26.12.17：locked 与提交中 busy 态透传至 options/pane，props 合并优先级与 entry.inject 按 (entry×sessionId) 缓存", () => {
  // 1) locked: true 与 busy: true（status=selecting / pending）均使 options 与 pane 收到 locked === true
  const harness = makeHarness();
  let liveSnapshot = SNAPSHOT;
  const seenOptionLocked = [];
  const seenPaneLocked = [];
  const fLock = navigatorFixture(
    { directory: { subscribe: () => () => {}, getSnapshot: () => liveSnapshot } },
    harness,
    {
      optionEntries: [{
        component: (p) => {
          seenOptionLocked.push(p.locked);
          return harness.React.createElement("button", {
            type: "button", role: "menuitem", "data-model-menu-pane": "team",
            onClick: () => p.openPane({ key: "team", title: "Team" }),
          }, "Team");
        },
        options: { id: "team" },
      }],
      paneEntries: [{
        component: (p) => {
          seenPaneLocked.push(p.locked);
          return harness.React.createElement("div", { className: "pane-lock" }, String(p.locked));
        },
        options: { key: "team" },
      }],
    },
  );

  // 正常态：options 与 pane 均为 locked === false
  let tree = fLock.open();
  assert.equal(seenOptionLocked.at(-1), false);
  findElement(tree, (n) => n.props["data-model-menu-pane"] === "team").props.onClick();
  fLock.draw();
  assert.equal(seenPaneLocked.at(-1), false);

  // props.locked === true：pane 与 options 均收到 locked === true
  fLock.props.locked = true;
  fLock.draw();
  assert.equal(seenPaneLocked.at(-1), true, "props.locked 为 true 时 pane 必须收到 locked === true");
  findElement(fLock.draw(), (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Escape", null));
  fLock.draw();
  assert.equal(seenOptionLocked.at(-1), true, "props.locked 为 true 时 options 必须收到 locked === true");

  // props.locked === false 但目录处于提交中（status=selecting / pending 非空 -> busy === true）：两者均收到 locked === true
  fLock.props.locked = false;
  liveSnapshot = { ...SNAPSHOT, status: "selecting", pending: { provider: "deepseek-account", model: "deepseek-chat" } };
  fLock.draw();
  assert.equal(seenOptionLocked.at(-1), true, "提交中 busy 为 true 时 options 必须收到 locked === true");
  findElement(fLock.draw(), (n) => n.props["data-model-menu-pane"] === "team").props.onClick();
  fLock.draw();
  assert.equal(seenPaneLocked.at(-1), true, "提交中 busy 为 true 时 pane 必须收到 locked === true");

  // 提交结束后恢复 locked === false
  liveSnapshot = SNAPSHOT;
  fLock.draw();
  assert.equal(seenPaneLocked.at(-1), false, "提交结束后 pane 必须恢复 locked === false");

  // 2) props 合并优先级（standardProps -> t -> entry.inject -> ownerProps）与 entry.inject 按 (entry × sessionId) 缓存
  const mergeHarness = makeHarness();
  const injectCallsByEntry = { plain: [], customT: [] };
  const capturedPlain = [];
  const capturedCustomT = [];
  const injectedT = (key) => "injected-t:" + key;
  const plainEntry = {
    component: (p) => {
      capturedPlain.push(p);
      return mergeHarness.React.createElement("button", { type: "button", role: "menuitem" }, p.t("hello"));
    },
    options: { id: "plain", order: 1 },
    locale: "opt-ns",
    inject: (sid) => {
      injectCallsByEntry.plain.push(sid);
      return {
        shadowedByInject: "from-inject",
        shadowedByOwner: "from-inject",
        locked: "inject-cannot-override-owner",
        dismiss: "inject-cannot-override-owner",
        fromInjectOnly: "inject:" + sid,
      };
    },
  };
  const customTEntry = {
    component: (p) => {
      capturedCustomT.push(p);
      return mergeHarness.React.createElement("button", { type: "button", role: "menuitem" }, p.t("hello"));
    },
    options: { id: "custom-t", order: 2 },
    locale: "opt-ns",
    inject: (sid) => {
      injectCallsByEntry.customT.push(sid);
      return { t: injectedT };
    },
  };

  const fMerge = navigatorFixture(
    {
      fromStdOnly: "std-only",
      shadowedByInject: "from-std",
      shadowedByOwner: "from-std",
      openPane: "std-cannot-override-owner",
    },
    mergeHarness,
    {
      optionEntries: [plainEntry, customTEntry],
      localeBind: (ns) => (key) => `${ns}:${key}`,
    },
  );
  fMerge.open();
  // 同一会话多次重渲染不得重复调用 entry.inject
  fMerge.draw();
  fMerge.draw();
  assert.deepEqual(injectCallsByEntry.plain, ["session-regression"], "同一 (entry × sessionId) 重渲染必须复用 inject 缓存");
  assert.deepEqual(injectCallsByEntry.customT, ["session-regression"]);

  const pPlain = capturedPlain[0];
  assert.equal(pPlain.fromStdOnly, "std-only", "透传 standardProps 独有键");
  assert.equal(pPlain.t("hello"), "opt-ns:hello", "locale 绑定的 t 生效");
  assert.equal(pPlain.shadowedByInject, "from-inject", "entry.inject 应覆盖 standardProps 同名键");
  assert.equal(pPlain.fromInjectOnly, "inject:session-regression");
  assert.equal(pPlain.locked, false, "ownerProps.locked 必须覆盖 entry.inject 同名键");
  assert.equal(typeof pPlain.dismiss, "function", "ownerProps.dismiss 必须覆盖 entry.inject 同名键");
  assert.equal(typeof pPlain.openPane, "function", "ownerProps.openPane 必须覆盖 standardProps 同名键");

  const pCustomT = capturedCustomT[0];
  assert.equal(pCustomT.t, injectedT, "entry.inject 返回的 t 应按优先级覆盖 locale 绑定的 t");

  // 切换 sessionId 后重新调用 entry.inject(newSessionId)，切回旧 sessionId 时继续命中缓存
  fMerge.props.sessionId = "session-other";
  fMerge.draw();
  fMerge.open();
  assert.deepEqual(injectCallsByEntry.plain, ["session-regression", "session-other"], "新 sessionId 必须独立调用 entry.inject");
  assert.equal(capturedPlain.at(-1).fromInjectOnly, "inject:session-other");

  fMerge.props.sessionId = "session-regression";
  fMerge.draw();
  fMerge.open();
  assert.deepEqual(injectCallsByEntry.plain, ["session-regression", "session-other"], "切回已缓存 sessionId 不得重复调用 entry.inject");
  assert.equal(capturedPlain.at(-1).fromInjectOnly, "inject:session-regression");
});

test("26.12.17：label 崩溃回退不落入崩溃插件的 data-plugin 作用域，正常态保留 data-plugin 与 data-slot 锚点", () => {
  const snapshot = makeBadgedSnapshot();

  // 1) 正常态：.dsmn_label 内部包 <span data-plugin="@third-party/label" data-slot="conversation.input.model.label" style={{display:"contents"}}>
  const okHarness = makeTagHarness();
  const GoodLabel = (p) => okHarness.React.createElement("b", { className: "third-party-lbl" }, p.model.name);
  const fOk = navigatorFixture(
    { directory: staticDirectory(snapshot) },
    okHarness,
    { labelEntries: [{ component: GoodLabel, module: "@third-party/label", registrant: "third-party" }] },
  );
  const okTrigLabel = findElement(fOk.trigger(), (n) => n.props.className === "dsmn_label");
  const okAnchor = findElement(okTrigLabel, (n) => n.props["data-slot"] === "conversation.input.model.label");
  assert.ok(okAnchor, "正常态必须保留 data-slot=conversation.input.model.label 锚点");
  assert.equal(okAnchor.props["data-plugin"], "@third-party/label");
  assert.deepEqual(plain(okAnchor.props.style), { display: "contents" });
  assert.ok(findElement(okAnchor, (n) => n.props.className === "third-party-lbl"));

  // 2) 渲染期崩溃回退态：fallbackNode (.dsmn_badgedName) 必须在 dsh-model-navigator 自身作用域内，不得被崩溃插件的 data-plugin 包裹
  const crashFixture = navigatorFixture(
    { directory: staticDirectory(snapshot) },
    makeTagHarness(),
    {
      labelEntries: [{ component: () => { throw new Error("scope hole crash"); }, module: "@crashed/label", registrant: "crashed" }],
      resolveText: (t) => (typeof t === "object" && t !== null ? (t.en ?? t.zh ?? "") : String(t)),
    },
  );
  const crashTrigLabel = findElement(crashFixture.trigger(), (n) => n.props.className === "dsmn_label");
  assert.ok(findElement(crashTrigLabel, (n) => n.props.className === "dsmn_badgedName"), "触发器崩溃回退应渲染内建 .dsmn_badgedName");
  assert.equal(
    findElement(crashTrigLabel, (n) => n.props["data-plugin"] === "@crashed/label"),
    null,
    "触发器崩溃回退的 fallbackNode 不得包在崩溃插件的 data-plugin 作用域内",
  );
  assert.equal(
    findElement(crashTrigLabel, (n) => n.props["data-slot"] === "conversation.input.model.label"),
    null,
    "触发器崩溃回退后不应残留第三方 label 锚点包裹本插件 fallback",
  );

  const crashRootLabel = findElement(
    findElement(crashFixture.open(), (n) => n.props["data-cell"] === "model"),
    (n) => n.props.className === "dsmn_label",
  );
  assert.ok(findElement(crashRootLabel, (n) => n.props.className === "dsmn_badgedName"));
  assert.equal(findElement(crashRootLabel, (n) => n.props["data-plugin"] === "@crashed/label"), null);

  const crashRowLabel = findElement(
    findModelRowById(crashFixture.openModels(), "deepseek-flash"),
    (n) => n.props.className === "dsmn_label",
  );
  assert.ok(findElement(crashRowLabel, (n) => n.props.className === "dsmn_badgedName"));
  assert.equal(findElement(crashRowLabel, (n) => n.props["data-plugin"] === "@crashed/label"), null);
  assert.ok(crashFixture.window.__DSMN_DIAG__.label.errors >= 1);
  assert.ok(crashFixture.window.__DSMN_DIAG__.label.fallbacks >= 1);

  // 3) inject 抛错回退态：同样不得残留崩溃插件的 data-plugin 包裹
  const injectCrashFixture = navigatorFixture(
    { directory: staticDirectory(snapshot) },
    makeTagHarness(),
    {
      labelEntries: [{
        component: GoodLabel,
        module: "@crashed/inject-label",
        registrant: "crashed-inject",
        inject: () => { throw new Error("label inject boom"); },
      }],
      resolveText: (t) => (typeof t === "object" && t !== null ? (t.en ?? t.zh ?? "") : String(t)),
    },
  );
  const injectCrashLabel = findElement(injectCrashFixture.trigger(), (n) => n.props.className === "dsmn_label");
  assert.ok(findElement(injectCrashLabel, (n) => n.props.className === "dsmn_badgedName"));
  assert.equal(findElement(injectCrashLabel, (n) => n.props["data-plugin"] === "@crashed/inject-label"), null);
  assert.equal(injectCrashFixture.window.__DSMN_DIAG__.label.errors, 1);
  assert.ok(injectCrashFixture.window.__DSMN_DIAG__.label.fallbacks >= 1);
});

test("26.12.17：bindObservableHook / bindKeyedObservableHook 支持 React 19 稳定快照、selector bailout、跨 key 隔离缓存与 NaN/-0 语义", () => {
  const harness = makeHarness();
  const counterListeners = [];
  const counterSource = {
    value: { count: 7, tag: "a", num: NaN },
    subscribe(fn) {
      counterListeners.push(fn);
      return () => {
        const at = counterListeners.indexOf(fn);
        if (at >= 0) counterListeners.splice(at, 1);
      };
    },
    getSnapshot() { return this.value; },
  };
  let k1SubCount = 0;
  let k1UnsubCount = 0;
  const k1Source = {
    value: { id: "k1", count: 1 },
    subscribe() {
      k1SubCount += 1;
      return () => { k1UnsubCount += 1; };
    },
    getSnapshot() { return this.value; },
  };
  const k2Source = {
    value: { id: "k2", count: 1 },
    subscribe() { return () => {}; },
    getSnapshot() { return this.value; },
  };
  const resolver = (key) => {
    if (key === "k1") return k1Source;
    if (key === "k2") return k2Source;
    if (key === "boom") throw new Error("resolver boom");
    return undefined;
  };

  let activeKey = "k1";
  const observed = [];
  // 严格访问 a.id / b.id：一旦跨 source 或对着 undefined 误调 equal 就会直接抛 TypeError
  const strictKeyedEqual = (a, b) => a.id === b.id && a.count === b.count;
  const countEqual = (a, b) => a.count === b.count;
  const countSelector = (s) => ({ count: s.count });
  const numSelector = (s) => s.num;

  const Consumer = (p) => {
    // 1) 无 equal 的对象字面量 selector：makeHarness 会连续调用 getSnapshot 两次并校验 Object.is 稳定性
    const inlineObj = p.useCounter((s) => ({ count: s.count }));
    // 2) 带 custom equal 的 selector：验证无关字段变更走 selector bailout
    const bailedSlice = p.useCounter(countSelector, countEqual);
    // 3) 无 equal 的 NaN / -0 边界校验
    const numVal = p.useCounter(numSelector);
    // 4) keyed hook 动态切换 key（k1 -> k2 -> missing -> boom -> k1）搭配严格 equal
    const keyedVal = p.useItem(activeKey, (s) => s, strictKeyedEqual);
    observed.push({ inlineObj, bailedSlice, numVal, keyedVal });
    return harness.React.createElement("button", { type: "button", role: "menuitem" }, String(inlineObj.count));
  };

  const f = navigatorFixture({}, harness, {
    optionEntries: [{
      component: Consumer,
      options: { id: "selector-semantics", order: 1 },
      inject: () => ({
        hooks: { counter: counterSource },
        keyedHooks: { item: resolver },
      }),
    }],
  });

  // 首次渲染：对象字面量 selector 通过双读 Object.is 校验不抛错
  assert.doesNotThrow(() => f.open());
  assert.equal(observed[0].inlineObj.count, 7);
  assert.equal(observed[0].bailedSlice.count, 7);
  assert.ok(Number.isNaN(observed[0].numVal));
  assert.equal(observed[0].keyedVal.id, "k1");
  assert.equal(k1SubCount, 1);
  assert.equal(k1UnsubCount, 0);

  // 无关重渲染（key 仍是 k1）：不重复退订/重订 k1Source
  f.draw();
  assert.equal(k1SubCount, 1, "无关重渲染不得重复订阅同一 keyed source");
  assert.equal(k1UnsubCount, 0, "无关重渲染不得退订同一 keyed source");

  // 仅改动无关字段 tag（count 仍为 7，num 仍为 NaN）：通知订阅者后，bailedSlice 与 numVal 触发 bailout
  const bailoutsBefore = harness.storeBailouts;
  const updatesBefore = harness.storeUpdates;
  counterSource.value = { count: 7, tag: "b", num: NaN };
  for (const fn of counterListeners.slice()) fn();
  // counterListeners 有 3 个订阅（inlineObj 更新、bailedSlice bailout、numVal NaN===NaN bailout）
  assert.equal(harness.storeBailouts - bailoutsBefore, 2, "custom equal 命中与 Object.is(NaN, NaN) 均必须走 selector bailout");
  assert.equal(harness.storeUpdates - updatesBefore, 1, "仅无 equal 的对象字面量 selector 触发更新");
  f.draw();
  assert.equal(observed.at(-1).bailedSlice, observed[0].bailedSlice, "重渲染后 custom equal 仍复用已提交引用");

  // -0 -> +0：Object.is(-0, +0) === false，必须识别为变更
  counterSource.value = { count: 7, tag: "b", num: -0 };
  f.draw();
  assert.ok(Object.is(observed.at(-1).numVal, -0));
  const negZeroUpdatesBefore = harness.storeUpdates;
  counterSource.value = { count: 7, tag: "b", num: +0 };
  for (const fn of counterListeners.slice()) fn();
  assert.ok(harness.storeUpdates > negZeroUpdatesBefore, "-0 到 +0 必须被 Object.is 识别为变更");
  f.draw();
  assert.ok(Object.is(observed.at(-1).numVal, +0));

  // 修改 count：bailedSlice 必须更新并产生新引用
  counterSource.value = { count: 8, tag: "b", num: +0 };
  f.draw();
  assert.equal(observed.at(-1).bailedSlice.count, 8);
  assert.notEqual(observed.at(-1).bailedSlice, observed[0].bailedSlice);

  // keyed hook 动态切换 key：k1 -> k2（count 相同但 source 不同，丢弃 k1 缓存不返回陈旧 k1）
  activeKey = "k2";
  assert.doesNotThrow(() => f.draw());
  assert.equal(observed.at(-1).keyedVal.id, "k2", "切换 key 后必须立刻读取新 source，不得陈旧命中 k1");

  // keyed hook 切到缺失 key（落入 ABSENT_OBSERVABLE）：不得拿旧对象与 undefined 调用 strictKeyedEqual 抛 TypeError
  activeKey = "missing";
  assert.doesNotThrow(() => f.draw());
  assert.equal(observed.at(-1).keyedVal, undefined);

  // keyed hook 切到抛错 key：同样安全返回 undefined
  activeKey = "boom";
  assert.doesNotThrow(() => f.draw());
  assert.equal(observed.at(-1).keyedVal, undefined);

  // keyed hook 切回有效 k1：不得拿旧 undefined 与新对象调用 strictKeyedEqual 抛 TypeError
  activeKey = "k1";
  assert.doesNotThrow(() => f.draw());
  assert.equal(observed.at(-1).keyedVal.id, "k1");
});

test("26.12.17：无关兄弟插件增删不卸载健康插件或重演已崩溃兄弟，且异常 version/revision(NaN) 安全降级", () => {
  const harness = makeHarness();
  let optionMounts = 0;
  let paneMounts = 0;
  let badOptionRenders = 0;

  const StatefulOption = (p) => {
    const [count, setCount] = harness.React.useState(0);
    harness.React.useEffect(() => { optionMounts += 1; }, []);
    return harness.React.createElement("div", null,
      harness.React.createElement("button", {
        type: "button",
        role: "menuitem",
        "data-inc-opt": "1",
        onClick: () => setCount((c) => c + 1),
      }, "opt-count:" + count),
      harness.React.createElement("button", {
        type: "button",
        role: "menuitem",
        "data-open-stateful-pane": "1",
        onClick: () => p.openPane({ key: "stateful", title: "Stateful Pane" }),
      }, "Open Stateful"),
    );
  };
  const BadOption = () => {
    badOptionRenders += 1;
    throw new Error("sibling crash once");
  };
  const EarlySibling = () => harness.React.createElement("button", { type: "button", role: "menuitem" }, "Early");
  const StatefulPane = () => {
    const [flag, setFlag] = harness.React.useState(false);
    harness.React.useEffect(() => { paneMounts += 1; }, []);
    return harness.React.createElement("button", {
      type: "button",
      "data-toggle-pane-flag": "1",
      onClick: () => setFlag(true),
    }, "pane-flag:" + String(flag));
  };

  const statefulOptionEntry = { component: StatefulOption, options: { id: "stateful", order: 10 }, module: "@local/stateful" };
  const badOptionEntry = { component: BadOption, options: { id: "bad", order: 20 }, module: "@local/bad" };
  const earlyOptionEntry = { component: EarlySibling, options: { id: "early", order: 1 }, module: "@local/early" };
  const statefulPaneEntry = { component: StatefulPane, options: { key: "stateful" }, module: "@local/stateful" };
  const siblingPaneEntry = { component: () => harness.React.createElement("div", null, "other"), options: { key: "other" }, module: "@local/other" };

  const ctxOptions = {
    optionEntries: [statefulOptionEntry, badOptionEntry],
    optionVersion: 0,
    paneEntries: [statefulPaneEntry],
    paneVersion: 0,
  };
  const f = navigatorFixture({}, harness, ctxOptions);

  // 1) 初次打开：将 StatefulOption 内部状态改到 2，并确认 BadOption 只报错 1 次
  let tree = f.open();
  findElement(tree, (n) => n.props["data-inc-opt"] === "1").props.onClick();
  tree = f.draw();
  findElement(tree, (n) => n.props["data-inc-opt"] === "1").props.onClick();
  tree = f.draw();
  assert.ok(textOf(tree).includes("opt-count:2"));
  assert.equal(optionMounts, 1);
  assert.equal(badOptionRenders, 1);
  assert.equal(f.window.__DSMN_DIAG__.childSlots.options.errors, 1);

  // 2) 在前面插入兄弟条目并递增 optionVersion：健康插件不卸载、内部状态保持 2，已崩溃兄弟不重复抛错
  ctxOptions.optionEntries.unshift(earlyOptionEntry);
  ctxOptions.optionVersion = 1;
  for (const fn of (f.slotSubscribers.get("conversation.input.model.options") || []).slice()) fn();
  tree = f.draw();
  assert.ok(textOf(tree).includes("Early"));
  assert.ok(textOf(tree).includes("opt-count:2"), "无关兄弟注册导致 optionVersion 递增时健康 options 插件不得重置状态");
  assert.equal(optionMounts, 1, "健康 options 插件不得重新挂载");
  assert.equal(badOptionRenders, 1, "已崩溃兄弟不得在 optionVersion 变化时重演崩溃");
  assert.equal(f.window.__DSMN_DIAG__.childSlots.options.errors, 1);

  // 3) 移除兄弟条目并再次递增 optionVersion：状态与崩溃计数依然稳定
  ctxOptions.optionEntries.shift();
  ctxOptions.optionVersion = 2;
  for (const fn of (f.slotSubscribers.get("conversation.input.model.options") || []).slice()) fn();
  tree = f.draw();
  assert.ok(textOf(tree).includes("opt-count:2"));
  assert.equal(optionMounts, 1);
  assert.equal(f.window.__DSMN_DIAG__.childSlots.options.errors, 1);

  // 4) 进入 detail 页并修改 StatefulPane 内部状态，再增删无关 pane 兄弟：detail 页状态与挂载保持不变
  findElement(tree, (n) => n.props["data-open-stateful-pane"] === "1").props.onClick();
  tree = f.draw();
  assert.equal(paneOf(tree), "detail");
  findElement(tree, (n) => n.props["data-toggle-pane-flag"] === "1").props.onClick();
  tree = f.draw();
  assert.ok(textOf(tree).includes("pane-flag:true"));
  assert.equal(paneMounts, 1);

  ctxOptions.paneEntries.push(siblingPaneEntry);
  ctxOptions.paneVersion = 1;
  for (const fn of (f.slotSubscribers.get("conversation.input.model.pane") || []).slice()) fn();
  tree = f.draw();
  assert.ok(textOf(tree).includes("pane-flag:true"), "无关 pane 兄弟增删不得重置当前 detail 页状态");
  assert.equal(paneMounts, 1, "当前 detail 页不得重新挂载");

  // 5) 异常 NaN revision / NaN version / 抛错 subscribeLocale 安全降级（仍满足 Object.is 稳定性）
  const badMetaHarness = makeHarness();
  const fBadMeta = navigatorFixture({}, badMetaHarness, {
    optionEntries: [{ component: EarlySibling, options: { id: "e" } }],
    optionVersion: NaN,
    localeSubscribe: () => { throw new Error("locale sub boom"); },
    localeSnapshot: () => ({ revision: NaN }),
  });
  assert.doesNotThrow(() => fBadMeta.open());
});

test("26.12.17：同 sessionId 更换新 binding 时刷新 entry.inject 与错误边界；无 binding 时 byId 缓存按上限淘汰", () => {
  // 1) 同 sessionId 更换新 binding 对象：重新调用 entry.inject 且重置崩溃错误边界
  const harness = makeHarness();
  let currentBinding = { gen: 1 };
  let shouldFailInject = true;
  let shouldCrashRender = false;
  let injectCount = 0;

  const DynamicOption = (p) => {
    if (shouldCrashRender) throw new Error("binding-2 render crash");
    return harness.React.createElement("button", { type: "button", role: "menuitem", "data-gen": String(p.gen) }, "gen-" + p.gen);
  };
  const optEntry = {
    component: DynamicOption,
    options: { id: "rebind-opt", order: 1 },
    inject: (sid) => {
      injectCount += 1;
      if (shouldFailInject) throw new Error("binding-1 inject fail");
      return { gen: currentBinding.gen, sid };
    },
  };
  const fBind = navigatorFixture({}, harness, {
    optionEntries: [optEntry],
    sessionBinding: () => currentBinding,
  });

  // binding 1：inject 失败，渲染错误占位
  let tree = fBind.open();
  assert.equal(injectCount, 1);
  assert.ok(findElement(tree, (n) => n.props["data-slot-error"] === "conversation.input.model.options"));

  // 同一 binding 重渲染：命中 WeakMap 缓存，不重复调 inject
  fBind.draw();
  assert.equal(injectCount, 1);

  // 同一 sessionId 换新 binding 2（inject 成功，但组件渲染崩溃）
  currentBinding = { gen: 2 };
  shouldFailInject = false;
  shouldCrashRender = true;
  tree = fBind.draw();
  assert.equal(injectCount, 2, "同 sessionId 更换新 binding 必须重新调用 entry.inject");
  assert.ok(findElement(tree, (n) => n.props["data-slot-error"] === "conversation.input.model.options"));

  // 同一 sessionId 换新 binding 3（inject 与渲染均恢复健康）：错误边界随 sessionScopeKey 重置并恢复正常渲染
  currentBinding = { gen: 3 };
  shouldCrashRender = false;
  tree = fBind.draw();
  assert.equal(injectCount, 3, "再次更换 binding 必须重新调用 entry.inject");
  assert.equal(findElement(tree, (n) => n.props["data-slot-error"] === "conversation.input.model.options"), null, "新 binding 必须重置旧崩溃边界");
  assert.ok(findElement(tree, (n) => n.props["data-gen"] === "3"), "新 binding 下健康组件必须正常渲染");

  // 2) 无 binding 时 byId 按 32 条上限 FIFO 淘汰，防止无界内存泄漏
  const noBindHarness = makeHarness();
  const seenSessions = [];
  const capEntry = {
    component: (p) => noBindHarness.React.createElement("button", { type: "button", role: "menuitem" }, p.sid),
    options: { id: "cap-opt", order: 1 },
    inject: (sid) => {
      seenSessions.push(sid);
      return { sid };
    },
  };
  const fCap = navigatorFixture({}, noBindHarness, { optionEntries: [capEntry] });
  fCap.open(); // session-regression (#1)
  for (let i = 0; i < 34; i += 1) {
    fCap.props.sessionId = "cap-s-" + i;
    fCap.draw();
    fCap.open();
  }
  const totalAfterFill = seenSessions.length;
  assert.equal(totalAfterFill, 35);

  // 最近访问的 cap-s-33 仍在 32 条上限缓存中 -> 不重复调用 inject
  fCap.props.sessionId = "cap-s-33";
  fCap.draw();
  fCap.open();
  assert.equal(seenSessions.length, totalAfterFill, "上限内最近会话应命中 byId 缓存");

  // 最早的 session-regression 已被 32 条 FIFO 上限淘汰 -> 重新调用 inject
  fCap.props.sessionId = "session-regression";
  fCap.draw();
  fCap.open();
  assert.equal(seenSessions.length, totalAfterFill + 1, "超过 32 条上限的最旧会话必须已被淘汰并重新 inject");
});

test("26.12.17：子槽位 props 复制过滤 __proto__/constructor/prototype 危险键，并安全隔离 throwing getter", () => {
  const harness = makeHarness();
  const seenOptionProps = [];
  const seenLabelProps = [];
  const SafeOpt = (p) => {
    seenOptionProps.push(p);
    return harness.React.createElement("button", { type: "button", role: "menuitem" }, p.safeProp);
  };
  const SafeLabel = (p) => {
    seenLabelProps.push(p);
    return harness.React.createElement("span", { className: "safe-lbl" }, p.model.name);
  };
  const GetterCrashOpt = () => harness.React.createElement("button", { type: "button" }, "never");

  const makeDangerousObj = (extra) => {
    const obj = { ...extra };
    Object.defineProperty(obj, "__proto__", {
      enumerable: true,
      configurable: true,
      get() { throw new Error("proto getter must never be read"); },
    });
    Object.defineProperty(obj, "constructor", { enumerable: true, value: { polluted: true } });
    Object.defineProperty(obj, "prototype", { enumerable: true, value: { polluted: true } });
    return obj;
  };

  const rawModel = makeDangerousObj({ id: "deepseek-flash", name: "DeepSeek Flash" });
  const snapWithDangerousRaw = {
    ...SNAPSHOT,
    groups: [{ id: "deepseek-account", label: "DeepSeek", models: [rawModel] }],
  };

  const f = navigatorFixture(
    {
      directory: staticDirectory(snapWithDangerousRaw),
      safeStd: "std-ok",
    },
    harness,
    {
      labelEntries: [{ component: SafeLabel, module: "@local/lbl" }],
      optionEntries: [
        {
          component: SafeOpt,
          options: { id: "safe", order: 1 },
          inject: () => makeDangerousObj({ safeProp: "inject-ok" }),
        },
        {
          component: GetterCrashOpt,
          options: { id: "bad-getter", order: 2 },
          inject: () => {
            const obj = {};
            Object.defineProperty(obj, "exploding", {
              enumerable: true,
              get() { throw new Error("getter boom"); },
            });
            return obj;
          },
        },
      ],
    },
  );
  // 在传给 ComposerEntry 的 props 上挂自有数据属性 "__proto__" / "constructor" / "prototype"：
  // React.createElement 的对象展开会按自有数据属性原样传递它们，若 collectStandardProps 未过滤则直接改写原型链！
  Object.defineProperty(f.props, "__proto__", {
    enumerable: true,
    configurable: true,
    value: { polluted: true },
  });
  Object.defineProperty(f.props, "constructor", { enumerable: true, value: { polluted: true } });
  Object.defineProperty(f.props, "prototype", { enumerable: true, value: { polluted: true } });

  const tree = f.open();
  const vmObjectProto = Object.getPrototypeOf(f.window.__DSMN_DIAG__);
  assert.equal(Object.prototype.polluted, undefined, "不得污染宿主 Object.prototype");
  assert.equal(vmObjectProto.polluted, undefined, "不得污染 vm Object.prototype");
  assert.equal(seenOptionProps.length, 1);
  const optP = seenOptionProps[0];
  assert.equal(optP.polluted, undefined, "不得因 __proto__ 改写合并 props 的原型链");
  assert.equal(optP.safeProp, "inject-ok");
  assert.equal(optP.safeStd, "std-ok");
  assert.equal(Object.getPrototypeOf(optP), Object.prototype, "React.createElement 拷贝后的 props 应保持正常 Object.prototype");
  assert.equal(Object.prototype.hasOwnProperty.call(optP, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(optP, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(optP, "prototype"), false);

  assert.ok(seenLabelProps.length >= 1);
  const lblModel = seenLabelProps[0].model;
  assert.equal(lblModel.polluted, undefined);
  assert.equal(Object.getPrototypeOf(lblModel), vmObjectProto, "复制的 model 对象应保持原始 Object.prototype");
  assert.equal(Object.prototype.hasOwnProperty.call(lblModel, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(lblModel, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(lblModel, "prototype"), false);

  // 普通键上的 throwing getter 必须由 entryFaceOf 捕获并隔离为 data-slot-error
  assert.ok(findElement(tree, (n) => n.props["data-slot-error"] === "conversation.input.model.options"));
  assert.equal(f.window.__DSMN_DIAG__.childSlots.options.errors, 1);
  assert.equal(f.window.__DSMN_DIAG__.childSlots.options.lastError, "getter boom");
});

test("26.12.17：openPane 非法/不存在入参安全无崩溃，含特殊字符的 detailPane.key 可正常恢复焦点", () => {
  const harness = makeHarness();
  const specialKey = 'team/"a\'[b]\\c';
  let capturedOpenPane = null;
  const f = navigatorFixture({}, harness, {
    optionEntries: [{
      component: (p) => {
        capturedOpenPane = p.openPane;
        return harness.React.createElement("button", {
          type: "button",
          role: "menuitem",
          "data-model-menu-pane": specialKey,
          onClick: () => p.openPane({ key: specialKey, title: "Special Pane" }),
        }, "Special");
      },
      options: { id: "special" },
    }],
    paneEntries: [{
      component: () => harness.React.createElement("div", { className: "special-pane" }, "Special Body"),
      options: { key: specialKey },
      module: "@local/special",
    }],
  });

  const log = [];
  const specialBtn = {
    getAttribute(name) { return name === "data-model-menu-pane" ? specialKey : null; },
    disabled: false,
    focus() { log.push("special-btn"); },
  };
  const triggerNode = { focus() { log.push("trigger"); } };
  const menuNode = {
    contains: () => false,
    focus() { log.push("menu"); },
    querySelectorAll(sel) {
      assert.equal(sel, "[data-model-menu-pane]", "焦点恢复不得把 key 拼进 CSS 选择器以免特殊字符抛 SyntaxError");
      return [specialBtn];
    },
  };
  f.harness.onCommit = (tree) => {
    const trig = findElement(tree, (n) => n.props.className === "dsmn_trigger");
    if (trig && trig.props.ref) trig.props.ref.current = triggerNode;
    const menu = findElement(tree, (n) => n.props.className === "dsmn_menu");
    if (menu && menu.props.ref) menu.props.ref.current = menuNode;
  };

  let tree = f.open();
  assert.equal(typeof capturedOpenPane, "function");

  // 1) openPane 非法入参：静默忽略，停留在 root
  for (const invalid of [null, undefined, {}, { key: "" }, { key: 123 }]) {
    assert.doesNotThrow(() => capturedOpenPane(invalid));
    assert.equal(paneOf(f.draw()), "root");
  }

  // 2) openPane 指向不存在的 pane key：安全无崩溃，自动退回 root
  assert.doesNotThrow(() => capturedOpenPane({ key: "non-existent", title: "Ghost" }));
  f.draw();
  tree = f.draw();
  assert.equal(paneOf(tree), "root", "不存在的 pane key 必须安全退回 root");

  // 3) 含 '"[]\ 特殊字符的 detailPane.key 正常进入并按 Escape 精确恢复焦点到对应按钮
  log.length = 0;
  capturedOpenPane({ key: specialKey, title: "Special Pane" });
  tree = f.draw();
  assert.equal(paneOf(tree), "detail");
  assert.equal(f.window.__DSMN_DIAG__.childSlots.pane.activeKey, specialKey);
  log.length = 0;
  findElement(tree, (n) => n.props.className === "dsmn_root").props.onKeyDown(keyEvent("Escape", menuNode));
  tree = f.draw();
  assert.equal(paneOf(tree), "root");
  assert.deepEqual(log, ["special-btn"], "含特殊字符的 detailPane.key 必须精确恢复焦点到对应按钮");
});
