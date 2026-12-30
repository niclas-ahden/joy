// The media feature: what the platform's Media module asks the browser for.
// Capture (getUserMedia), loudness (an AnalyserNode), recording
// (MediaRecorder), decoding an audio file (decodeAudioData), object URLs and
// <audio>/<video> playback. The app owns all state and draws everything,
// these effects only report numbers and hand over files.
//
// Streams and recorders live on the host under ids the app holds in its model. A
// stream lives exactly as long as the app's Media.stream subscription, and
// closing it stops its tracks and discards its unfinished recordings.
//
// A failure is thrown with the browser's error name (NotAllowedError,
// NotFoundError, ...), which the platform turns into Media.Problem.
//
// Each `////` line starts a section: an `effect`, a `subscription` or a
// `helper`, with the helpers it needs. An app's runtime.js holds the
// sections of the effects its wasm uses and the helpers those
// need (see tools/runtime), so this file is never served whole.

//// helper named
// An error with a name the platform tells failures apart by.
function named(name, message) {
  const err = new Error(message);
  err.name = name;
  return err;
}

//// helper thousandths
function thousandths(v) {
  return Math.min(1000, Math.round(v * 1000));
}

//// helper audio_context needs named
function audioContext() {
  const AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!AudioContext) throw named('NotSupportedError', 'this browser has no Web Audio');
  return new AudioContext();
}

//// helper streams
// The app's streams and recordings:
//   streams: id -> { stream, recorders: Set(recorder id) }
//   recorders: id -> { recorder, chunks, streamId }
function captureOf(host) {
  return host.own('capture', () => ({ streams: new Map(), nextStreamId: 1, recorders: new Map(), nextRecorderId: 1 }));
}

function stopTracks(stream) {
  for (const track of stream.getTracks()) track.stop();
}

function discardRecording(capture, id) {
  const entry = capture.recorders.get(id);
  if (!entry) return;
  capture.recorders.delete(id);
  entry.recorder.ondataavailable = null;
  entry.recorder.onstop = null;
  entry.recorder.onerror = null;
  entry.chunks.length = 0;
  if (entry.recorder.state !== 'inactive') entry.recorder.stop();
}

// Stop the tracks and discard the recordings that were not finished.
function closeStream(capture, id) {
  const entry = capture.streams.get(id);
  if (!entry) return;
  for (const recorderId of entry.recorders) discardRecording(capture, recorderId);
  stopTracks(entry.stream);
  capture.streams.delete(id);
}

//// subscription joy/media/stream needs streams
// Ask for the devices, and report the stream's id once the user allows it,
// or the error's name. Closing before the answer lets the stream go at once.
defineSubscription('joy/media/stream', (args, host, emit) => {
  const audio = args.bool();
  const video = args.bool();
  const capture = captureOf(host);
  let closed = false;
  let id = 0;
  const devices = globalThis.navigator?.mediaDevices;
  if (!devices?.getUserMedia) {
    // Browsers leave mediaDevices out on pages that are not secure.
    const name = globalThis.isSecureContext === false ? 'SecurityError' : 'NotSupportedError';
    queueMicrotask(() => { if (!closed) emit(new WireWriter().u8(1).str(name)); });
    return () => { closed = true; };
  }
  devices.getUserMedia({ audio, video }).then(
    (stream) => {
      if (closed) return stopTracks(stream);
      id = capture.nextStreamId++;
      capture.streams.set(id, { stream, recorders: new Set() });
      emit(new WireWriter().u8(0).u32(id));
    },
    (err) => { if (!closed) emit(new WireWriter().u8(1).str(err?.name || 'Error')); },
  );
  return () => {
    closed = true;
    if (id !== 0) closeStream(capture, id);
  };
});

//// subscription joy/media/levels needs streams thousandths
// The loudest sample since the last report, in thousandths of full scale,
// every `interval_ms`. A frame loop keeps the loudest, so short peaks
// between reports are not lost. Nothing is reported for a closed stream or
// in a browser without Web Audio.
defineSubscription('joy/media/levels', (args, host, emit) => {
  const stream_id = args.u32();
  const interval_ms = args.u32();
  const entry = captureOf(host).streams.get(stream_id);
  const AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!entry || !AudioContext) return () => {};
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(entry.stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  let peak = 0;
  let frame = 0;
  const accumulate = () => {
    frame = requestAnimationFrame(accumulate);
    analyser.getByteTimeDomainData(samples);
    for (let i = 0; i < samples.length; i++) {
      const v = Math.abs(samples[i] - 128) / 128;
      if (v > peak) peak = v;
    }
  };
  accumulate();
  const timer = setInterval(() => {
    emit(new WireWriter().u16(thousandths(peak)));
    peak = 0;
  }, interval_ms);
  return () => {
    clearInterval(timer);
    cancelAnimationFrame(frame);
    source.disconnect();
    ctx.close()?.catch?.(() => {});
  };
});

//// effect joy/media/record needs streams named
// Start a MediaRecorder on an open stream. With no container asked for,
// prefer Opus in webm and leave the rest to the browser (Safari records
// mp4). A browser that would record below the floor is raised to it.
defineEffect('joy/media/record', (args, host) => {
  const stream_id = args.u32();
  const mime_type = args.str();
  const min_audio_bits_per_second = args.u32();
  const capture = captureOf(host);
  const entry = capture.streams.get(stream_id);
  if (!entry) throw named('InvalidStateError', 'the stream is closed');
  if (!globalThis.MediaRecorder) throw named('NotSupportedError', 'this browser cannot record');
  const options = {};
  if (mime_type !== '') {
    if (!MediaRecorder.isTypeSupported(mime_type)) throw named('NotSupportedError', `cannot record ${mime_type}`);
    options.mimeType = mime_type;
  } else if (MediaRecorder.isTypeSupported('audio/webm')) {
    options.mimeType = 'audio/webm';
  }
  if (min_audio_bits_per_second > 0) {
    options.audioBitsPerSecond = min_audio_bits_per_second;
  }
  const recorder = new MediaRecorder(entry.stream, options);
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
  recorder.start();
  const id = capture.nextRecorderId++;
  capture.recorders.set(id, { recorder, chunks, streamId: stream_id });
  entry.recorders.add(id);
  return new WireWriter().u32(id);
});

//// effect joy/media/finish needs streams named
// Stop a recording and hand it to the app as a file, its extension
// following the container the browser recorded in.
defineEffect('joy/media/finish', (args, host) => {
  const recorder_id = args.u32();
  const name = args.str();
  const capture = captureOf(host);
  const entry = capture.recorders.get(recorder_id);
  if (!entry) throw named('InvalidStateError', 'no such recording');
  capture.recorders.delete(recorder_id);
  capture.streams.get(entry.streamId)?.recorders.delete(recorder_id);
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      entry.recorder.ondataavailable = null;
      entry.recorder.onstop = null;
      entry.recorder.onerror = null;
      entry.chunks.length = 0;
    };
    entry.recorder.onerror = (e) => {
      cleanup();
      reject(e.error ?? named('UnknownError', 'recording failed'));
    };
    entry.recorder.onstop = () => {
      const mime = entry.recorder.mimeType || '';
      const [extension, type] =
        mime.includes('mp4') ? ['m4a', 'audio/mp4']
        : mime.includes('ogg') ? ['ogg', 'audio/ogg']
        : ['webm', 'audio/webm'];
      const file = new File(entry.chunks, `${name}.${extension}`, { type });
      cleanup();
      const added = host.addFile(file);
      resolve(new WireWriter().u32(added.id).str(added.name).str(added.mime).u64(added.size));
    };
    entry.recorder.stop();
  });
});

//// effect joy/media/audio_summary needs named thousandths audio_context
// An audio file's length and `peak_count` peaks in thousandths, evenly
// spread over it. A recorder's file often has no duration in its metadata
// (Chrome reports Infinity), so the decoded audio is the source of truth.
defineEffect('joy/media/audio_summary', async (args, host) => {
  const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
  const file_id = args.u32();
  const peak_count = args.u32();
  const file = host.file(file_id);
  if (!file) throw named('NotFoundError', 'no such file');
  if ((file.size ?? 0) > MAX_AUDIO_BYTES) {
    throw named('QuotaExceededError', `audio file exceeds ${MAX_AUDIO_BYTES} bytes`);
  }
  const ctx = audioContext();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(await file.arrayBuffer());
  } catch (err) {
    throw named('EncodingError', err?.message ?? 'the audio could not be decoded');
  } finally {
    ctx.close()?.catch?.(() => {});
  }
  const samples = decoded.getChannelData(0);
  const peaks = [];
  if (peak_count > 0 && samples.length > 0) {
    const perPeak = samples.length / peak_count;
    // Read every sample of a short file, but at most ~50 per peak of a long
    // one: a peak only needs to catch the loud parts.
    const stride = Math.max(1, Math.floor(perPeak / 50));
    for (let p = 0; p < peak_count; p++) {
      const end = Math.min(Math.floor((p + 1) * perPeak), samples.length);
      let peak = 0;
      for (let i = Math.floor(p * perPeak); i < end; i += stride) {
        const v = Math.abs(samples[i]);
        if (v > peak) peak = v;
      }
      peaks.push(thousandths(peak));
    }
  }
  return new WireWriter().i64(Math.round(decoded.duration * 1000)).u16s(peaks);
});

//// effect joy/media/object_url needs named
// The same file always gets the same URL, until the app is unmounted and its
// files are let go.
defineEffect('joy/media/object_url', (args, host) => {
  const file_id = args.u32();
  const file = host.file(file_id);
  if (!file) throw named('NotFoundError', 'no such file');
  const objectUrls = host.own('objectUrls', () => {
    const urls = new Map(); // file id -> object URL
    host.onFileRelease((id) => {
      const url = urls.get(id);
      if (url !== undefined) {
        URL.revokeObjectURL(url);
        urls.delete(id);
      }
    });
    host.onUnmount(() => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    });
    return urls;
  });
  let url = objectUrls.get(file_id);
  if (url === undefined) {
    url = URL.createObjectURL(file);
    objectUrls.set(file_id, url);
  }
  return new WireWriter().str(url);
});

//// effect joy/media/release_file
// Drop a browser-held file and revoke any cached object URL created for it.
defineEffect('joy/media/release_file', (args, host) => {
  host.releaseFile(args.u32());
});

//// helper media_element needs named
function mediaElement(selector, host) {
  const el = host.element(selector);
  if (!el) throw named('NotFoundError', `nothing on the page matches "${selector}"`);
  if (typeof el.play !== 'function') throw named('NotSupportedError', `"${selector}" is not an audio or video element`);
  return el;
}

//// effect joy/media/play needs media_element
defineEffect('joy/media/play', async (args, host) => {
  await mediaElement(args.str(), host).play();
});

//// effect joy/media/pause needs media_element
defineEffect('joy/media/pause', (args, host) => {
  mediaElement(args.str(), host).pause();
});

//// effect joy/media/seek needs media_element
defineEffect('joy/media/seek', (args, host) => {
  const el = mediaElement(args.str(), host);
  el.currentTime = args.u64() / 1000;
});
