// Unit and harness tests for resource management in runtime.js, http.js,
// media.js, and crypto.js.
// Run: node --test tests/check_resource_management.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WireReader, WireWriter, NO_REPLY, makeRuntime } from '../www/runtime.js';
import { El, fakeDom } from './fakedom.mjs';

function loadFeature(relPath) {
  const src = readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8');
  const effects = new Map();
  const subscriptions = new Map();
  const defineEffect = (id, fn) => effects.set(id, fn);
  const defineSubscription = (id, fn) => subscriptions.set(id, fn);
  new Function('defineEffect', 'defineSubscription', 'WireWriter', 'NO_REPLY', src)(
    defineEffect,
    defineSubscription,
    WireWriter,
    NO_REPLY,
  );
  return { effects, subscriptions };
}

function makeHost() {
  const files = new Map();
  const owned = new Map();
  const unmountHooks = [];
  const fileReleaseHooks = [];
  const controller = new AbortController();
  let nextFileId = 1;
  return {
    file: (id) => files.get(id) ?? null,
    element: () => null,
    root: () => null,
    addFile: (file) => {
      const id = nextFileId++;
      files.set(id, file);
      return { id, name: file.name ?? '', mime: file.type ?? '', size: file.size ?? 0 };
    },
    get unmountSignal() { return controller.signal; },
    onUnmount: (fn) => unmountHooks.push(fn),
    onFileRelease: (fn) => fileReleaseHooks.push(fn),
    releaseFile: (id) => {
      if (!files.delete(id)) return false;
      for (const fn of fileReleaseHooks) fn(id);
      return true;
    },
    own: (name, make) => {
      if (!owned.has(name)) owned.set(name, make());
      return owned.get(name);
    },
    _files: files,
    _unmount: () => {
      controller.abort();
      for (const fn of unmountHooks.splice(0)) fn();
      files.clear();
      fileReleaseHooks.length = 0;
      owned.clear();
    },
  };
}

function decodeHttpAnswer(writer) {
  const r = new WireReader(writer.done());
  const status = r.u16();
  const count = r.u32();
  const headers = [];
  for (let i = 0; i < count; i++) headers.push([r.str(), r.str()]);
  const body = r.bytes();
  return { status, headers, body };
}

function encodeHttpRequest({ method, url, headers = [], body = new Uint8Array(), timeoutMs = 0, maxBytes = 0 }) {
  const w = new WireWriter().str(method).str(url).u32(headers.length);
  for (const [k, v] of headers) w.str(k).str(v);
  return new WireReader(w.bytes(body).u64(timeoutMs).u64(maxBytes).done());
}

function streamOf(chunks, hooks = {}) {
  let index = 0;
  return {
    cancel: async () => { hooks.streamCancelled = (hooks.streamCancelled ?? 0) + 1; },
    getReader: () => ({
      read: async () => {
        if (index >= chunks.length) return { done: true, value: undefined };
        return { done: false, value: chunks[index++] };
      },
      cancel: async () => { hooks.readerCancelled = (hooks.readerCancelled ?? 0) + 1; },
      releaseLock: () => { hooks.released = (hooks.released ?? 0) + 1; },
    }),
  };
}

const http = loadFeature('www/features/http.js');
const media = loadFeature('www/features/media.js');
const cryptoFeature = loadFeature('www/features/crypto.js');

test('http: duplicate request headers are preserved with Headers', async () => {
  const realFetch = globalThis.fetch;
  let seenHeaders = null;
  globalThis.fetch = async (_url, opts) => {
    seenHeaders = opts.headers;
    return {
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    };
  };
  try {
    const args = encodeHttpRequest({
      method: 'POST',
      url: '/dup',
      headers: [['x-tag', 'alpha'], ['x-tag', 'beta']],
    });
    const res = decodeHttpAnswer(await http.effects.get('joy/http/send')(args, makeHost()));
    assert.equal(res.status, 200);
    assert.ok(seenHeaders instanceof Headers);
    assert.equal(seenHeaders.get('x-tag'), 'alpha, beta');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('http: request_bounded returns TooLarge (status 2) on content-length overflow and cancels body', async () => {
  const realFetch = globalThis.fetch;
  const hooks = {};
  globalThis.fetch = async () => ({
    status: 200,
    headers: new Headers({ 'content-length': '100' }),
    body: streamOf([new Uint8Array(100)], hooks),
  });
  try {
    const args = encodeHttpRequest({ method: 'GET', url: '/big-header', maxBytes: 16 });
    const res = decodeHttpAnswer(await http.effects.get('joy/http/send')(args, makeHost()));
    assert.equal(res.status, 2);
    assert.equal(hooks.streamCancelled, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('http: request_bounded returns TooLarge (status 2) on streaming overflow, cancels reader, and releases lock', async () => {
  const realFetch = globalThis.fetch;
  const hooks = {};
  globalThis.fetch = async () => ({
    status: 200,
    headers: new Headers(), // no content-length
    body: streamOf([new Uint8Array(6), new Uint8Array(6)], hooks),
  });
  try {
    const args = encodeHttpRequest({ method: 'GET', url: '/big-stream', maxBytes: 10 });
    const res = decodeHttpAnswer(await http.effects.get('joy/http/send')(args, makeHost()));
    assert.equal(res.status, 2);
    assert.equal(hooks.readerCancelled, 1);
    assert.equal(hooks.released, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('http: request_bounded returns full body when streaming chunks fit and releases lock', async () => {
  const realFetch = globalThis.fetch;
  const hooks = {};
  globalThis.fetch = async () => ({
    status: 200,
    headers: new Headers(),
    body: streamOf([new Uint8Array([1, 2]), new Uint8Array([3, 4])], hooks),
  });
  try {
    const args = encodeHttpRequest({ method: 'GET', url: '/fits', maxBytes: 4 });
    const res = decodeHttpAnswer(await http.effects.get('joy/http/send')(args, makeHost()));
    assert.equal(res.status, 200);
    assert.deepEqual([...res.body], [1, 2, 3, 4]);
    assert.equal(hooks.released, 1);
    assert.equal(hooks.readerCancelled, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('http: timeoutMs is clamped to 600_000 ms', async () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return realSetTimeout(fn, 1000, ...rest);
  };
  globalThis.fetch = async () => ({
    status: 200,
    headers: new Headers(),
    arrayBuffer: async () => new Uint8Array().buffer,
  });
  try {
    const args = encodeHttpRequest({ method: 'GET', url: '/slow', timeoutMs: 9_999_999_999 });
    const res = decodeHttpAnswer(await http.effects.get('joy/http/send')(args, makeHost()));
    assert.equal(res.status, 200);
    assert.deepEqual(delays, [600_000]);
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
  }
});

test('http: send_file validates start and len against file.size', async () => {
  const realFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called++;
    return { status: 200, headers: new Headers(), arrayBuffer: async () => new Uint8Array().buffer };
  };
  try {
    const host = makeHost();
    const { id } = host.addFile({ name: 'a.bin', type: 'application/octet-stream', size: 10, slice: () => ({}) });
    const makeArgs = (start, len) =>
      new WireReader(
        new WireWriter().str('POST').str('/u').u32(0).u32(id).u64(start).u64(len).u64(0).done(),
      );
    assert.equal(decodeHttpAnswer(await http.effects.get('joy/http/send_file')(makeArgs(11, 0), host)).status, 0);
    assert.equal(decodeHttpAnswer(await http.effects.get('joy/http/send_file')(makeArgs(5, 6), host)).status, 0);
    assert.equal(called, 0);
    assert.equal(decodeHttpAnswer(await http.effects.get('joy/http/send_file')(makeArgs(5, 5), host)).status, 200);
    assert.equal(called, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('http: unmountSignal aborts in-flight fetch', async () => {
  const realFetch = globalThis.fetch;
  let aborted = false;
  globalThis.fetch = (_url, opts) =>
    new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  try {
    const host = makeHost();
    const args = encodeHttpRequest({ method: 'GET', url: '/hang' });
    const pending = http.effects.get('joy/http/send')(args, host);
    host._unmount();
    const res = decodeHttpAnswer(await pending);
    assert.equal(aborted, true);
    assert.equal(res.status, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('runtime: unmount disconnects live IntersectionObservers even when DOM remains mounted', () => {
  const encoder = new TextEncoder();
  const mem = new WebAssembly.Memory({ initial: 1 });
  const u8 = new Uint8Array(mem.buffer);
  const marginBytes = encoder.encode('100px');
  const keyBytes = encoder.encode('k1');
  u8.set(marginBytes, 64);
  u8.set(keyBytes, 80);

  // Build MODE_FULL: OPEN("div"), VISIBLE("100px", "k1", 42), CLOSE.
  const tagBytes = encoder.encode('div');
  u8.set(tagBytes, 96);
  const cmd = [
    0, // MODE_FULL
    1, 0, 96, tagBytes.length, // OP_ELEMENT_OPEN raw sref "div"
    11, 0, 64, marginBytes.length, 0, 80, keyBytes.length, 42, // OP_VISIBLE
    2, // OP_ELEMENT_CLOSE
  ];
  const cmdView = new Uint32Array(mem.buffer, 256, cmd.length);
  cmdView.set(cmd);

  let disconnects = 0;
  const dom = {
    ...fakeDom,
    observeVisibility: () => () => { disconnects++; },
  };
  const exports = {
    memory: mem,
    cmd_ptr: () => 256,
    cmd_len: () => cmd.length,
    log_len: () => 0,
    log_clear: () => {},
    effects_len: () => 0,
    effects_clear: () => {},
    js_alloc: () => 512,
    start: () => {},
  };
  const root = new El('#root');
  const app = makeRuntime(exports, dom, root);
  app.start('');
  assert.equal(root.children.length, 1);
  assert.equal(disconnects, 0);
  app.unmount();
  assert.equal(root.children.length, 1, 'DOM stays mounted');
  assert.equal(disconnects, 1, 'observer disconnected on unmount');
});

test('media: release_file deletes from files and revokes cached object URL immediately', () => {
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  const revoked = [];
  let seq = 0;
  URL.createObjectURL = () => `blob:test/${++seq}`;
  URL.revokeObjectURL = (url) => revoked.push(url);
  try {
    const host = makeHost();
    const { id } = host.addFile({ name: 'memo.webm', type: 'audio/webm', size: 4 });
    const urlRes = new WireReader(
      media.effects.get('joy/media/object_url')(new WireReader(new WireWriter().u32(id).done()), host).done(),
    ).str();
    assert.equal(urlRes, 'blob:test/1');
    assert.ok(host.file(id) !== null);

    media.effects.get('joy/media/release_file')(new WireReader(new WireWriter().u32(id).done()), host);
    assert.equal(host.file(id), null);
    assert.deepEqual(revoked, ['blob:test/1']);

    // Unmount should not double-revoke an already released URL.
    host._unmount();
    assert.deepEqual(revoked, ['blob:test/1']);
  } finally {
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
  }
});

test('media: audio_summary rejects oversized files before arrayBuffer()', async () => {
  const host = makeHost();
  let readCalled = false;
  const { id } = host.addFile({
    name: 'huge.wav',
    type: 'audio/wav',
    size: 65 * 1024 * 1024,
    arrayBuffer: async () => { readCalled = true; return new ArrayBuffer(0); },
  });
  await assert.rejects(
    () => media.effects.get('joy/media/audio_summary')(new WireReader(new WireWriter().u32(id).u32(10).done()), host),
    (err) => err.name === 'QuotaExceededError',
  );
  assert.equal(readCalled, false);
});

test('media: record constructs MediaRecorder only once when min bitrate is set', () => {
  const realRecorder = globalThis.MediaRecorder;
  let constructed = 0;
  let seenOptions = null;
  globalThis.MediaRecorder = class {
    static isTypeSupported(t) { return t === 'audio/webm'; }
    constructor(_stream, options) {
      constructed++;
      seenOptions = options;
      this.audioBitsPerSecond = options.audioBitsPerSecond ?? 64000;
      this.state = 'inactive';
    }
    start() { this.state = 'recording'; }
  };
  try {
    const host = makeHost();
    const capture = host.own('capture', () => ({
      streams: new Map([[1, { stream: { getTracks: () => [] }, recorders: new Set() }]]),
      nextStreamId: 2,
      recorders: new Map(),
      nextRecorderId: 1,
    }));
    const args = new WireReader(new WireWriter().u32(1).str('').u32(128000).done());
    const out = new WireReader(media.effects.get('joy/media/record')(args, host).done()).u32();
    assert.equal(out, 1);
    assert.equal(constructed, 1);
    assert.equal(seenOptions.audioBitsPerSecond, 128000);
    assert.equal(capture.recorders.size, 1);
  } finally {
    globalThis.MediaRecorder = realRecorder;
  }
});

test('media: finish clears recorder handlers and chunks', async () => {
  const host = makeHost();
  const entry = {
    recorder: {
      mimeType: 'audio/webm',
      ondataavailable: () => {},
      onstop: null,
      onerror: null,
      stop() { queueMicrotask(() => this.onstop?.()); },
    },
    chunks: [new Blob(['hi'])],
    streamId: 1,
  };
  host.own('capture', () => ({
    streams: new Map([[1, { stream: { getTracks: () => [] }, recorders: new Set([1]) }]]),
    nextStreamId: 2,
    recorders: new Map([[1, entry]]),
    nextRecorderId: 2,
  }));
  const args = new WireReader(new WireWriter().u32(1).str('clip').done());
  await media.effects.get('joy/media/finish')(args, host);
  assert.equal(entry.recorder.ondataavailable, null);
  assert.equal(entry.recorder.onstop, null);
  assert.equal(entry.recorder.onerror, null);
  assert.equal(entry.chunks.length, 0);
});

test('crypto: digest_file rejects oversized file slices cleanly before arrayBuffer()', async () => {
  const host = makeHost();
  let readCalled = false;
  const { id } = host.addFile({
    name: 'huge.bin',
    type: 'application/octet-stream',
    size: 100 * 1024 * 1024,
    slice() { return this; },
    arrayBuffer: async () => { readCalled = true; return new ArrayBuffer(0); },
  });
  const args = new WireReader(new WireWriter().str('SHA-256').u32(id).u64(0).u64(0).done());
  assert.throws(
    () => cryptoFeature.effects.get('joy/crypto/digest_file')(args, host),
    (err) => err instanceof RangeError,
  );
  assert.equal(readCalled, false);

  // Out-of-bounds range is also rejected cleanly.
  const badRange = new WireReader(new WireWriter().str('SHA-256').u32(id).u64(90 * 1024 * 1024).u64(20 * 1024 * 1024).done());
  assert.throws(
    () => cryptoFeature.effects.get('joy/crypto/digest_file')(badRange, host),
    (err) => err instanceof RangeError,
  );
});

test('crypto: digest_file returns NO_REPLY when unmountSignal is aborted', async () => {
  const host = makeHost();
  let readCalled = false;
  const { id } = host.addFile({
    name: 'small.bin',
    type: 'application/octet-stream',
    size: 4,
    slice() { return this; },
    arrayBuffer: async () => { readCalled = true; return new Uint8Array([1, 2, 3, 4]).buffer; },
  });
  host._unmount();
  // Re-insert directly into files to test the abort guard itself.
  host._files.set(id, {
    name: 'small.bin',
    type: 'application/octet-stream',
    size: 4,
    slice() { return this; },
    arrayBuffer: async () => { readCalled = true; return new Uint8Array([1, 2, 3, 4]).buffer; },
  });
  const args = new WireReader(new WireWriter().str('SHA-256').u32(id).u64(0).u64(0).done());
  const out = cryptoFeature.effects.get('joy/crypto/digest_file')(args, host);
  assert.equal(out, NO_REPLY);
  assert.equal(readCalled, false);
});
