// Memory-stability harness: drives thousands of update/render cycles through
// several apps and asserts the host heap's high-water mark (heap_used) stops
// growing once the free lists are warm. This is the proof that the
// refcounting discipline is balanced: any missing decref shows up as a
// steadily climbing watermark, any extra decref as a crash or corruption in
// the functional checks.
// Run from the repo root: node tests/check_memory.mjs
import { readFileSync } from 'node:fs';
import { El, fakeDom, find, findTag, htmlBare, activeGlobalListeners } from './fakedom.mjs';
import { appRuntime, expect, wasmPath } from './harness.mjs';

// Warm up with `warm` iterations, then measure across `measure` more.
// Returns heap and allocation snapshots.
const snap = (ex) => ({
  heap: ex.heap_used(),
  liveAllocs: Number(ex.alloc_stat(4)),
  liveBytes: Number(ex.alloc_stat(5)),
});
const run = (iterations, step, exportsRef) => {
  for (let i = 0; i < iterations; i++) step(i);
  return snap(exportsRef);
};

// --- counter: msg events, diff, model churn ---
{
  const root = new El('#root');
  const { instance } = await (await appRuntime('counter')).mount({ wasm: readFileSync(wasmPath('counter')), root, flags: '', dom: fakeDom });
  const ex = instance.exports;
  const plus = find(root, '+');
  const click = () => plus.listeners.click();
  const afterWarmup = run(2000, click, ex);
  const atEnd = run(5000, click, ex);
  expect('counter: heap stable across 5000 clicks', atEnd.heap - afterWarmup.heap, 0);
  expect('counter: liveAllocs flat across 5000 clicks', atEnd.liveAllocs - afterWarmup.liveAllocs, 0);
  expect('counter: liveBytes flat across 5000 clicks', atEnd.liveBytes - afterWarmup.liveBytes, 0);
  expect('counter: still correct', htmlBare(root).includes('7000'), true);
}

// --- alloc_stat: tracks alloc/free and leaves zero unexpected live drift ---
{
  const root = new El('#root');
  const { instance } = await (await appRuntime('counter')).mount({ wasm: readFileSync(wasmPath('counter')), root, flags: '', dom: fakeDom });
  const ex = instance.exports;
  const plus = find(root, '+');
  // Warm up lazily grown host buffers (command/intern/prev-counts).
  for (let i = 0; i < 10; i++) plus.listeners.click();
  const a0 = ex.alloc_stat(0);
  const d0 = ex.alloc_stat(1);
  const bytes0 = ex.alloc_stat(3);
  const live0 = ex.alloc_stat(4);
  const liveBytes0 = ex.alloc_stat(5);
  for (let i = 0; i < 50; i++) plus.listeners.click();
  const allocs = ex.alloc_stat(0) - a0;
  const deallocs = ex.alloc_stat(1) - d0;
  const reqBytes = ex.alloc_stat(3) - bytes0;
  const live = ex.alloc_stat(4);
  const liveBytes = ex.alloc_stat(5);
  const peak = ex.alloc_stat(6);
  expect('alloc_stat: recorded allocs', allocs > 0n, true);
  expect('alloc_stat: recorded deallocs', deallocs > 0n, true);
  expect('alloc_stat: recorded requested bytes', reqBytes > 0n, true);
  expect('alloc_stat: liveAllocs matches allocs - deallocs', live, ex.alloc_stat(0) - ex.alloc_stat(1));
  expect('alloc_stat: peakLiveBytes >= liveBytes', peak >= liveBytes, true);
  expect('alloc_stat: zero liveAllocs drift', live - live0, 0n);
  expect('alloc_stat: zero liveBytes drift', liveBytes - liveBytes0, 0n);
  expect('alloc_stat: unknown kind returns 0', ex.alloc_stat(99), 0n);
}

// --- events_input: value events, big strings through js_alloc ---
{
  const root = new El('#root');
  const { instance } = await (await appRuntime('events_input')).mount({ wasm: readFileSync(wasmPath('events_input')), root, flags: '', dom: fakeDom });
  const ex = instance.exports;
  const ta = findTag(root, 'textarea');
  const realLog = console.log;
  console.log = () => {};
  const type = (i) => ta.listeners.input({ target: { value: `entry ${i}: ${'x'.repeat(200)}` } });
  const afterWarmup = run(300, type, ex);
  const atEnd = run(700, type, ex);
  console.log = realLog;
  expect('events_input: heap stable across 700 long inputs', atEnd.heap - afterWarmup.heap, 0);
  expect('events_input: liveAllocs flat across 700 long inputs', atEnd.liveAllocs - afterWarmup.liveAllocs, 0);
  expect('events_input: liveBytes flat across 700 long inputs', atEnd.liveBytes - afterWarmup.liveBytes, 0);
  expect('events_input: js_allocs counted', ex.alloc_stat(8) >= 1000n, true);
}

// --- http: command queue, response bodies, one-shot callback release ---
{
  globalThis.fetch = () => Promise.resolve({
    status: 200,
    arrayBuffer: async () => new TextEncoder().encode(`["${'q'.repeat(300)}"]`).buffer,
  });
  const root = new El('#root');
  const { instance } = await (await appRuntime('http')).mount({ wasm: readFileSync(wasmPath('http')), root, flags: '', dom: fakeDom });
  const ex = instance.exports;
  const realLog = console.log;
  console.log = () => {};
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const cycle = async () => {
    find(root, 'Treat Yo Self').listeners.click();
    await tick();
    await tick();
  };
  for (let i = 0; i < 50; i++) await cycle();
  const afterWarmup = snap(ex);
  for (let i = 0; i < 100; i++) await cycle();
  const atEnd = snap(ex);
  console.log = realLog;
  delete globalThis.fetch;
  expect('http: steady-state heap growth is zero', atEnd.heap - afterWarmup.heap, 0);
  expect('http: liveAllocs flat across 100 cycles', atEnd.liveAllocs - afterWarmup.liveAllocs, 0);
  expect('http: liveBytes flat across 100 cycles', atEnd.liveBytes - afterWarmup.liveBytes, 0);
}

// --- time: a subscription's callback swaps on every tick ---
{
  const intervals = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
  const root = new El('#root');
  const { instance } = await (await appRuntime('time')).mount({ wasm: readFileSync(wasmPath('time')), root, flags: '', dom: fakeDom });
  const ex = instance.exports;
  const tickFn = intervals[0].fn;
  // `level` starts at 8983, so warm past 10000 to keep the rendered heading a
  // constant byte length during the measurement window.
  const afterWarmup = run(1100, tickFn, ex);
  const atEnd = run(1500, tickFn, ex);
  globalThis.setInterval = realSetInterval;
  expect('time: heap stable across 1500 ticks', atEnd.heap - afterWarmup.heap, 0);
  expect('time: liveAllocs flat across 1500 ticks', atEnd.liveAllocs - afterWarmup.liveAllocs, 0);
  expect('time: liveBytes flat across 1500 ticks', atEnd.liveBytes - afterWarmup.liveBytes, 0);
  // Every dealloc found its span: a miss means the compiler handed
  // roc_dealloc a pointer the span recovery could not resolve (silent leak).
  expect('time: no unresolvable deallocs', ex.dealloc_miss(), 0);
}

// --- keyboard: subscription churn (identity blobs + callback lists
// start/stop) plus fan-out dispatch (each event feeds two callbacks, so the
// KeyEvent record's heap strings are increfed per extra callback) ---
{
  const root = new El('#root');
  const { instance } = await (await appRuntime('keyboard')).mount({ wasm: readFileSync(wasmPath('keyboard')), root, flags: '', dom: fakeDom });
  const ex = instance.exports;
  const toggle = () => {
    (find(root, 'Stop listening') ?? find(root, 'Listen')).listeners.click();
  };
  // key and code both exceed the 11-byte inline-string limit, so every
  // dispatch allocates two heap strings that the callbacks must consume.
  const fire = () => {
    const e = { key: 'AudioVolumeDown', code: 'AudioVolumeDown', preventDefault: () => {} };
    for (const l of activeGlobalListeners()) l.fn(e);
    toggle();
  };
  const afterWarmup = run(200, fire, ex);
  const atEnd = run(600, fire, ex);
  expect('keyboard: heap stable across 600 fire+toggle cycles', atEnd.heap - afterWarmup.heap, 0);
  expect('keyboard: liveAllocs flat across 600 fire+toggle cycles', atEnd.liveAllocs - afterWarmup.liveAllocs, 0);
  expect('keyboard: liveBytes flat across 600 fire+toggle cycles', atEnd.liveBytes - afterWarmup.liveBytes, 0);
  expect('keyboard: no unresolvable deallocs', ex.dealloc_miss(), 0);
}

