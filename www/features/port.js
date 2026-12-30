// Ports to the page's own JavaScript, for the platform's Port module. The
// embedder registers outgoing handlers with app.onPort and sends incoming
// values with app.sendPort (see the runtime's mount handle), which reach the
// app through these effects.
//
// Sections as in media.js: an app's runtime.js holds the ones its wasm uses.

//// effect joy/port/send
defineEffect('joy/port/send', (args, host) => {
  const name = args.str();
  const value = args.str();
  const handler = host.outPort(name);
  if (handler) handler(value);
  else console.warn(`Joy: no JavaScript handler registered for port "${name}" (use app.onPort).`);
});

//// subscription joy/port/listen
defineSubscription('joy/port/listen', (args, host, emit) =>
  host.listenPort(args.str(), (value) => emit(new WireWriter().str(String(value)))));
