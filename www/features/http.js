// HTTP for the platform's Http module: a request with a body the app
// sends, or with a byte range of a browser-held file the browser streams,
// whose bytes never enter the app.
//
// The answer is the status, the headers and the body. Status 0 is a request
// that never completed, 1 one that timed out, and 2 one whose response body
// exceeded its byte limit, which the platform turns into errors (real
// statuses start at 100), so a 4xx or 5xx answer is a response like any
// other.
//
// Sections as in media.js: an app's runtime.js holds the ones its wasm uses.

//// helper fetch_http
function readRequest(args) {
  const method = args.str();
  const url = args.str();
  const headers = new Headers();
  for (let n = args.u32(); n > 0; n--) headers.append(args.str(), args.str());
  return { method, url, headers };
}

function answer(status, headers, body) {
  const w = new WireWriter().u16(status).u32(headers.length);
  for (const [name, value] of headers) w.str(name).str(value);
  return w.bytes(body);
}

// Read the response body, enforcing maxBytes when > 0 via content-length
// pre-check and streaming reader cancellation. Returns null when exceeded.
async function readBody(resp, maxBytes) {
  if (!(maxBytes > 0)) return new Uint8Array(await resp.arrayBuffer());
  const lenHeader = resp.headers?.get?.('content-length');
  if (lenHeader !== null && lenHeader !== undefined) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      resp.body?.cancel?.().catch(() => {});
      return null;
    }
  }
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  const buf = new Uint8Array(await resp.arrayBuffer());
  return buf.byteLength > maxBytes ? null : buf;
}

// A timeout aborts the request and answers status 1, an oversized response
// answers 2, and any other network or body failure answers 0.
function fetchHttp({ method, url, headers }, body, timeoutMs, maxBytes = 0, unmountSignal = null) {
  const MAX_TIMEOUT_MS = 600_000;
  const opts = { method, headers };
  if (body !== null) opts.body = body;
  let timer = null;
  let timedOut = false;
  let onAbort = null;
  const clampedTimeout = timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : 0;
  const controller = clampedTimeout > 0 || unmountSignal ? new AbortController() : null;
  if (controller) {
    opts.signal = controller.signal;
    if (clampedTimeout > 0) {
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, clampedTimeout);
    }
    if (unmountSignal) {
      if (unmountSignal.aborted) {
        controller.abort();
      } else {
        onAbort = () => controller.abort();
        unmountSignal.addEventListener('abort', onAbort, { once: true });
      }
    }
  }
  return fetch(url, opts)
    .then(async (resp) => {
      const body = await readBody(resp, maxBytes);
      if (body === null) return answer(2, [], new Uint8Array());
      const respHeaders = resp.headers?.entries ? [...resp.headers.entries()] : [];
      return answer(resp.status, respHeaders, body);
    })
    .catch(() => answer(timedOut ? 1 : 0, [], new Uint8Array()))
    .finally(() => {
      if (timer !== null) clearTimeout(timer);
      if (onAbort !== null) unmountSignal.removeEventListener('abort', onAbort);
    });
}

//// effect joy/http/send needs fetch_http
defineEffect('joy/http/send', (args, host) => {
  const request = readRequest(args);
  const body = args.bytes();
  const timeoutMs = args.u64();
  const maxBytes = args.u64();
  return fetchHttp(request, body.length > 0 ? body : null, timeoutMs, maxBytes, host.unmountSignal);
});

//// effect joy/http/send_file needs fetch_http
defineEffect('joy/http/send_file', (args, host) => {
  const request = readRequest(args);
  const fileId = args.u32();
  const start = args.u64();
  const len = args.u64();
  const timeoutMs = args.u64();
  const file = host.file(fileId);
  if (!file) return answer(0, [], new Uint8Array()); // an unknown file never completes
  const fileSize = file.size ?? 0;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(len) ||
    start < 0 ||
    len < 0 ||
    start > fileSize ||
    (len > 0 && len > fileSize - start)
  ) {
    return answer(0, [], new Uint8Array());
  }
  const slice = len > 0 ? file.slice(start, start + len) : start > 0 ? file.slice(start) : file;
  return fetchHttp(request, slice, timeoutMs, 0, host.unmountSignal);
});
