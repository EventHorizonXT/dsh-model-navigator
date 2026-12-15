/** Verify replacement against the installed host's actual slot and directory implementations.
 * node tools/verify-host.mjs /absolute/path/to/node_modules [/absolute/path/to/dsh-client-ui-slots]
 * Host 0.3.0-rc.2 ships @deepseek-ai/dsh-client-ui-slots/lib/client.js in node_modules
 * (lib/index.js is the empty Host stub); pass an optional second argument to override the
 * @deepseek-ai/dsh-client-ui-slots package directory (e.g. for hosts that bundle SlotCore).
 * Runs in an isolated VM, with simulated transport; does not contact or change the running app.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL, fileURLToPath } from 'node:url';
const moduleRoot = process.argv[2];
if (!moduleRoot || !path.isAbsolute(moduleRoot)) throw Error('Pass an absolute host node_modules directory.');
const hostVersion = JSON.parse(fs.readFileSync(path.join(moduleRoot, '@deepseek-ai/dsh-client-ui-model-selection/package.json'), 'utf8')).version;
const slotsRoot = process.argv[3] ?? path.join(moduleRoot, '@deepseek-ai/dsh-client-ui-slots');
const slotsPkgFile = path.join(slotsRoot, 'package.json');
const slotsClientFile = path.join(slotsRoot, 'lib/client.js');
const slotsIndexFile = path.join(slotsRoot, 'lib/index.js');
if (!path.isAbsolute(slotsRoot) || !fs.existsSync(slotsPkgFile) || (!fs.existsSync(slotsClientFile) && !fs.existsSync(slotsIndexFile))) {
  throw Error(`SlotCore not found at ${slotsRoot}. Pass the @deepseek-ai/dsh-client-ui-slots@${hostVersion} package directory as the second argument.`);
}
const slotsVersion = JSON.parse(fs.readFileSync(slotsPkgFile, 'utf8')).version;
if (slotsVersion !== hostVersion) throw Error(`SlotCore ${slotsVersion} does not match host ${hostVersion}.`);
const cordis = await import(pathToFileURL(path.join(moduleRoot, '@deepseek-ai/cordis/lib/index.js')));
// The shipped snapshot module references bundler-only zustand/immer packages.
// Simulate this boundary explicitly; SlotCore and ModelDirectory remain real host code.
const createdStores = [];
const storeModule = { createSnapshotStore(initial) {
  let state = initial;
  const listeners = new Set();
  const store = {
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    set: next => { state = next; for (const fn of Array.from(listeners)) fn(); },
    update: fn => { const next = { ...state }; fn(next); store.set(next); },
    listenerCount: () => listeners.size,
  };
  createdStores.push(store);
  return store;
} };
const here = path.dirname(fileURLToPath(import.meta.url));
const cleanups = [];
const noop = () => {};
const document = {
  head: { appendChild: noop },
  querySelector: () => null,
  createElement: () => ({ dataset: {}, setAttribute: noop, remove: noop }),
};
class MissingModuleFactoryError extends Error {
  constructor(file) {
    super(`Module ${file} did not register a __ModuleLoader__ factory.`);
  }
}
function toPlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Array.from(value, toPlain);
  const plain = {};
  for (const [key, item] of Object.entries(value)) plain[key] = toPlain(item);
  return plain;
}
function loadModule(file, require) {
  let registration;
  const sandbox = {
    window: { __ModuleLoader__: { load: value => { registration = value; } } },
    document,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  if (!registration || typeof registration.factory !== 'function') {
    throw new MissingModuleFactoryError(file);
  }
  return { registration, exports: registration.factory(require) };
}
function load(file, require) {
  return loadModule(file, require).exports;
}
const React = { createElement: (type, props) => ({ type, props }) };
const modules = {
  react: React, 'react-dom': {}, 'react/jsx-runtime': {},
  '@deepseek-ai/dsh-client-ui-primitives': {},
  '@deepseek-ai/dsh-client-ui-primitives/client': {},
  '@deepseek-ai/cordis': cordis,
  '@deepseek-ai/dsh-client-store': storeModule,
};
const requireHostModule = name => {
  if (!(name in modules)) throw Error('Unexpected host import: ' + name);
  return modules[name];
};
let SlotCore;
const slotCandidates = [];
if (fs.existsSync(slotsClientFile)) {
  try {
    const loadedSlots = load(slotsClientFile, requireHostModule);
    if (typeof loadedSlots?.SlotCore === 'function') {
      SlotCore = loadedSlots.SlotCore;
    } else {
      slotCandidates.push(`${slotsClientFile} (no SlotCore function export)`);
    }
  } catch (error) {
    if (error instanceof MissingModuleFactoryError && fs.existsSync(slotsIndexFile)) {
      slotCandidates.push(`${slotsClientFile} (${error.message})`);
    } else {
      throw error;
    }
  }
} else {
  slotCandidates.push(`${slotsClientFile} (missing)`);
}
if (typeof SlotCore !== 'function') {
  if (fs.existsSync(slotsIndexFile)) {
    const fallbackSlots = await import(pathToFileURL(slotsIndexFile));
    if (typeof fallbackSlots?.SlotCore === 'function') {
      SlotCore = fallbackSlots.SlotCore;
    } else {
      slotCandidates.push(`${slotsIndexFile} (no SlotCore function export)`);
    }
  } else {
    slotCandidates.push(`${slotsIndexFile} (missing)`);
  }
}
if (typeof SlotCore !== 'function') {
  throw Error(`SlotCore export not found in ${slotsRoot}; tried: ${slotCandidates.join('; ')}.`);
}
console.log(`host model-selection ${hostVersion}, SlotCore ${slotsVersion}`);
const native = load(path.join(moduleRoot, '@deepseek-ai/dsh-client-ui-model-selection/lib/client.js'), requireHostModule);
const snapshot = { current: { provider: 'p', model: 'm' }, groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }], status: 'ready' };
const catalog = { store: storeModule.createSnapshotStore({ status: 'ready', error: null, value: { groups: snapshot.groups, failures: [], default: snapshot.current } }), reasoningFor: () => undefined, load: async () => {} };
const projection = storeModule.createSnapshotStore({ next: snapshot.current });
const calls = [];
let rejectNext = null;
// 0.3.0-rc.2 takes selectModel directly as arg 1 and address: () => SubagentAddress | undefined as arg 3.
const directory = new native.ModelDirectory(async value => {
  calls.push(value);
  if (rejectNext !== null) { const error = rejectNext; rejectNext = null; return { ok: false, error }; }
  projection.set({ next: { provider: value.provider, model: value.model } });
  return { ok: true };
}, 'session', () => undefined, catalog, projection, () => false, undefined);
const slots = new SlotCore();
slots.register({ name: 'root', children: { 'conversation.input.model': { kind: 'single', scope: 'session' }, 'conversation.input.right': { kind: 'list', scope: 'session' }, 'settings.general.item': { kind: 'list', scope: 'root' } } }, noop);
// The official picker declares all three model child slots (0.3.0-rc.2); the navigator must not declare them again.
const LABEL_SLOT = 'conversation.input.model.label';
const OPTIONS_SLOT = 'conversation.input.model.options';
const PANE_SLOT = 'conversation.input.model.pane';
slots.register({
  name: 'conversation.input.model',
  registrant: 'official',
  children: {
    [LABEL_SLOT]: { kind: 'single', scope: 'session', inline: true },
    [OPTIONS_SLOT]: { kind: 'list', scope: 'session' },
    [PANE_SLOT]: { kind: 'keyed', scope: 'session' },
  },
}, noop);
// The installed Codex subscription registers this seat for all root sessions.
// Reproduce both plugin activation orders with the actual host election code.
let disposeCodex = slots.register({ name: 'conversation.input.model', priority: -10, registrant: 'codex-subscription' }, noop);
const owner = {};
const ctx = {
  slots: {
    inject: (_key, callback) => { const off = callback(); if (typeof off === 'function') cleanups.push(off); },
    register: (options, component) => slots.register({ ...options, registrant: 'navigator' }, component),
    // SlotCore read API the navigator uses to render conversation.input.model.{label,options,pane} entries.
    entriesOfSlot: key => slots.entriesOfSlot(key),
    subscribe: (key, fn) => slots.subscribe(key, fn),
    getVersion: key => slots.getVersion(key),
  },
  sessions: { subagentAddress: () => undefined, binding: () => owner },
  modelDirectories: { directoryFor: () => directory },
  locale: { register: () => noop, bind: () => key => key },
  get: () => undefined, on: () => noop,
  effect: callback => { const off = callback(); if (typeof off === 'function') cleanups.push(off); return noop; }
};
const { registration: pluginRegistration, exports: plugin } = loadModule(path.join(here, '../lib/client.js'), name => {
  if (name === 'react') return React;
  throw Error('Optional module unavailable: ' + name);
});
const EXPECTED_PLUGIN_INJECT = [
  'slots',
  'sessions',
  'modelDirectories',
  'locale',
  'remote',
  'remote.session',
  'remote.models',
  'remote.subagents',
  'uiResponsive',
];
assert.ok(Array.isArray(plugin.inject), 'plugin must export an inject array');
for (const service of EXPECTED_PLUGIN_INJECT) {
  assert.ok(plugin.inject.includes(service), `plugin.inject must declare "${service}" for host 0.3.0-rc.2`);
}
assert.equal(typeof pluginRegistration.meta, 'function', 'plugin module must expose meta() for host DocumentStyles');
const pluginMeta = pluginRegistration.meta();
const stylesheet = pluginMeta?.stylesheets?.['src/client/model-navigator.css'];
assert.equal(typeof stylesheet?.text, 'function', 'plugin meta.stylesheets must expose src/client/model-navigator.css');
const cssText = stylesheet.text({ asset: r => r });
assert.equal(typeof cssText, 'string');
assert.ok(cssText.trim().length > 0, 'plugin stylesheet text must be non-empty');
assert.ok(cssText.includes('.dsmn_trigger'), 'plugin stylesheet must define .dsmn_trigger');
assert.ok(cssText.includes('--dsh-model-anchor'), 'plugin stylesheet must reference --dsh-model-anchor');
assert.ok(cssText.includes(':not([data-menu-material])'), 'plugin stylesheet must guard fallback fill with :not([data-menu-material])');
console.log('PASS: plugin module registration: inject declares all 9 host services and meta.stylesheets["src/client/model-navigator.css"] exposes non-empty CSS with trigger, anchor, and menu-material rules.');
plugin.apply(ctx);
const winner = () => slots.entriesOfSlot('conversation.input.model')[0];
assert.equal(winner().registrant, 'navigator', 'navigator must replace the installed Codex picker too');
assert.equal(slots.entriesOfSlot('conversation.input.model').length, 1);
assert.equal(slots.entriesOfSlot('conversation.input.right').length, 0);
assert.equal(winner().children, undefined, 'navigator must not declare the model child slots a second time');
const face = winner().inject('session');
assert.equal(face.directory, directory.store, 'must read the actual official ModelDirectory store');
assert.equal((await face.select({ provider: 'p', model: 'second' })).ok, true);
await Promise.resolve();
assert.equal(directory.store.getSnapshot().current.model, 'second');
assert.equal(calls.length, 1);
// Host snapshot semantics the navigator relies on (0.2.1+ / 0.3.0-rc.2): a background refresh
// keeps groups while status is loading; a failed select flips the whole directory
// to error with "code: message"; per-provider failures pass through.
assert.ok('failures' in directory.store.getSnapshot(), 'ModelDirectory snapshot must expose failures');
{
  const loaded = catalog.store.getSnapshot();
  catalog.store.set({ ...loaded, status: 'loading' });
  let state = directory.store.getSnapshot();
  assert.equal(state.status, 'loading');
  assert.equal(state.groups.length, 1, 'refresh must retain groups');
  assert.equal(state.current.model, 'second', 'refresh must retain the current selection');
  catalog.store.set({ ...loaded, value: { ...loaded.value, failures: [{ id: 'q', name: 'Q', message: 'offline' }] } });
  assert.deepEqual(directory.store.getSnapshot().failures.map(f => f.id), ['q']);
  rejectNext = { code: 'session/writer-held', message: 'held' };
  assert.equal((await face.select({ provider: 'p', model: 'm' })).ok, false);
  state = directory.store.getSnapshot();
  assert.equal(state.status, 'error');
  assert.equal(state.error, 'session/writer-held: held', 'navigator matches this string to tell select errors from catalog errors');
  assert.equal(state.groups.length, 1);
  // face.load() is fire-and-forget (UI buttons call it without awaiting); the host's
  // load() still awaits catalog.load() before syncInputs(), so drain the task queue.
  face.load();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(directory.store.getSnapshot().status, 'ready', 'load() clears a select error');
  assert.equal(directory.store.getSnapshot().error, null, 'load() clears error text');
  catalog.store.set(loaded);
  console.log(`PASS: host ${hostVersion} directory semantics: refresh keeps groups, select failure sets error string, failures pass through, load() clears error.`);
}
// Child slots (label / options / pane) are declared by the official picker.
// The navigator reads winning entries through SlotCore and must see them while it owns the seat.
assert.equal(typeof face.labels.slots.entriesOfSlot, 'function', 'face must expose the SlotCore read API for model child slots');
// SlotCore batches change notifications into a microtask; drain before asserting.
const drainMicrotasks = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };
async function verifyChildSlot({ slotName, registerOptions, expectedOptions, component }) {
  const versionBefore = face.labels.slots.getVersion(slotName);
  let notified = 0;
  const unsubscribe = face.labels.slots.subscribe(slotName, () => { notified += 1; });
  try {
    const dispose = slots.register({ name: slotName, ...registerOptions }, component);
    const entries = face.labels.slots.entriesOfSlot(slotName);
    assert.equal(entries.length, 1, `${slotName} entry must be visible while the navigator owns the model seat`);
    assert.equal(entries[0].registrant, registerOptions.registrant, `${slotName} must preserve registrant`);
    assert.equal(entries[0].component, component, `${slotName} must expose entry.component`);
    assert.equal(entries[0].locale, registerOptions.locale, `${slotName} must expose entry.locale`);
    assert.equal(entries[0].module, registerOptions.module, `${slotName} must expose entry.module`);
    assert.deepEqual(toPlain(entries[0].options), expectedOptions, `${slotName} must populate entry.options`);
    assert.equal(typeof entries[0].inject, 'function', `${slotName} must expose entry.inject`);
    await drainMicrotasks();
    assert.ok(notified > 0, `${slotName} subscribe must fire (microtask-batched) on register`);
    const versionAfterRegister = face.labels.slots.getVersion(slotName);
    assert.ok(versionAfterRegister > versionBefore, `${slotName} getVersion must strictly increment on register`);
    const notifiedBeforeDispose = notified;
    dispose();
    assert.equal(face.labels.slots.entriesOfSlot(slotName).length, 0, `${slotName} entries must clear on dispose`);
    await drainMicrotasks();
    assert.ok(notified > notifiedBeforeDispose, `${slotName} subscribe must fire on dispose`);
    assert.ok(face.labels.slots.getVersion(slotName) > versionAfterRegister, `${slotName} getVersion must strictly increment on dispose`);
  } finally {
    unsubscribe();
  }
}
const AGENT_TEAM_MODULE = '@deepseek-ai/dsh-client-ui-agent-team';
await verifyChildSlot({
  slotName: LABEL_SLOT,
  registerOptions: {
    registrant: 'label-1017',
    locale: 'label-1017',
    module: '@example/label-1017',
    inject: () => ({}),
  },
  expectedOptions: {},
  component: () => null,
});
await verifyChildSlot({
  slotName: OPTIONS_SLOT,
  registerOptions: {
    id: 'agent-team',
    order: 20,
    registrant: 'agent-team',
    locale: 'agent-team',
    module: AGENT_TEAM_MODULE,
    inject: () => ({}),
  },
  expectedOptions: { id: 'agent-team', order: 20 },
  component: () => null,
});
await verifyChildSlot({
  slotName: PANE_SLOT,
  registerOptions: {
    key: 'agent-team',
    registrant: 'agent-team',
    locale: 'agent-team',
    module: AGENT_TEAM_MODULE,
    inject: () => ({}),
  },
  expectedOptions: { key: 'agent-team' },
  component: () => null,
});
console.log('PASS: model child slots (label/options/pane): official declaration only, entries visible to navigator with component/locale/module/options/inject, batched subscribe + monotonic version on register/dispose.');
face.store.patch({ enabled: false });
assert.equal(winner().registrant, 'codex-subscription', 'disabling must restore the previously active picker');
face.store.patch({ enabled: true });
assert.equal(winner().registrant, 'navigator');
disposeCodex();
disposeCodex = slots.register({ name: 'conversation.input.model', priority: -10, registrant: 'codex-subscription' }, noop);
assert.equal(winner().registrant, 'navigator', 'a later Codex registration must not hide the navigator');
slots.reportEntryError('conversation.input.model', winner(), Error('simulated renderer crash'), { abdicate: true });
assert.equal(winner().registrant, 'codex-subscription', 'renderer abdication must restore the previously active picker');
face.store.patch({ enabled: false });
face.store.patch({ enabled: true });
assert.equal(winner().registrant, 'navigator');
for (const off of cleanups.reverse()) off();
assert.equal(winner().registrant, 'codex-subscription');
disposeCodex();
assert.equal(winner().registrant, 'official');
directory.dispose();
assert.equal(catalog.store.listenerCount(), 0, 'disposing ModelDirectory must release catalog listener');
assert.equal(projection.listenerCount(), 0, 'disposing ModelDirectory must release projection listener');
assert.equal(directory.store.listenerCount(), 0, 'direct integration must leave zero directory store listeners');
console.log('PASS: real host slots + real ModelDirectory: single entry, shared projection, disable/enable, Codex priority conflict in both activation orders, crash fallback, unload, zero leaked listeners.');

// Exercise real Cordis 4.2.0 fiber activation gating, ModelDirectoryResolver cold catalog recovery,
// per-session remote routing (ordinary / continuable subagent / non-continuable subagent),
// recreated binding identity, and session-scope disposal cleanup.
class Remote extends cordis.Service {
  constructor(ctx) { super(ctx, 'remote'); }
  get session() { return this.ctx['remote.session']; }
  get models() { return this.ctx['remote.models']; }
  get subagents() { return this.ctx['remote.subagents']; }
  $on() { return noop; }
}

async function verifyInjectionGate(missingService) {
  const gateRoot = new cordis.Context();
  const gateRegistrations = [];
  const gatedServices = {
    'remote.models': { catalog: async () => ({ ok: true, value: { groups: snapshot.groups, failures: [], default: snapshot.current } }) },
    'remote.subagents': { selectModelByUser: async () => ({ ok: true }) },
    uiResponsive: {},
  };
  const baseFiber = gateRoot.plugin({ apply(ctx) {
    ctx.provide('remote.session', { selectModel: async () => ({ ok: true }) });
    for (const [serviceName, serviceValue] of Object.entries(gatedServices)) {
      if (serviceName !== missingService) ctx.provide(serviceName, serviceValue);
    }
    new Remote(ctx);
    ctx.provide('sessions', { scope: () => gateRoot, binding: () => undefined, subagentAddress: () => undefined });
    ctx.provide('modelDirectories', { directoryFor: () => { throw Error('unexpected directoryFor in gate check'); } });
    ctx.provide('slots', {
      inject: (_key, callback) => callback(),
      register: (options, component) => { gateRegistrations.push({ options, component }); return noop; },
    });
    ctx.provide('locale', { register: () => noop, bind: () => key => key });
  } });
  await baseFiber.await();
  const gatePickerFiber = gateRoot.plugin(plugin);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(gateRegistrations.length, 0, `navigator must not activate while sibling service "${missingService}" is missing`);
  const unlockFiber = gateRoot.plugin({ apply(ctx) {
    ctx.provide(missingService, gatedServices[missingService]);
  } });
  await unlockFiber.await();
  await gatePickerFiber.await();
  assert.ok(
    gateRegistrations.some(entry => entry.options.name === 'conversation.input.model'),
    `navigator must activate once sibling service "${missingService}" is provided`,
  );
  await gatePickerFiber.dispose();
  await unlockFiber.dispose();
  await baseFiber.dispose();
  await gateRoot.fiber.dispose();
}
for (const gatedService of ['remote.models', 'remote.subagents', 'uiResponsive']) {
  await verifyInjectionGate(gatedService);
}
console.log('PASS: real Cordis activation gates: navigator waits when remote.models, remote.subagents, or uiResponsive is absent and activates once provided.');

const coldStoreStart = createdStores.length;
const coldRoot = new cordis.Context();
const coldRegistrations = [];
const coldProjection = storeModule.createSnapshotStore({ next: snapshot.current });
const continuableProjection = storeModule.createSnapshotStore({ next: snapshot.current });
const oneshotProjection = storeModule.createSnapshotStore({ next: snapshot.current });
// 0.2.1+ reads session.getSnapshot().blank for selection analytics.
const coldSession = proj => ({ projections: { faceOf: () => proj }, getSnapshot: () => ({ blank: false }) });
const coldBindings = new Map([
  ['cold-session', { session: coldSession(coldProjection) }],
  ['cold-child-continuable', { session: coldSession(continuableProjection) }],
  ['cold-child-oneshot', { session: coldSession(oneshotProjection) }],
]);
const coldAddresses = new Map([
  ['cold-session', undefined],
  ['cold-child-continuable', { mode: 'continuable', parentSessionId: 'root' }],
  ['cold-child-oneshot', { mode: 'one-shot', parentSessionId: 'root' }],
]);
const scopeCalls = [];
let catalogCalls = 0;
let localeRegisterCalls = 0;
let localeBindCalls = 0;
const sessionSelectCalls = [];
const subagentSelectCalls = [];
const modelsWire = {
  catalog: async () => {
    catalogCalls += 1;
    // Fail ModelDirectoryResolver's boot prefetch once so coldFace.load() exercises real recovery.
    if (catalogCalls === 1) return { ok: false, error: { code: 'catalog/boot', message: 'not ready' } };
    return { ok: true, value: { groups: snapshot.groups, failures: [], default: snapshot.current } };
  },
};
const sessionWire = {
  selectModel: async value => {
    sessionSelectCalls.push(value);
    coldProjection.set({ next: { provider: value.provider, model: value.model } });
    return { ok: true };
  },
};
const subagentsWire = {
  selectModelByUser: async value => {
    subagentSelectCalls.push(value);
    continuableProjection.set({ next: { provider: value.provider, model: value.model } });
    return { ok: true };
  },
};
const sessionScopeFiber = coldRoot.plugin(() => {});
await sessionScopeFiber.await();
// Services must live in a sibling provider fiber. Providing on the root would
// bypass consumer injection checks through the root's own service store.
const transportFiber = coldRoot.plugin({ apply(ctx) {
  ctx.provide('remote.session', sessionWire);
  ctx.provide('remote.models', modelsWire);
  ctx.provide('remote.subagents', subagentsWire);
  new Remote(ctx);
  ctx.provide('uiResponsive', {});
  ctx.provide('sessions', {
    scope: sessionId => { scopeCalls.push(sessionId); return sessionScopeFiber.ctx; },
    binding: sessionId => coldBindings.get(sessionId),
    subagentAddress: sessionId => coldAddresses.get(sessionId),
  });
  ctx.provide('slots', {
    inject: (_key, callback) => callback(),
    register: (options, component) => { coldRegistrations.push({ options, component }); return noop; },
  });
  ctx.provide('locale', {
    register: () => { localeRegisterCalls += 1; return noop; },
    bind: () => { localeBindCalls += 1; return key => key; },
  });
} });
await transportFiber.await();
const resolverFiber = coldRoot.plugin(native.ModelDirectoryResolver);
await resolverFiber.await();
await new Promise(resolve => setTimeout(resolve, 0));
const pickerFiber = coldRoot.plugin(plugin);
await pickerFiber.await();
assert.ok(localeRegisterCalls >= 1, 'cold activation must call locale.register');
assert.ok(localeBindCalls >= 1, 'cold activation must call locale.bind');
const coldEntry = coldRegistrations.find(entry => entry.options.name === 'conversation.input.model');
assert.ok(coldEntry, 'navigator must activate without Codex or WorkBuddy');

// 1) Ordinary session: boot catalog failure -> coldFace.load() recovery -> remote.session.selectModel() -> rebound binding.
const coldFace = coldEntry.options.inject('cold-session');
assert.equal(coldFace.available, true, JSON.stringify(coldFace.lastError));
assert.equal(coldFace.reason, null);
assert.equal(coldFace.lastError, null);
assert.equal(catalogCalls, 1, 'ModelDirectoryResolver boot prefetch must call remote.models.catalog() once');
const bootSnapshot = coldFace.directory.getSnapshot();
assert.equal(bootSnapshot.status, 'error', 'boot catalog failure must surface error status before recovery');
assert.equal(bootSnapshot.error, 'catalog/boot: not ready');
assert.equal(bootSnapshot.groups.length, 0);
// coldFace.load() is fire-and-forget: drain task queue after retry -> ModelCatalogDirectory -> syncInputs.
coldFace.load();
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(catalogCalls, 2, 'coldFace.load() must retry remote.models.catalog() after boot error');
const readySnapshot = coldFace.directory.getSnapshot();
assert.equal(readySnapshot.status, 'ready');
assert.equal(readySnapshot.error, null);
assert.equal(readySnapshot.groups.length, 1);
assert.equal(readySnapshot.current.provider, 'p');
assert.equal(readySnapshot.current.model, 'm');
assert.equal((await coldFace.select({ provider: 'p', model: 'cold-selected' })).ok, true);
assert.equal(coldFace.directory.getSnapshot().current.provider, 'p');
assert.equal(coldFace.directory.getSnapshot().current.model, 'cold-selected');
assert.equal(sessionSelectCalls.length, 1);
assert.deepEqual(toPlain(sessionSelectCalls[0]), { sessionId: 'cold-session', provider: 'p', model: 'cold-selected' });
assert.equal(subagentSelectCalls.length, 0);
// Recreating a session binding must also create an independent directory through this path.
coldBindings.set('cold-session', { session: coldSession(coldProjection) });
const reboundFace = coldEntry.options.inject('cold-session');
assert.notEqual(reboundFace, coldFace);
assert.equal(reboundFace.available, true, JSON.stringify(reboundFace.lastError));
assert.equal(reboundFace.lastError, null);
assert.notEqual(reboundFace.directory, coldFace.directory);

// 2) Continuable subagent session: reuses shared ready catalog + routes select to remote.subagents.selectModelByUser().
const continuableFace = coldEntry.options.inject('cold-child-continuable');
assert.equal(continuableFace.available, true, JSON.stringify(continuableFace.lastError));
assert.equal(continuableFace.reason, null);
assert.equal(continuableFace.lastError, null);
continuableFace.load();
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(catalogCalls, 2, 'continuableFace.load() must reuse the already-ready shared catalog');
assert.equal(continuableFace.directory.getSnapshot().status, 'ready');
assert.equal(continuableFace.directory.getSnapshot().groups.length, 1);
assert.equal(continuableFace.directory.getSnapshot().current.provider, 'p');
assert.equal(continuableFace.directory.getSnapshot().current.model, 'm');
assert.equal((await continuableFace.select({ provider: 'p', model: 'child-selected' })).ok, true);
assert.equal(continuableFace.directory.getSnapshot().current.provider, 'p');
assert.equal(continuableFace.directory.getSnapshot().current.model, 'child-selected');
assert.equal(subagentSelectCalls.length, 1);
assert.deepEqual(toPlain(subagentSelectCalls[0]), {
  childSessionId: 'cold-child-continuable',
  provider: 'p',
  model: 'child-selected',
});
assert.equal(sessionSelectCalls.length, 1, 'continuable subagent selection must not call remote.session.selectModel');
assert.equal(coldProjection.getSnapshot().next.model, 'cold-selected', 'continuable subagent selection must not mutate ordinary session projection');
assert.equal(reboundFace.directory.getSnapshot().current.model, 'cold-selected', 'ordinary session directory must remain isolated on cold-selected');

// 3) Non-continuable subagent session: silent skip without directoryFor, remote selection, or projection mutation.
const oneshotFace = coldEntry.options.inject('cold-child-oneshot');
assert.equal(oneshotFace.available, false);
assert.equal(oneshotFace.reason, 'subagent-session');
assert.equal(oneshotFace.directory, null);
assert.equal(oneshotFace.lastError, null);
assert.equal(scopeCalls.includes('cold-session'), true);
assert.equal(scopeCalls.includes('cold-child-continuable'), true);
assert.equal(scopeCalls.includes('cold-child-oneshot'), false, 'non-continuable subagent must not invoke directoryFor');
oneshotFace.load();
assert.equal(await oneshotFace.select({ provider: 'p', model: 'blocked' }), false);
assert.equal(scopeCalls.includes('cold-child-oneshot'), false, 'non-continuable subagent load/select must not invoke directoryFor');
assert.equal(sessionSelectCalls.length, 1, 'non-continuable subagent must not call remote.session.selectModel');
assert.equal(subagentSelectCalls.length, 1, 'non-continuable subagent must not call remote.subagents.selectModelByUser');
assert.equal(oneshotProjection.getSnapshot().next.model, 'm', 'non-continuable subagent projection must stay untouched');
assert.equal(coldProjection.listenerCount(), 2, 'initial + rebound ordinary directories must subscribe while session scope is live');
assert.equal(continuableProjection.listenerCount(), 1, 'continuable subagent directory must subscribe while session scope is live');
assert.equal(oneshotProjection.listenerCount(), 0, 'non-continuable subagent must not subscribe to projection');

await pickerFiber.dispose();
await sessionScopeFiber.dispose();
await resolverFiber.dispose();
await transportFiber.dispose();
await coldRoot.fiber.dispose();
assert.equal(coldProjection.listenerCount(), 0, 'disposing session scope must release coldProjection listeners');
assert.equal(continuableProjection.listenerCount(), 0, 'disposing session scope must release continuableProjection listeners');
assert.equal(oneshotProjection.listenerCount(), 0, 'oneshotProjection must remain at zero listeners');
for (const store of createdStores.slice(coldStoreStart)) {
  assert.equal(store.listenerCount(), 0, 'disposing cold-start fibers must leave zero snapshot store listeners');
}
console.log('PASS: real Cordis + real ModelDirectoryResolver: cold catalog recovery, ordinary + continuable + non-continuable subagent routing, cross-session isolation, and zero leaked listeners after scope disposal.');
