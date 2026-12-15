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
const storeModule = { createSnapshotStore(initial) {
  let state = initial;
  const listeners = new Set();
  const store = {
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    set: next => { state = next; for (const fn of Array.from(listeners)) fn(); },
    update: fn => { const next = { ...state }; fn(next); store.set(next); }
  };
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
    throw Error(`Module ${file} did not register a __ModuleLoader__ factory.`);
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
if (fs.existsSync(slotsClientFile)) {
  const loadedSlots = load(slotsClientFile, requireHostModule);
  if (typeof loadedSlots?.SlotCore === 'function') SlotCore = loadedSlots.SlotCore;
}
if (typeof SlotCore !== 'function' && fs.existsSync(slotsIndexFile)) {
  const fallbackSlots = await import(pathToFileURL(slotsIndexFile));
  if (typeof fallbackSlots?.SlotCore === 'function') SlotCore = fallbackSlots.SlotCore;
}
if (typeof SlotCore !== 'function') {
  throw Error(`SlotCore export not found in ${slotsRoot} (checked lib/client.js and lib/index.js).`);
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
console.log('PASS: plugin module registration: meta.stylesheets["src/client/model-navigator.css"] exposes non-empty CSS with trigger, anchor, and menu-material rules.');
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
const labelVersion = face.labels.slots.getVersion(LABEL_SLOT);
let labelNotified = 0;
const offLabel = face.labels.slots.subscribe(LABEL_SLOT, () => { labelNotified += 1; });
const LabelBadge = () => null;
const disposeLabel = slots.register({ name: LABEL_SLOT, registrant: 'label-1017', locale: 'label-1017', inject: () => ({}) }, LabelBadge);
const labelEntries = face.labels.slots.entriesOfSlot(LABEL_SLOT);
assert.equal(labelEntries.length, 1, 'label entry must be visible while the navigator owns the model seat');
assert.equal(labelEntries[0].registrant, 'label-1017');
assert.equal(labelEntries[0].component, LabelBadge, 'navigator renders entry.component');
assert.equal(labelEntries[0].locale, 'label-1017', 'navigator binds t to entry.locale');
assert.equal(typeof labelEntries[0].inject, 'function', 'navigator merges entry.inject(sessionId) into props');
await drainMicrotasks();
assert.ok(labelNotified > 0, 'subscribe must fire (microtask-batched) when a label entry registers');
const labelVersionAfter = face.labels.slots.getVersion(LABEL_SLOT);
assert.notEqual(labelVersionAfter, labelVersion, 'getVersion must move when a label entry registers');
const notifiedBeforeDispose = labelNotified;
disposeLabel();
assert.equal(face.labels.slots.entriesOfSlot(LABEL_SLOT).length, 0);
await drainMicrotasks();
assert.ok(labelNotified > notifiedBeforeDispose, 'subscribe must fire when a label entry is disposed');
assert.notEqual(face.labels.slots.getVersion(LABEL_SLOT), labelVersionAfter);
offLabel();
// Agent-team style options (list) and pane (keyed) child slots with top-level id/order/key/module stamped by SlotRegistry.
const AGENT_TEAM_MODULE = '@deepseek-ai/dsh-client-ui-agent-team';
const optionsVersion = face.labels.slots.getVersion(OPTIONS_SLOT);
let optionsNotified = 0;
const offOptions = face.labels.slots.subscribe(OPTIONS_SLOT, () => { optionsNotified += 1; });
const TeamModeToggle = () => null;
const disposeOptions = slots.register({
  name: OPTIONS_SLOT,
  id: 'agent-team',
  order: 20,
  registrant: 'agent-team',
  locale: 'agent-team',
  module: AGENT_TEAM_MODULE,
  inject: () => ({}),
}, TeamModeToggle);
const optionEntries = face.labels.slots.entriesOfSlot(OPTIONS_SLOT);
assert.equal(optionEntries.length, 1, 'options entry must be visible while the navigator owns the model seat');
assert.equal(optionEntries[0].component, TeamModeToggle, 'navigator renders options entry.component');
assert.equal(optionEntries[0].locale, 'agent-team', 'navigator binds t to options entry.locale');
assert.equal(optionEntries[0].module, AGENT_TEAM_MODULE, 'navigator reads options entry.module for data-plugin');
assert.deepEqual({ ...optionEntries[0].options }, { id: 'agent-team', order: 20 }, 'SlotCore stores id/order under entry.options');
assert.equal(typeof optionEntries[0].inject, 'function', 'navigator merges options entry.inject(sessionId) into props');
await drainMicrotasks();
assert.ok(optionsNotified > 0, 'subscribe must fire (microtask-batched) when an options entry registers');
const optionsVersionAfter = face.labels.slots.getVersion(OPTIONS_SLOT);
assert.ok(optionsVersionAfter > optionsVersion, 'getVersion must increment when an options entry registers');
const optionsNotifiedBeforeDispose = optionsNotified;
disposeOptions();
assert.equal(face.labels.slots.entriesOfSlot(OPTIONS_SLOT).length, 0);
await drainMicrotasks();
assert.ok(optionsNotified > optionsNotifiedBeforeDispose, 'subscribe must fire when an options entry is disposed');
assert.ok(face.labels.slots.getVersion(OPTIONS_SLOT) > optionsVersionAfter, 'getVersion must increment when an options entry is disposed');
offOptions();

const paneVersion = face.labels.slots.getVersion(PANE_SLOT);
let paneNotified = 0;
const offPane = face.labels.slots.subscribe(PANE_SLOT, () => { paneNotified += 1; });
const TeamModePane = () => null;
const disposePane = slots.register({
  name: PANE_SLOT,
  key: 'agent-team',
  registrant: 'agent-team',
  locale: 'agent-team',
  module: AGENT_TEAM_MODULE,
  inject: () => ({}),
}, TeamModePane);
const paneEntries = face.labels.slots.entriesOfSlot(PANE_SLOT);
assert.equal(paneEntries.length, 1, 'pane entry must be visible while the navigator owns the model seat');
assert.equal(paneEntries[0].component, TeamModePane, 'navigator renders pane entry.component');
assert.equal(paneEntries[0].locale, 'agent-team', 'navigator binds t to pane entry.locale');
assert.equal(paneEntries[0].module, AGENT_TEAM_MODULE, 'navigator reads pane entry.module for data-plugin');
assert.deepEqual({ ...paneEntries[0].options }, { key: 'agent-team' }, 'SlotCore stores key under entry.options');
assert.equal(typeof paneEntries[0].inject, 'function', 'navigator merges pane entry.inject(sessionId) into props');
await drainMicrotasks();
assert.ok(paneNotified > 0, 'subscribe must fire (microtask-batched) when a pane entry registers');
const paneVersionAfter = face.labels.slots.getVersion(PANE_SLOT);
assert.ok(paneVersionAfter > paneVersion, 'getVersion must increment when a pane entry registers');
const paneNotifiedBeforeDispose = paneNotified;
disposePane();
assert.equal(face.labels.slots.entriesOfSlot(PANE_SLOT).length, 0);
await drainMicrotasks();
assert.ok(paneNotified > paneNotifiedBeforeDispose, 'subscribe must fire when a pane entry is disposed');
assert.ok(face.labels.slots.getVersion(PANE_SLOT) > paneVersionAfter, 'getVersion must increment when a pane entry is disposed');
offPane();
console.log('PASS: model child slots (label/options/pane): official declaration only, entries visible to navigator with component/locale/module/options/inject, batched subscribe + version move on register/dispose.');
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
console.log('PASS: real host slots + real ModelDirectory: single entry, shared projection, disable/enable, Codex priority conflict in both activation orders, crash fallback, unload.');

// Exercise a cold resolver with the real Cordis caller-context tracing. A direct
// ModelDirectory fixture above skips this dependency boundary entirely.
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
const sessionSelectCalls = [];
const subagentSelectCalls = [];
const modelsWire = {
  catalog: async () => {
    catalogCalls += 1;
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
class Remote extends cordis.Service {
  constructor(ctx) { super(ctx, 'remote'); }
  get session() { return this.ctx['remote.session']; }
  get models() { return this.ctx['remote.models']; }
  get subagents() { return this.ctx['remote.subagents']; }
  $on() { return noop; }
}
// Services must live in a sibling provider fiber. Providing on the root would
// bypass consumer injection checks through the root's own service store.
const transportFiber = coldRoot.plugin({ apply(ctx) {
  ctx.provide('remote.session', sessionWire);
  ctx.provide('remote.models', modelsWire);
  ctx.provide('remote.subagents', subagentsWire);
  new Remote(ctx);
  ctx.provide('uiResponsive', {});
  ctx.provide('sessions', {
    scope: sessionId => { scopeCalls.push(sessionId); return coldRoot; },
    binding: sessionId => coldBindings.get(sessionId),
    subagentAddress: sessionId => coldAddresses.get(sessionId),
  });
  ctx.provide('slots', {
    inject: (_key, callback) => callback(),
    register: (options, component) => { coldRegistrations.push({ options, component }); return noop; },
  });
  ctx.provide('locale', { register: () => noop, bind: () => key => key });
} });
await transportFiber.await();
const resolverFiber = coldRoot.plugin(native.ModelDirectoryResolver);
await resolverFiber.await();
const pickerFiber = coldRoot.plugin(plugin);
await pickerFiber.await();
const coldEntry = coldRegistrations.find(entry => entry.options.name === 'conversation.input.model');
assert.ok(coldEntry, 'navigator must activate without Codex or WorkBuddy');

// 1) Ordinary session: remote.models.catalog() + remote.session.selectModel() + recreated binding.
const coldFace = coldEntry.options.inject('cold-session');
assert.equal(coldFace.available, true, JSON.stringify(coldFace.lastError));
assert.equal(coldFace.reason, null);
// Same fire-and-forget load as above: wait for remote.models.catalog → catalog → syncInputs.
coldFace.load();
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(catalogCalls, 1, 'shared catalog must load through remote.models.catalog()');
assert.equal(coldFace.directory.getSnapshot().groups.length, 1);
assert.equal((await coldFace.select({ provider: 'p', model: 'cold-selected' })).ok, true);
assert.equal(coldFace.directory.getSnapshot().current.model, 'cold-selected');
assert.equal(sessionSelectCalls.length, 1);
assert.deepEqual({ ...sessionSelectCalls[0] }, { sessionId: 'cold-session', provider: 'p', model: 'cold-selected' });
assert.equal(subagentSelectCalls.length, 0);
// Recreating a session binding must also create a directory through this path.
coldBindings.set('cold-session', { session: coldSession(coldProjection) });
const reboundFace = coldEntry.options.inject('cold-session');
assert.notEqual(reboundFace, coldFace);
assert.equal(reboundFace.available, true, JSON.stringify(reboundFace.lastError));
assert.notEqual(reboundFace.directory, coldFace.directory);

// 2) Continuable subagent session: available + remote.subagents.selectModelByUser().
const continuableFace = coldEntry.options.inject('cold-child-continuable');
assert.equal(continuableFace.available, true, JSON.stringify(continuableFace.lastError));
assert.equal(continuableFace.reason, null);
continuableFace.load();
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(continuableFace.directory.getSnapshot().groups.length, 1);
assert.equal((await continuableFace.select({ provider: 'p', model: 'child-selected' })).ok, true);
assert.equal(continuableFace.directory.getSnapshot().current.model, 'child-selected');
assert.equal(subagentSelectCalls.length, 1);
assert.deepEqual({ ...subagentSelectCalls[0] }, {
  childSessionId: 'cold-child-continuable',
  provider: 'p',
  model: 'child-selected',
});
assert.equal(sessionSelectCalls.length, 1, 'continuable subagent selection must not call remote.session.selectModel');

// 3) Non-continuable subagent session: silent skip without directoryFor or remote selection.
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

await pickerFiber.dispose();
await resolverFiber.dispose();
await transportFiber.dispose();
console.log('PASS: real Cordis + real ModelDirectoryResolver: cold ordinary session (remote.models.catalog + remote.session.selectModel + rebound binding), continuable subagent (remote.subagents.selectModelByUser), and non-continuable subagent skip.');
