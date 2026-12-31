// Hashing with the browser's Web Crypto, for the platform's WebCrypto
// module: bytes the app sends, or a byte range of a browser-held file whose
// bytes never enter the app. The answer is the raw hash.
//
// Sections as in media.js: an app's runtime.js holds the ones its wasm uses.

//// effect joy/crypto/digest
defineEffect('joy/crypto/digest', async (args, host) => {
  const MAX_DIGEST_BYTES = 64 * 1024 * 1024;
  const algorithm = args.str();
  const data = args.bytes();
  if (data.byteLength > MAX_DIGEST_BYTES) {
    throw new RangeError(`digest input exceeds ${MAX_DIGEST_BYTES} bytes`);
  }
  if (host.unmountSignal?.aborted) return NO_REPLY;
  return new Uint8Array(await crypto.subtle.digest(algorithm, data));
});

//// helper digest_queue
// The apps with file digests waiting, in the order of their turns, and how many
// digests are reading or hashing now.
// A digest holds its whole slice in memory until the hash is done, so at
// most navigator.hardwareConcurrency run at once: an app that asks for
// every 16 MiB chunk of a 10 GB file at once then holds a few chunks, not
// the file. This is the one state apps on a page share, as the limit is on
// the machine and not on an app. Taking turns keeps an app's big file from
// holding up another app.
const digestQueues = [];
let digestsRunning = 0;

// A file's byte range as a Blob: len 0 means through the end of the file.
function sliceFile(file, start, len) {
  if (len > 0) return file.slice(start, start + len);
  return start > 0 ? file.slice(start) : file;
}

// Start queued digests while fewer than navigator.hardwareConcurrency run
// (read at each start, 4 where the browser does not say). A finished one
// makes room for the next, also when it failed.
function startDigests() {
  const limit = Math.max(1, globalThis.navigator?.hardwareConcurrency || 4);
  while (digestsRunning < limit && digestQueues.length > 0) {
    const queue = digestQueues.shift();
    const item = queue.shift();
    if (queue.length > 0) digestQueues.push(queue);
    if (!item) continue;
    const { slice, algorithm, signal, resolve, reject } = item;
    if (signal?.aborted) {
      resolve(NO_REPLY);
      continue;
    }
    digestsRunning++;
    slice
      .arrayBuffer()
      .then((buf) => (signal?.aborted ? NO_REPLY : crypto.subtle.digest(algorithm, buf)))
      .then((hash) => resolve(hash === NO_REPLY ? NO_REPLY : new Uint8Array(hash)), reject)
      .finally(() => {
        digestsRunning--;
        startDigests();
      });
  }
}

//// effect joy/crypto/digest_file needs digest_queue
defineEffect('joy/crypto/digest_file', (args, host) => {
  const MAX_DIGEST_BYTES = 64 * 1024 * 1024;
  const algorithm = args.str();
  const fileId = args.u32();
  const start = args.u64();
  const len = args.u64();
  const file = host.file(fileId);
  if (!file) throw new Error(`no file ${fileId}`);
  const fileSize = file.size ?? 0;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(len) ||
    start < 0 ||
    len < 0 ||
    start > fileSize ||
    (len > 0 && len > fileSize - start)
  ) {
    throw new RangeError('digest file range out of bounds');
  }
  const sliceSize = len > 0 ? len : fileSize - start;
  if (sliceSize > MAX_DIGEST_BYTES) {
    throw new RangeError(`digest slice exceeds ${MAX_DIGEST_BYTES} bytes`);
  }
  if (host.unmountSignal?.aborted) return NO_REPLY;
  return new Promise((resolve, reject) => {
    const queue = host.own('digests', () => {
      const waiting = [];
      host.onUnmount(() => {
        const turn = digestQueues.indexOf(waiting);
        if (turn >= 0) digestQueues.splice(turn, 1);
        for (const digest of waiting.splice(0)) digest.resolve(NO_REPLY);
      });
      return waiting;
    });
    if (queue.length === 0) digestQueues.push(queue);
    queue.push({ slice: sliceFile(file, start, len), algorithm, signal: host.unmountSignal, resolve, reject });
    startDigests();
  });
});
