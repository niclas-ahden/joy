// Joy runtime: drive the WASM loop and paint its command buffer into the DOM.
//
// The host renders internally (start()/dispatch()/dispatch_value() fill the
// command buffer). The first paint is a full build, or, when mounted with
// `hydrate: true`, a claim walk over the server-rendered DOM (see "Hydration"
// below). Later paints are diffs: the host emits patch ops addressing nodes
// by their pre-order index, which the runtime tracks in a retained `nodeList`.
//
// The node list comes from the ops alone, never from reading the DOM back:
// browser extensions and embedded widgets put nodes of their own among the
// app's (a video speed control next to a <video>, a password manager's icon
// next to an input, a map drawn into a container), and a list re-read from
// the DOM would count them, so every later index would point at the wrong
// node. The runtime only ever touches its own nodes: it inserts next to them,
// removes them by reference and leaves everything else where it is.
//
// Command buffer: word 0 is the mode; the rest are ops.
//   MODE_FULL (0): build ops build the whole tree
//   MODE_PATCH (1): patch ops mutate the existing DOM
// Build ops:
//   OPEN(1) tag | CLOSE(2) | TEXT(3) str
//   MSG_EVENT(4) name pd sp handler_id | ATTR(7) key val
//   BOOL_ATTR(8) key flag | VALUE_EVENT(9) name prop pd sp handler_id
//   KEY_EVENT(13) name pd sp handler_id n_keys (key)* | VISIBLE(11) margin key handler_id
//   POINTER_EVENT(14) name pd sp handler_id | FILE_EVENT(15) handler_id
// Tag/attr/event names and attr values are srefs (interned string refs, see
// `sref` below). Text content and key filters are raw (ptr, len) pairs.
// Patch ops, all addressing nodes by their index before the paint:
//   SET_TEXT(5) idx str
//   REPLACE(6) idx old_span n_words <build ops...>, which swaps the node, the
//     first of the old_span nodes its subtree takes in pre-order, for a fresh
//     subtree
//   PATCH_ATTRS(10) idx n_words <attr ops...>, a host-computed diff whose
//     ops also include REMOVE_ATTR(17) key | REMOVE_EVENT(18) name |
//     REMOVE_VIS(19). Removal names are embedded in the buffer (len word +
//     packed bytes), not (ptr, len) references
//   REORDER(12) parent_idx old_span n_children n_kept n_removed (start)*
//     <descriptors...>, which rewrites a child list. old_span is how many
//     nodes the old children take in pre-order, and each `start` is the index
//     of an old child to remove. One descriptor per child of the new list, in
//     order:
//       STAY(0) start count | MOVE(1) start count | NEW(2) n_words <build ops...>
//     where a kept child is the subtree of `count` nodes at index `start`.
//     STAY nodes are already in relative order (the host's LIS pass
//     guarantees it), so only MOVE/NEW nodes are (re)inserted. A REORDER
//     comes before the ops inside the children it keeps.
// A handler_id is an opaque u32 the host mints per handler (a boxed Roc
// message, a boxed Str -> msg decoder for value events, or a boxed
// KeyEvent -> msg decoder for key events); the runtime never interprets it,
// only passes it back. Handler ids are refreshed by PATCH_ATTRS on every
// re-render, because the boxes are new each render.
const OP_ELEMENT_OPEN = 1;
const OP_ELEMENT_CLOSE = 2;
const OP_TEXT = 3;
const OP_MSG_EVENT = 4;
const OP_SET_TEXT = 5;
const OP_REPLACE = 6;
const OP_ATTR = 7;
const OP_BOOL_ATTR = 8;
const OP_VALUE_EVENT = 9;
const OP_PATCH_ATTRS = 10;
const OP_VISIBLE = 11;
const OP_REORDER = 12;
const OP_KEY_EVENT = 13;
const OP_POINTER_EVENT = 14;
const OP_FILE_EVENT = 15;
const OP_REFRESH_HANDLERS = 16;
const OP_REMOVE_ATTR = 17;
const OP_REMOVE_EVENT = 18;
const OP_REMOVE_VIS = 19;
const REORDER_STAY = 0;
const REORDER_MOVE = 1;
const REORDER_NEW = 2;
const MODE_FULL = 0;
const MODE_PATCH = 1;

// --- Namespaces ---
//
// A server-rendered page goes through the HTML parser, which puts <svg> and
// everything under it in the SVG namespace, <math> in MathML's, and fixes
// the case of the SVG names it lowercased on the way in (viewbox becomes
// viewBox, lineargradient becomes linearGradient). A client build has to end
// up with the same nodes, or an icon the client draws after boot is an
// unknown HTML element that renders nothing, and a claimed page would not
// match a fresh one. So the runtime follows the parser's rules for
// well-formed markup: which namespace a child gets from its parent, and
// which names it adjusts. Markup the parser restructures (a <div> inside
// <svg> breaks out of it) is a view bug, and the claim walk reports it as a
// mismatch like any other.
//
// Namespaces travel as the keys 'html', 'svg' and 'math'. The adapter maps
// them to URIs (see browserDom).
export const NS = {
  html: 'http://www.w3.org/1999/xhtml',
  svg: 'http://www.w3.org/2000/svg',
  math: 'http://www.w3.org/1998/Math/MathML',
  xlink: 'http://www.w3.org/1999/xlink',
  xml: 'http://www.w3.org/XML/1998/namespace',
  xmlns: 'http://www.w3.org/2000/xmlns/',
};

// The namespace an element named `tag` starts when its parent is HTML (or an
// integration point that hands its children back to HTML).
function rootNs(tag) {
  if (tag === 'svg') return 'svg';
  if (tag === 'math') return 'math';
  // Views spell tags in lowercase, so the case-folding compare only runs for
  // the two lengths that could still match.
  if (tag.length === 3 || tag.length === 4) {
    const t = tag.toLowerCase();
    if (t === 'svg') return 'svg';
    if (t === 'math') return 'math';
  }
  return 'html';
}

// SVG elements whose children are HTML again, and MathML's text elements,
// whose children are HTML except for the two MathML glyph elements.
const SVG_HTML_POINTS = new Set(['foreignobject', 'desc', 'title']);
const MATH_TEXT_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);

// The namespace of an element named `tag` whose parent has namespace `pNs`
// and lowercased tag `pTag`. `encoding` is the parent's encoding attribute,
// which matters only for MathML's annotation-xml: its children are HTML
// when it says it carries HTML.
export function childNamespace(pNs, pTag, tag, encoding = null) {
  if (pNs === 'html') return rootNs(tag);
  if (pNs === 'svg') return SVG_HTML_POINTS.has(pTag) ? rootNs(tag) : 'svg';
  const t = tag.toLowerCase();
  if (MATH_TEXT_POINTS.has(pTag)) return t === 'mglyph' || t === 'malignmark' ? 'math' : rootNs(tag);
  if (pTag === 'annotation-xml') {
    const enc = (encoding ?? '').toLowerCase();
    if (enc === 'text/html' || enc === 'application/xhtml+xml') return rootNs(tag);
    return t === 'svg' ? 'svg' : 'math';
  }
  return 'math';
}

// The parser's "adjust SVG tag names" table: lowercased name to the name an
// SVG element actually has.
const SVG_TAGS = new Map([
  'altGlyph', 'altGlyphDef', 'altGlyphItem', 'animateColor', 'animateMotion', 'animateTransform',
  'clipPath', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feConvolveMatrix',
  'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight', 'feDropShadow', 'feFlood', 'feFuncA',
  'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur', 'feImage', 'feMerge', 'feMergeNode',
  'feMorphology', 'feOffset', 'fePointLight', 'feSpecularLighting', 'feSpotLight', 'feTile',
  'feTurbulence', 'foreignObject', 'glyphRef', 'linearGradient', 'radialGradient', 'textPath',
].map((name) => [name.toLowerCase(), name]));

// The name an element gets in namespace `ns`: HTML and MathML names are
// lowercase, SVG names go through the table.
export function foreignTagName(ns, tag) {
  const t = tag.toLowerCase();
  return ns === 'svg' ? SVG_TAGS.get(t) ?? t : t;
}

// The parser's "adjust SVG attributes" table, its one MathML adjustment, and
// its "adjust foreign attributes" table (the prefixed names that live in the
// XLink, XML and XMLNS namespaces), for both SVG and MathML elements.
const SVG_ATTRS = new Map([
  'attributeName', 'attributeType', 'baseFrequency', 'baseProfile', 'calcMode', 'clipPathUnits',
  'diffuseConstant', 'edgeMode', 'filterUnits', 'glyphRef', 'gradientTransform', 'gradientUnits',
  'kernelMatrix', 'kernelUnitLength', 'keyPoints', 'keySplines', 'keyTimes', 'lengthAdjust',
  'limitingConeAngle', 'markerHeight', 'markerUnits', 'markerWidth', 'maskContentUnits', 'maskUnits',
  'numOctaves', 'pathLength', 'patternContentUnits', 'patternTransform', 'patternUnits', 'pointsAtX',
  'pointsAtY', 'pointsAtZ', 'preserveAlpha', 'preserveAspectRatio', 'primitiveUnits', 'refX', 'refY',
  'repeatCount', 'repeatDur', 'requiredExtensions', 'requiredFeatures', 'specularConstant',
  'specularExponent', 'spreadMethod', 'startOffset', 'stdDeviation', 'stitchTiles', 'surfaceScale',
  'systemLanguage', 'tableValues', 'targetX', 'targetY', 'textLength', 'viewBox', 'viewTarget',
  'xChannelSelector', 'yChannelSelector', 'zoomAndPan',
].map((name) => [name.toLowerCase(), name]));
const FOREIGN_ATTRS = new Map([
  ...['actuate', 'arcrole', 'href', 'role', 'show', 'title', 'type'].map((l) => [`xlink:${l}`, NS.xlink]),
  ['xml:lang', NS.xml],
  ['xml:space', NS.xml],
  ['xmlns', NS.xmlns],
  ['xmlns:xlink', NS.xmlns],
]);

// How an attribute named `key` is stored on an element in namespace `ns`:
// { name, ns } where `name` is the qualified name the element reports (what
// getAttribute and getAttributeNames use) and `ns` is the attribute's own
// namespace URI, null for the plain ones. HTML elements need none of this
// (the DOM lowercases their names itself), so callers skip it for them.
const foreignAttrCache = { svg: new Map(), math: new Map() };
export function foreignAttr(ns, key) {
  const cache = foreignAttrCache[ns];
  let a = cache.get(key);
  if (a === undefined) {
    const lower = key.toLowerCase();
    const attrNs = FOREIGN_ATTRS.get(lower) ?? null;
    const name = attrNs !== null ? lower
      : ns === 'svg' ? SVG_ATTRS.get(lower) ?? lower
      : lower === 'definitionurl' ? 'definitionURL' : lower;
    a = { name, ns: attrNs };
    cache.set(key, a);
  }
  return a;
}

// `dom` interface:
//   createElement(tag, ns) -> node, ns being 'html', 'svg' or 'math'
//   nsOf(node) -> the element's namespace key
//   parentOf(node) -> node | null
//   createText(s) -> node
//   fragment() -> node
//   append(parent, child)
//   clear(node)
//   on(node, event, fn)
//   setText(textNode, s)
//   childrenOf(node) -> node[]
//   childCount(node) -> how many children it has, the app's and others'
//   replaceNode(old, new), nothing when `old` has no parent
//   insertBefore(parent, node, anchorOrNull)
//   remove(node), nothing when it has no parent
//   setAttr(node, k, v)
//   removeAttr(node, k, exact)
//   eventProp(domEvent, prop) -> string
//   eventKeyInfo(domEvent) -> {key, code, ctrl, shift, alt, meta, repeat}
//   eventPointerInfo(domEvent) -> {clientX..offsetY, button, buttons, ctrl..meta}
//   eventFile(domEvent) -> File | null
//   showModal(sel, within)
//   closeModal(sel, within)
//   setTitle(s)
//   scrollTo(x, y), in CSS pixels
//   clickedAttr(domEvent, k) -> the value of k on the event's target or its
//     nearest ancestor that has it, or null
//   textOf(sel, within) -> the text content of the element sel matches, or null
//   elementTag(node) -> tag | null
//   getAttr(node, k, exact) -> string | null
//   (exact: k is a qualified name as attrNames reports it, not a view's)
//   getProp(node, k)
//   setProp(node, k, v)
//   radioGroup(node) -> node[]
//   checkNodes(root, nodes), optional: called after every paint with the
//     runtime's node list, for a test adapter to hold against its tree
// Hydration additionally needs (only checked when `hydrate` is set):
//   textValue(node) -> string | null
//   splitText(textNode, offset) -> the new following text node
//   attrNames(node) -> the qualified names of the attributes it carries
//   attrName(node, k) -> the qualified name setAttr(node, k) would store
//   userChanged(control) -> whether the user changed the form control
//   controlState(control) -> its live state
//   restoreControlState(control, s)
//   clearParsedTemplate(node), optional (see hydrateRange)
//   watchOthers(root), optional: start recording the changes others make
//     under `root` and return { take() }, which stops and returns them as
//     { nodes, attrs, texts, cut } (see mount and browserDom.watchOthers)
//
// `others` is the handle watchOthers returned when mount started it, or null.
//
// This file is what an app ships, as written. Hot reloading only adds to it, in
// the runtime.js ./joy dev serves: www/hot-seams.js goes in at the two `hot:`
// comments (see JoyRuntime.hot in tools/runtime). All it asks of this file is
// that the functions it wraps are function declarations, that what it shares
// between wasm instances is `let`, and that dispatches pass along where they
// came from, which only it reads.
export function makeRuntime(exports, dom, root, hydrate = false, others = null) {
  const { memory } = exports;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let nodeList = []; // DOM nodes in pre-order, matching the host's node indices

  // Armed by mount({hydrate: true}) and spent on the first full paint: that
  // one paint claims the server-rendered nodes instead of building fresh
  // ones. A later MODE_FULL (there is none today) would rebuild normally.
  let hydrateFirstPaint = !!hydrate;
  // The adapter methods that only some paths reach are checked up front,
  // so a custom adapter fails at mount rather than at the first event
  // (restoreControl) or the first claim.
  const needed = ['elementTag', 'getAttr', 'getProp', 'setProp', 'radioGroup', 'nsOf', 'parentOf', 'remove', 'childCount'];
  if (hydrate) {
    needed.push('textValue', 'splitText', 'attrNames', 'attrName', 'userChanged', 'controlState', 'restoreControlState');
  }
  for (const m of needed) {
    if (typeof dom[m] !== 'function') {
      throw new TypeError(`mount: the dom adapter needs ${m}(), see the \`dom\` interface notes`);
    }
  }

  // Set by hydrateRange while it applies the attribute ops of a node it
  // claimed: that node's frame, which collects the keys the view declares
  // so the claim can compare them with the markup and sweep what the view
  // never declared. Null everywhere else, including the fresh nodes a claim
  // builds to repair a mismatch.
  let claimFrame = null;

  // Form controls whose state the user changed before the app booted, in
  // claim order. The claim keeps what they typed or picked, and start()
  // delivers it to the app's handlers once the first render is on the page.
  let typedAhead = [];

  // The first repair hydrateRange had to make, kept for one console.warn
  // after the walk: a mismatch means the server and the client disagree
  // about the first render, which the page recovers from (the mismatched
  // nodes are rebuilt) but the developer should hear about.
  let hydrateMismatch = null;
  const noteMismatch = (what) => { hydrateMismatch ??= what; };

  // What others changed under the root while the app loaded (see mount),
  // held for the claim walk only: the nodes they added, the attributes they
  // set (node -> qualified names), the text nodes whose text they changed
  // and the parents they took nodes of the page out of. None of it is the
  // server's, so none of it is a mismatch.
  let othersSeen = null;
  // Whether others took nodes of the page out of `parent` while the app
  // loaded, to put their own in their place (a translation for a text, a
  // wrapper around a video) or to move them somewhere else.
  const cutByOthers = (parent) => othersSeen !== null && othersSeen.cut?.has(parent) === true;
  // A node others added under `parent`, unless they also took the page's own
  // out of it: there it stands in for a node of the page and goes like any
  // node the ops do not expect, while the app's own takes the place back.
  // Kept, it would leave the page with both, the translation next to the
  // text, the wrapper's video next to the app's.
  const addedByOthers = (node, parent) => othersSeen !== null && othersSeen.nodes.has(node) && !cutByOthers(parent);
  const attrByOthers = (node, name) => othersSeen !== null && othersSeen.attrs.get(node)?.has(name) === true;
  const textByOthers = (node) => othersSeen !== null && othersSeen.texts.has(node);

  // The walk's outcome, readable through the app handle's hydration() so a
  // test or a monitor can assert on it instead of scraping the console:
  // null until the claim walk has run (always, without `hydrate`), then
  // { claimed, mismatch }. `claimed` is false when the root was empty and
  // the walk was a plain build. `mismatch` repeats the warning's cause, or
  // null for a clean claim.
  let hydrateOutcome = null;

  const words = () => new Uint32Array(memory.buffer, exports.cmd_ptr(), exports.cmd_len());

  // One persistent view over the whole linear memory, refreshed when a
  // memory.grow detaches it (the old buffer's views read as length 0). The
  // memory.buffer getter and a fresh subview per string are real costs at
  // this call rate.
  let memU8 = new Uint8Array(memory.buffer);
  const mem = () => {
    if (memU8.byteLength === 0) memU8 = new Uint8Array(memory.buffer);
    return memU8;
  };

  // Most protocol strings are short (tags, attribute names, row-sized text),
  // and TextDecoder's per-call overhead dwarfs the decode at those sizes, so
  // short ASCII runs decode by hand and only long or non-ASCII strings pay
  // for the decoder.
  const str = (ptr, len) => {
    const m = mem();
    if (len > 64) return decoder.decode(m.subarray(ptr, ptr + len));
    let out = '';
    for (let i = 0; i < len; i++) {
      const b = m[ptr + i];
      if (b > 0x7f) return decoder.decode(m.subarray(ptr, ptr + len));
      out += String.fromCharCode(b);
    }
    return out;
  };

  // Interned protocol strings by host-assigned id. Tag/attribute/event names
  // and attribute values arrive as "srefs": [0, ptr, len] raw, [id<<2|1] a
  // known id, [id<<2|3, ptr, len] a new id to decode once and remember. The
  // decoded string lands in `srefVal` and the call returns the next word
  // index, so the hot path allocates nothing.
  const strings = [];
  let srefVal = '';
  function sref(w, i) {
    const head = w[i++];
    const tag = head & 3;
    if (tag === 1) {
      srefVal = strings[head >> 2];
      return i;
    }
    const s = str(w[i++], w[i++]);
    if (tag === 3) strings[head >> 2] = s;
    srefVal = s;
    return i;
  }

  // JS handlers for outgoing ports (via app.onPort): name -> function.
  let outPorts = new Map();

  // Stop functions for active subscriptions, keyed by the host's sub id.
  // The host owns the lifecycle: start/stop effects arrive whenever the
  // app's declared subscription set changes.
  const subCleanups = new Map();

  // User-picked File objects (from file inputs with an on_file handler, or
  // handed to the app by a feature), keyed by the id minted when it was
  // dispatched. The bytes stay on the JS side, and features reference them
  // by id (see featureHost).
  let files = new Map();
  let fileIds = { next: 1 };

  // Per-node handler bookkeeping. Attribute state needs no record here: the
  // host diffs the attribute lists itself and PATCH_ATTRS arrives as precise
  // set/remove ops. Event listeners are bound once per (node, event) and
  // look their current handler up here, so re-renders never re-bind. A
  // removed handler leaves a null tombstone (the DOM listener stays attached
  // but inert), which stops a later re-add from binding a second listener.
  // An expando symbol rather than a WeakMap: property access is several
  // times cheaper, and create-heavy paints hit this per handler element.
  const EVENTS = Symbol('joyEvents'); // node[EVENTS]: Map(name -> {kind, id, ...} | null)
  const eventsFor = (node) => (node[EVENTS] ??= new Map());
  // The boolean live props the view declares on a node, recorded as their
  // attribute ops are applied: node[LIVE] = {checked, selected} holding the
  // declared true/false. A declared-false checkbox and one the view never
  // mentions look the same in the DOM (no attribute), and only the declared
  // one may be pinned back by restoreControl.
  const LIVE = Symbol('joyLive');

  // After an event from `node`, pin its live properties back to what the
  // view declares. The differ writes `value`, `checked` and `selected` only
  // when the view changes them, while typing and clicking change the DOM
  // property without touching the view. So a dispatch whose update rejects
  // the input, leaving the view as it was, would otherwise leave the
  // property showing what the model refused. The `value` attribute is the
  // view's truth (setAttr writes both), the bool props come from node[LIVE].
  // Writes happen only on drift: the common accepted keystroke, whose
  // render already wrote the new value, costs a read here. A write keeps
  // the caret where the user had it (see writeValue in browserDom). A
  // radio's group-mates and a select's options change state
  // without an event of their own, so they are pinned with the element
  // that fired. Running after the dispatch, this also covers inputs inside
  // a lazy region the render skipped.
  const CONTROLS = new Set(['input', 'textarea', 'select']);
  function pinProp(node, k, want) {
    if (dom.getProp(node, k) !== want) dom.setProp(node, k, want);
  }
  function pinChecked(node) {
    const declared = node[LIVE]?.checked;
    if (declared !== undefined) pinProp(node, 'checked', declared);
  }
  function pinOptions(node) {
    for (const c of dom.childrenOf(node)) {
      const declared = c[LIVE]?.selected;
      if (declared !== undefined) pinProp(c, 'selected', declared);
      else if (dom.elementTag(c) === 'optgroup') pinOptions(c);
    }
  }
  function restoreControl(node) {
    const tag = dom.elementTag(node);
    if (!CONTROLS.has(tag)) return;
    const value = dom.getAttr(node, 'value');
    if (value !== null) pinProp(node, 'value', value);
    if (tag === 'input') {
      pinChecked(node);
      if (node[LIVE]?.checked !== undefined && dom.getAttr(node, 'type') === 'radio') {
        for (const mate of dom.radioGroup(node)) if (mate !== node) pinChecked(mate);
      }
    } else if (tag === 'select') {
      pinOptions(node);
    }
  }
  // Visibility observers are rare, so their state lives off to the side
  // instead of widening every node's record.
  const nodeVis = new WeakMap(); // node -> { margin, key, id, disconnect }

  // Live visibility observers. cleanupSubtree exists only to disconnect
  // these, and most apps never use on_visible, so the count lets every
  // discard-time subtree walk be skipped outright.
  let visCount = 0;

  // Attach or re-arm a visibility observer. A fresh observer reports the
  // current intersection state, so recreating it when the rearm key changes
  // re-checks visibility (see Attribute.on_visible in the platform), unless
  // `seen` says the app has had that report already (see `adopt`).
  function setVisibility(node, margin, key, id) {
    const v = nodeVis.get(node);
    if (v && v.margin === margin && v.key === key) {
      v.id = id; // same observer, refreshed handler
      return;
    }
    if (v) { v.disconnect(); visCount--; }
    const disconnect = dom.observeVisibility(node, margin, () => {
      const cur = nodeVis.get(node);
      if (cur) dispatch(cur.id, node);
    });
    nodeVis.set(node, { margin, key, id, disconnect });
    visCount++;
  }


  // The one listener function every binding shares: the node and event name
  // arrive as currentTarget and type, so binding allocates no closure.
  //
  // An event that bubbles passes every handler on its way up, and each was
  // written for the view the event happened in. So when it reaches the first,
  // the listener takes them all as they are then (`way`), and they run
  // together before the view is rendered again (see `deliverAll`). Run one at a
  // time, the first would render a new view before the event reached the
  // second, whose element would by then hold the handler of whatever that
  // view shows there, or be gone with its handler freed. On the rest of its
  // way the event only does what each element said about its propagation.
  const TAKEN = Symbol('joyTaken'); // domEvent[TAKEN]: the handlers on its way
  const domListener = (domEvent) => {
    // Patching the DOM can itself fire events synchronously: hiding or
    // removing a focused element fires blur before the patch finishes.
    // Dispatching mid-paint would re-enter the host against a nodeList
    // that no longer matches the DOM (and a handler id the host already
    // dropped), corrupting the page. Such events are echoes of the state
    // change being painted, so they are dropped, not deferred.
    if (painting) return;
    const node = domEvent.currentTarget;
    const taken = domEvent[TAKEN];
    if (taken !== undefined) {
      for (const passed of taken) {
        if (passed.node === node) {
          if (passed.d.stopPropagation) domEvent.stopPropagation?.();
          break;
        }
      }
      return;
    }
    const d = node[EVENTS]?.get(domEvent.type);
    if (!d) return; // handler was removed by a later patch
    // Stopping propagation is about this element swallowing the event, not
    // about which msg it produces, so it runs before any per-kind work and
    // independently of preventDefault. Every handler kind carries both flags
    // except file, where they read as undefined.
    if (d.stopPropagation) domEvent.stopPropagation?.();
    const way = [{ node, d }];
    if (domEvent.bubbles && !d.stopPropagation) {
      for (let up = dom.parentOf(node); up != null && up !== root; up = dom.parentOf(up)) {
        const above = up[EVENTS]?.get(domEvent.type);
        if (above === undefined || above === null) continue;
        way.push({ node: up, d: above });
        if (above.stopPropagation) break;
      }
    }
    domEvent[TAKEN] = way;
    const fires = [];
    for (const passed of way) {
      const fire = prepare(domEvent, passed.node, passed.d);
      if (fire) fires.push(fire);
    }
    if (fires.length === 0) return;
    // An event that arrives while the host is busy, like the blur and the
    // focus an effect sets off, waits for the step in progress and runs
    // straight after it, while the view is still the one it happened in.
    if (stepping) arrived.push(...fires);
    else run(() => deliverAll(fires, domEvent));
  };

  // What one handler takes from an event, read while the event is here, or
  // null when the handler lets it pass. preventDefault is per kind because a
  // key handler's filter runs first: an unmatched key passes through with
  // its browser default intact.
  function prepare(domEvent, node, d) {
    const fire = { domEvent, node, d, input: undefined, pin: true };
    if (d.kind === 'msg') {
      // A click on a link with a modifier key or another button asks the
      // browser for a new tab, a new window or a download. A handler that
      // takes a link's clicks for itself leaves those to the browser.
      if (d.preventDefault && domEvent.type === 'click' && node.localName === 'a' && (domEvent.ctrlKey || domEvent.metaKey || domEvent.shiftKey || domEvent.altKey || domEvent.button > 0)) return null;
    } else if (d.kind === 'key') {
      fire.input = dom.eventKeyInfo(domEvent);
      if (!hears(d.keys, fire.input.key)) return null;
    } else if (d.kind === 'pointer') {
      fire.input = dom.eventPointerInfo(domEvent);
    } else if (d.kind === 'file') {
      fire.input = dom.eventFile(domEvent);
      if (!fire.input) return null; // clearing the input is not a pick
      fire.pin = false; // a file input's value is the pick itself, never pinned
    } else {
      fire.input = dom.eventProp(domEvent, d.prop);
      // Text under IME composition is provisional, and writing the property
      // would end the composition, so a composing input leaves the pin to
      // compositionend (bound next to every on_input, see setHandler).
      if (domEvent.isComposing) fire.pin = false;
    }
    if (d.preventDefault) domEvent.preventDefault?.(); // e.g. on_submit
    return fire;
  }

  // Hand the host what a handler took. Each dispatch also gets where it came
  // from, which the runtime itself has no use for, but Joy's dev module
  // records it (see `ops`).
  function deliver(fire, from) {
    const { d, input } = fire;
    if (d.kind === 'msg') dispatch(d.id, from);
    else if (d.kind === 'key') dispatchKey(d.id, input, from);
    else if (d.kind === 'pointer') dispatchPointer(d.id, input, from);
    else if (d.kind === 'file') dispatchFile(d.id, input, from);
    else dispatchValue(d.id, input, from);
  }

  // Run what the handlers of an event took, or of the events that arrived
  // during one step. One runs as it is. Several run with the render held, so
  // each update gets the message its handler had in the view the event
  // happened in, and the view is rendered and painted once after the last.
  // `here` is the event when this runs inside its own listener.
  function deliverAll(fires, here) {
    if (fires.length === 1 && here !== undefined) {
      deliver(fires[0], here);
    } else {
      together(() => {
        fires.forEach((fire, i) => deliver(fire, { currentTarget: fire.node, type: fire.domEvent.type, together: i > 0 }));
      });
    }
    for (const fire of fires) {
      if (!fire.pin) continue;
      restoreControl(fire.node);
      pinTarget(fire.domEvent, fire.node);
    }
  }
  // Whether a key filter lets `key` through: an empty one lets every key.
  const hears = (keys, key) => keys.length === 0 || keys.includes(key);

  // A handler on a wrapper sees a control's event as it bubbles up, so the
  // control the user changed is the event's target, not the node the
  // handler sits on. It is pinned too, but only after the events that
  // report a control's new state. A click, a key or a pointer event that
  // only bubbles through a control leaves the control alone.
  const PIN_TARGET = new Set(['input', 'change', 'compositionend']);
  function pinTarget(domEvent, node) {
    const target = domEvent.target;
    if (target != null && target !== node && PIN_TARGET.has(domEvent.type)) restoreControl(target);
  }
  // Engines disagree on the order at the end of a composition. Chromium
  // fires the last `input` (isComposing) before compositionend. Firefox
  // fires compositionend first and the `input` carrying the text after it,
  // and Playwright's fill on Firefox takes that ending with no `input`
  // during the composition at all. Either way an `input` delivers the
  // committed text, so compositionend delivers nothing itself, which would
  // hand the app every composition twice. It only owes the pin a composing
  // input skips, and runs it once the current task is over: after a
  // trailing input has delivered what it carries, since pinning first would
  // revert text the app has not seen.
  const compositionListener = (domEvent) => {
    const node = domEvent.currentTarget;
    setTimeout(() => {
      if (!alive) return;
      restoreControl(node);
      pinTarget(domEvent, node);
    });
  };

  function setHandler(node, name, desc) {
    const m = eventsFor(node);
    if (!m.has(name)) {
      dom.on(node, name, domListener);
      if (name === 'input' && desc.kind === 'value') dom.on(node, 'compositionend', compositionListener);
    }
    m.set(name, desc);
  }

  // Attributes the view is not allowed to set: `on*` attributes execute
  // their value as script, and `javascript:` URLs execute on click. Views
  // routinely interpolate user data into attribute values, so the runtime is
  // the layer that refuses these (real event handlers go through the typed
  // event ops, never through string attributes).
  const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);
  function attrAllowed(k, v) {
    const key = k.toLowerCase();
    if (key.startsWith('on')) return false;
    if (URL_ATTRS.has(key)) {
      // Browsers strip control chars and whitespace when parsing the scheme.
      const scheme = v.replace(/[\u0000-\u0020]/g, '').toLowerCase();
      if (scheme.startsWith('javascript:')) return false;
    }
    return true;
  }

  // Attribute values in mismatch reports, cut so one long URL or style
  // cannot flood the console.
  const clip = (s) => JSON.stringify(s.length > 60 ? `${s.slice(0, 57)}...` : s);

  // The claim side of an attribute op on a server-rendered node. The server
  // rendered the same view, so the markup should already carry the value:
  // a match costs a read, and anything else is rewritten to what the view
  // says and reported. Skipping the matching writes also leaves the live
  // state of a form control alone (setAttr('value') writes the property
  // too), though the claim snapshots and restores that state regardless
  // (see claimControl).
  function claimAttr(node, k, v) {
    claimFrame.declared.push(k);
    const cur = dom.getAttr(node, k);
    if (!attrAllowed(k, v)) {
      if (cur !== null) {
        noteMismatch(`the server rendered ${k}=${clip(cur)} on <${dom.elementTag(node)}>, which Joy refuses to set (event handler attributes and javascript: URLs)`);
        dom.removeAttr(node, k);
      }
      return;
    }
    if (cur === v) return;
    // HTML has no value attribute for a textarea, so the server writes the
    // value as its text instead. The text is checked when the textarea's
    // frame closes, and the attribute's absence here is no difference.
    if (cur === null && k === 'value' && claimFrame.tag === 'textarea') {
      claimFrame.textareaValue = v;
    } else if (!attrByOthers(node, dom.attrName(node, k))) {
      noteMismatch(cur === null
        ? `expected ${k}=${clip(v)} on <${dom.elementTag(node)}> but the server rendered no ${k}`
        : `expected ${k}=${clip(v)} on <${dom.elementTag(node)}> but the server rendered ${k}=${clip(cur)}`);
    }
    dom.setAttr(node, k, v);
  }

  // Bare boolean attributes parse to "", which is also what setAttr writes,
  // so presence is the whole comparison.
  function claimBool(node, k, flag) {
    claimFrame.declared.push(k);
    const present = dom.getAttr(node, k) !== null;
    const byOthers = attrByOthers(node, dom.attrName(node, k));
    if (flag && attrAllowed(k, '')) {
      if (!present) {
        if (!byOthers) noteMismatch(`expected ${k} on <${dom.elementTag(node)}> but the server rendered it without`);
        dom.setAttr(node, k, '');
      }
    } else if (present) {
      if (!byOthers) noteMismatch(`the server rendered ${k} on <${dom.elementTag(node)}>, which the app's first render leaves off`);
      dom.removeAttr(node, k);
    }
  }

  // Read a string embedded in the command buffer itself at word index `i`
  // (a length word, then the bytes packed four per word). Returns [string,
  // next word index]. Removal ops embed their names because the tree those
  // names lived in is dropped before the paint runs.
  function inlineStr(w, i) {
    const len = w[i++];
    const s = str(exports.cmd_ptr() + i * 4, len);
    return [s, i + ((len + 3) >> 2)];
  }

  // Apply the attr-op range [i, end) to `node`; returns the next index.
  // Sets and removals arrive exactly as needed (the host diffs the
  // attribute lists), so nothing is recorded about plain attributes.
  function applyAttrOps(w, i, end, node) {
    while (i < end) {
      const op = w[i++];
      if (op === OP_ATTR) {
        i = sref(w, i);
        const k = srefVal;
        i = sref(w, i);
        const v = srefVal;
        // A refused value also drops whatever the attribute held before:
        // keeping a stale href would leave the link pointing somewhere the
        // view no longer says.
        if (claimFrame !== null) claimAttr(node, k, v);
        else if (attrAllowed(k, v)) dom.setAttr(node, k, v);
        else dom.removeAttr(node, k);
      } else if (op === OP_BOOL_ATTR) {
        i = sref(w, i);
        const k = srefVal;
        const flag = w[i++] !== 0;
        if (k === 'checked' || k === 'selected') (node[LIVE] ??= {})[k] = flag;
        if (claimFrame !== null) claimBool(node, k, flag);
        else if (flag && attrAllowed(k, '')) dom.setAttr(node, k, '');
        else dom.removeAttr(node, k);
      } else if (op === OP_MSG_EVENT) {
        i = sref(w, i);
        const name = srefVal;
        const preventDefault = w[i++] !== 0;
        const stopPropagation = w[i++] !== 0;
        setHandler(node, name, { kind: 'msg', preventDefault, stopPropagation, id: w[i++] });
      } else if (op === OP_VALUE_EVENT) {
        i = sref(w, i);
        const name = srefVal;
        i = sref(w, i);
        const prop = srefVal;
        const preventDefault = w[i++] !== 0;
        const stopPropagation = w[i++] !== 0;
        setHandler(node, name, { kind: 'value', prop, preventDefault, stopPropagation, id: w[i++] });
      } else if (op === OP_KEY_EVENT) {
        i = sref(w, i);
        const name = srefVal;
        const preventDefault = w[i++] !== 0;
        const stopPropagation = w[i++] !== 0;
        const id = w[i++];
        const keys = [];
        let nKeys = w[i++];
        while (nKeys-- > 0) keys.push(str(w[i++], w[i++]));
        setHandler(node, name, { kind: 'key', preventDefault, stopPropagation, keys, id });
      } else if (op === OP_POINTER_EVENT) {
        i = sref(w, i);
        const name = srefVal;
        const preventDefault = w[i++] !== 0;
        const stopPropagation = w[i++] !== 0;
        setHandler(node, name, { kind: 'pointer', preventDefault, stopPropagation, id: w[i++] });
      } else if (op === OP_FILE_EVENT) {
        setHandler(node, 'change', { kind: 'file', id: w[i++] });
      } else if (op === OP_VISIBLE) {
        i = sref(w, i);
        const margin = srefVal;
        i = sref(w, i);
        const key = srefVal;
        setVisibility(node, margin, key, w[i++]);
      } else if (op === OP_REMOVE_ATTR) {
        let k;
        [k, i] = inlineStr(w, i);
        dom.removeAttr(node, k);
        if (node[LIVE] !== undefined) node[LIVE][k] = undefined; // no longer declared
      } else if (op === OP_REMOVE_EVENT) {
        let name;
        [name, i] = inlineStr(w, i);
        // Tombstone, not delete: the DOM listener stays attached, and the
        // null is what tells a later re-add it must not bind a second one.
        const m = node[EVENTS];
        if (m && m.has(name)) m.set(name, null);
      } else if (op === OP_REMOVE_VIS) {
        const v = nodeVis.get(node);
        if (v) { v.disconnect(); nodeVis.delete(node); visCount--; }
      } else {
        return i - 1; // not an attr op: caller resumes here
      }
    }
    return i;
  }

  // The namespace key and lowercased tag the children of element `el` take
  // their own namespace from (see childNamespace). An HTML parent's tag
  // never matters, so it is left out.
  function nsFrame(el) {
    const ns = dom.nsOf(el);
    return { ns, tag: ns === 'html' ? '' : (dom.elementTag(el) ?? '').toLowerCase() };
  }

  // The namespace of a new element named `tag` under a parent with
  // namespace `pNs` and lowercased tag `pTag`. The HTML case, nearly every
  // element of nearly every app, is the first test.
  function nsUnder(pNs, pTag, pEl, tag) {
    if (pNs === 'html') return rootNs(tag);
    return childNamespace(pNs, pTag, tag, pTag === 'annotation-xml' ? dom.getAttr(pEl, 'encoding') : null);
  }

  // Build the balanced op range [start, end) into `parent` and return the next
  // index. Nodes are created in document pre-order, so when `out` is given
  // every created node is pushed onto it: that is their stretch of the node
  // list. `ctx` is the element the range lands under, whose namespace the new
  // elements start from: `parent` itself, unless that is a detached fragment
  // standing in for it.
  function buildRange(w, start, end, parent, out, ctx = parent) {
    const stack = [parent];
    // The selects built here. A select's value names one of its options,
    // which do not exist yet when its own attributes are applied, so the
    // value is pinned once the whole range is built.
    let selects = null;
    const top = () => stack[stack.length - 1];
    const ctxFrame = nsFrame(ctx);
    const nsStack = [ctxFrame.ns];
    const tagStack = [ctxFrame.tag];
    let i = start;
    while (i < end) {
      const op = w[i];
      if (op === OP_ELEMENT_OPEN) {
        i = sref(w, i + 1);
        const tag = srefVal;
        const d = nsStack.length - 1;
        const ns = nsUnder(nsStack[d], tagStack[d], d === 0 ? ctx : stack[d], tag);
        const el = dom.createElement(tag, ns);
        dom.append(top(), el);
        out?.push(el);
        if (tag === 'select') (selects ??= []).push(el);
        stack.push(el);
        nsStack.push(ns);
        tagStack.push(ns === 'html' ? '' : tag.toLowerCase());
      } else if (op === OP_ELEMENT_CLOSE) {
        i += 1;
        stack.pop();
        nsStack.pop();
        tagStack.pop();
      } else if (op === OP_TEXT) {
        i += 1;
        const t = dom.createText(str(w[i++], w[i++]));
        dom.append(top(), t);
        out?.push(t);
      } else if (op === OP_ATTR || op === OP_BOOL_ATTR || op === OP_MSG_EVENT || op === OP_VALUE_EVENT || op === OP_KEY_EVENT || op === OP_POINTER_EVENT || op === OP_FILE_EVENT || op === OP_VISIBLE) {
        i = applyAttrOps(w, i, end, top());
      } else {
        throw new Error(`unknown build op ${op} at word ${i}`);
      }
    }
    if (selects !== null) for (const sel of selects) restoreControl(sel);
    return i;
  }

  // The select whose options are `parent`'s children, if any: the select
  // itself, or the one an optgroup sits in.
  function selectOf(parent) {
    const tag = dom.elementTag(parent);
    if (tag === 'select') return parent;
    if (tag !== 'optgroup') return null;
    const up = dom.parentOf(parent);
    return up !== null && dom.elementTag(up) === 'select' ? up : null;
  }

  // --- Hydration ---
  //
  // Claim the server-rendered DOM instead of building it: walk the same
  // balanced build-op range a full build would execute, but advance a cursor
  // through the existing children in lockstep, adopting each node the ops
  // expect. Handlers attach and handler ids record exactly as in a build,
  // and attribute values the markup already carries are not rewritten (see
  // claimAttr). The result must be indistinguishable from a fresh build,
  // node for node and attribute for attribute, because every later patch
  // addresses nodes by pre-order index and diffs only the attributes the
  // view declares, so the walk also fixes what HTML serialization cannot
  // express:
  //
  //   * adjacent text vnodes serialize as one merged text node, so the DOM
  //     node is split and the front claimed (splitText)
  //   * empty text vnodes serialize as nothing, so an empty text node is
  //     inserted where the ops expect one
  //   * comments (and anything else that is neither element nor text) never
  //     came from a view, so they are dropped on sight
  //   * a textarea's value serializes as its text, which is taken back out
  //     (see closeFrame)
  //   * a template's children are parsed into its inert `.content`, where
  //     nothing can be claimed, so they are built fresh
  //   * what the user typed, ticked or picked before the app booted lives
  //     only in the controls' live state, which is kept and then delivered
  //     to the app (see deliverTypedAhead)
  //   * what others did to the page while the app loaded (see mount) is
  //     theirs: the nodes they added stay where they are, unclaimed, so do
  //     the attributes they set, and text they changed is set back without
  //     a word, since none of it is the server disagreeing. Nodes they put
  //     in place of the page's own are the exception (see addedByOthers):
  //     they go, the app's nodes are built back, and that goes unreported
  //     too
  //
  // An attribute the markup carries that the view does not declare, or a
  // value that differs, is a mismatch like a wrong node: rewritten to the
  // view's and reported.
  //
  // A genuine mismatch, where the markup disagrees with the app's first
  // render, is repaired locally: the expected node is built fresh in place,
  // its whole subtree with it (a frame with kids === null builds fresh
  // without further matching), and children the ops never claimed are
  // removed when their parent closes. A node the ops do not expect, in front
  // of the one they do, is removed on its own, so the siblings after it are
  // still claimed, along with what the user typed into them. The page always
  // ends up showing the app's own render. The first repair is remembered and
  // warned once, because the fix belongs on the server.
  //
  // Returns whether there was server-rendered DOM to claim, and the claimed
  // and fresh nodes in pre-order, the paint's node list.
  function hydrateRange(w, start, end) {
    // One frame per open element: the element and a cursor (kids, idx) into
    // its pre-existing children. Fresh (repaired) elements carry kids ===
    // null, so their subtrees skip matching entirely, and so does a claimed
    // template, whose children are built fresh. An empty root gets the
    // fresh treatment from the start: nothing was server-rendered, which is
    // a plain build and not a mismatch, so one loader serves both cases.
    //
    // A claimed element's frame also carries what its own closing needs:
    // `declared`, the attribute keys its ops set (null on the root and on
    // fresh elements, which have nothing to sweep), `control`, a snapshot
    // of a form control's live state taken before any op touched it, and
    // `textareaValue`, the value a textarea's server-rendered text has to
    // match. `ns` and `nsTag` are what its children take their namespace
    // from (see nsFrame). `cut` is whether others took nodes of the page out
    // of it while the app loaded (see cutByOthers).
    const nodes = [];
    const rootKids = [...dom.childrenOf(root)];
    // Decided now, as the walk splices rootKids. A root holding only what
    // others added is empty as far as the server goes.
    const hadKids = rootKids.some((n) => !addedByOthers(n, root));
    const rootNsFrame = nsFrame(root);
    const frames = [{ parent: root, kids: hadKids ? rootKids : null, idx: 0, ns: rootNsFrame.ns, nsTag: rootNsFrame.tag, tag: '', declared: null, control: null, textareaValue: undefined, cut: cutByOthers(root) }];
    const top = () => frames[frames.length - 1];

    // Where others took nodes of the page out, the repairs are theirs to
    // answer for, not the server's: made all the same, but not reported.
    const noteMismatchIn = (f, what) => { if (!f.cut) noteMismatch(what); };

    // Neither element nor text: no view produced it and no op will ever
    // claim it.
    const junk = (n) => dom.elementTag(n) === null && dom.textValue(n) === null;

    // Move the cursor past what no op claims: nodes others added stay where
    // they are, comment-ish ones are removed.
    const skipUnclaimable = (f) => {
      let cand = f.kids[f.idx];
      while (cand !== undefined) {
        if (addedByOthers(cand, f.parent)) {
          f.idx++;
        } else if (junk(cand)) {
          dom.remove(cand);
          f.kids.splice(f.idx, 1);
        } else {
          break;
        }
        cand = f.kids[f.idx];
      }
    };

    // The candidate after the one at the cursor, past what no op claims.
    const nextCandidate = (f) => {
      for (let k = f.idx + 1; k < f.kids.length; k++) {
        const c = f.kids[k];
        if (!addedByOthers(c, f.parent) && !junk(c)) return c;
      }
      return undefined;
    };

    // Remove the node at the cursor, which the ops do not expect, when the
    // one after it is the node they do. Rebuilding in front of it instead
    // would leave every sibling after it to be rebuilt as well.
    //
    // TODO: a node others added before mount started watching cannot be
    // told from the server's markup. One in front of a node the ops expect
    // is removed here and reported as a mismatch, and one whose tag the ops
    // expect is claimed as the app's, its content and attributes rewritten.
    // Watching from earlier would fix both: a tiny inline script right after
    // the root's markup that starts the observer for mount to pick up.
    const dropStray = (f, cand, fits, expected) => {
      const next = nextCandidate(f);
      if (next === undefined || !fits(next)) return cand;
      const tag = dom.elementTag(cand);
      noteMismatchIn(f, `expected ${expected} but found ${tag === null ? 'text' : `<${tag}>`} in front of it`);
      dom.remove(cand);
      f.kids.splice(f.idx, 1);
      skipUnclaimable(f);
      return f.kids[f.idx];
    };

    // Put a freshly built node where the cursor stands. It is claimed by
    // construction and never enters `kids`, so the leftover sweep in
    // closeFrame cannot touch it.
    const insertFresh = (f, node) => {
      dom.insertBefore(f.parent, node, f.kids === null ? null : f.kids[f.idx] ?? null);
    };

    // Children the ops never claimed are not in the app's first render:
    // remove them, but leave what others added. Elements and text are real
    // divergence worth the warning, stray junk is not. Then a claimed element
    // settles what only its close can: a textarea's server-rendered value,
    // the attributes the view never declared, and a form control's live
    // state.
    const closeFrame = (f) => {
      if (f.kids !== null) {
        let k = f.idx;
        // A textarea whose ops set its value and build no children of their
        // own: its text is the server's rendering of that value, not a child
        // of the app's render.
        if (f.textareaValue !== undefined && f.idx === 0) {
          let text = '';
          for (; k < f.kids.length && dom.textValue(f.kids[k]) !== null; k++) {
            text += dom.textValue(f.kids[k]);
            dom.remove(f.kids[k]);
          }
          if (text !== f.textareaValue) {
            noteMismatch(`expected the <textarea> to hold ${clip(f.textareaValue)} but the server rendered ${clip(text)}`);
          }
        }
        for (; k < f.kids.length; k++) {
          const kid = f.kids[k];
          if (addedByOthers(kid, f.parent)) continue;
          if (!junk(kid)) {
            noteMismatchIn(f, `the server rendered more inside <${dom.elementTag(f.parent) ?? 'the root'}> than the app's first render has`);
          }
          dom.remove(kid);
        }
      }
      if (f.declared !== null) {
        // An attribute the view never declares would outlive every later
        // render, since the host's diff only ever touches the ones it knows
        // about. A stale `disabled` would disable the button for good. The
        // ones others set are theirs to keep.
        const declared = new Set(f.declared.map((key) => dom.attrName(f.parent, key)));
        for (const name of dom.attrNames(f.parent)) {
          if (!declared.has(name) && !attrByOthers(f.parent, name)) {
            noteMismatch(`the server rendered ${name}=${clip(dom.getAttr(f.parent, name, true) ?? '')} on <${dom.elementTag(f.parent)}>, which the app's first render does not have`);
            dom.removeAttr(f.parent, name, true);
          }
        }
      }
      if (f.control !== null) {
        // What the user typed, ticked or picked before the app booted wins
        // over the server's defaults: put it back (a rewrite above may have
        // replaced it) and let start() tell the app. An untouched control
        // gets the view's state, which the markup may not express (a
        // select's value attribute, say).
        if (f.control.dirty) {
          dom.restoreControlState(f.parent, f.control.state);
          typedAhead.push(f.parent);
        } else {
          restoreControl(f.parent);
        }
      } else if (f.tag === 'select') {
        // A select built fresh in a repair gets its value now that its
        // options exist, like one a plain build makes (see buildRange).
        restoreControl(f.parent);
      }
    };

    // Claim or build the text node for a text vnode `s`, and return it.
    const hydrateText = (f, s) => {
      if (f.kids !== null) {
        skipUnclaimable(f);
        let cand = f.kids[f.idx];
        // Empty text is never in the markup, so only a text with something
        // in it can be the one after a stray node.
        if (cand !== undefined && s.length > 0 && dom.textValue(cand) === null) {
          cand = dropStray(f, cand, (n) => dom.textValue(n)?.startsWith(s) === true, `the text ${JSON.stringify(s)}`);
        }
        const t = cand === undefined ? null : dom.textValue(cand);
        if (t !== null) {
          if (t === s) {
            f.idx++;
            return cand;
          }
          if (s.length < t.length && t.startsWith(s)) {
            // The serializer merged this vnode with the text after it: cut
            // ours off the front and leave the rest for the next op. Also
            // covers an expected-empty text in front of a real one
            // (splitText at 0).
            const rest = dom.splitText(cand, s.length);
            f.kids.splice(f.idx + 1, 0, rest);
            f.idx++;
            return cand;
          }
          if (s.length > 0) {
            if (!textByOthers(cand)) noteMismatchIn(f, `expected the text ${JSON.stringify(s)} but the server rendered ${JSON.stringify(t)}`);
            dom.setText(cand, s);
            f.idx++;
            return cand;
          }
        }
        if (s.length > 0) noteMismatchIn(f, `expected the text ${JSON.stringify(s)}`);
      }
      // Nothing claimable here: the vnode is empty text (which HTML cannot
      // express), the tree diverged, or this subtree is fresh anyway.
      const fresh = dom.createText(s);
      insertFresh(f, fresh);
      return fresh;
    };

    let i = start;
    while (i < end) {
      const op = w[i];
      if (op === OP_ELEMENT_OPEN) {
        i = sref(w, i + 1);
        const tag = srefVal;
        const lower = tag.toLowerCase();
        const f = top();
        const ns = nsUnder(f.ns, f.nsTag, f.parent, tag);
        // Case-insensitive: HTML tags parse caselessly, and SVG localName
        // keeps camelCase (feGaussianBlur) while views may not. The
        // namespace has to match too: an svg <title> is not an HTML one.
        const fits = (n) => dom.elementTag(n)?.toLowerCase() === lower && dom.nsOf(n) === ns;
        let el = null;
        if (f.kids !== null) {
          skipUnclaimable(f);
          let cand = f.kids[f.idx];
          if (cand !== undefined && !fits(cand)) cand = dropStray(f, cand, fits, `<${tag}>`);
          const candTag = cand === undefined ? null : dom.elementTag(cand);
          if (cand !== undefined && fits(cand)) {
            el = cand;
            f.idx++;
          } else if (candTag !== null && candTag.toLowerCase() === lower) {
            noteMismatchIn(f, `expected <${tag}> in the ${ns} namespace but the server's <${candTag}> is in the ${dom.nsOf(cand)} one`);
          } else if (cand !== undefined) {
            // The one rewrite of well-formed-looking markup that views hit
            // most: the parser wraps rows that sit directly in a table.
            const hint = lower === 'tr' && candTag?.toLowerCase() === 'tbody'
              ? ' (the HTML parser puts a <tr> that sits directly in a <table> inside a <tbody>, so give the rows a tbody of their own)'
              : '';
            noteMismatchIn(f, `expected <${tag}> but the server rendered ${candTag === null ? 'text' : `<${candTag}>`}${hint}`);
          } else {
            noteMismatchIn(f, `expected <${tag}> but the server rendered nothing there`);
          }
        }
        const nsTag = ns === 'html' ? '' : lower;
        if (el !== null) {
          // The parser moves a template's children into its inert
          // `.content` fragment, while the ops build them as regular children
          // (like createElement does). There is nothing to claim inside one,
          // so the parsed copies are dropped and the children built fresh,
          // which is no mismatch. Only a template has such a fragment: other
          // elements can carry a `content` property of their own (a
          // <meta>'s is its attribute).
          const template = lower === 'template';
          if (template) dom.clearParsedTemplate?.(el);
          // A control's state is read before its own ops can rewrite it.
          const control = CONTROLS.has(lower) ? { dirty: dom.userChanged(el), state: dom.controlState(el) } : null;
          frames.push({ parent: el, kids: template ? null : [...dom.childrenOf(el)], idx: 0, ns, nsTag, tag: lower, declared: [], control, textareaValue: undefined, cut: cutByOthers(el) });
          nodes.push(el);
        } else {
          const fresh = dom.createElement(tag, ns);
          insertFresh(f, fresh);
          frames.push({ parent: fresh, kids: null, idx: 0, ns, nsTag, tag: lower, declared: null, control: null, textareaValue: undefined, cut: false });
          nodes.push(fresh);
        }
      } else if (op === OP_ELEMENT_CLOSE) {
        i += 1;
        closeFrame(frames.pop());
      } else if (op === OP_TEXT) {
        const s = str(w[i + 1], w[i + 2]);
        i += 3;
        nodes.push(hydrateText(top(), s));
      } else if (op === OP_ATTR || op === OP_BOOL_ATTR || op === OP_MSG_EVENT || op === OP_VALUE_EVENT || op === OP_KEY_EVENT || op === OP_POINTER_EVENT || op === OP_FILE_EVENT || op === OP_VISIBLE) {
        const f = top();
        claimFrame = f.declared !== null ? f : null;
        try {
          i = applyAttrOps(w, i, end, f.parent);
        } finally {
          claimFrame = null;
        }
      } else {
        throw new Error(`unknown build op ${op} at word ${i}`);
      }
    }
    closeFrame(frames.pop()); // the root's own leftovers
    return { claimed: hadKids, nodes };
  }

  // Disconnect visibility observers in a subtree that is about to be
  // discarded (full rebuild or REPLACE), so they cannot fire or leak. When
  // no observer is live anywhere, the walk is skipped entirely.
  function cleanupSubtree(node) {
    if (visCount === 0) return;
    cleanupVisWalk(node);
  }

  function cleanupVisWalk(node) {
    const v = nodeVis.get(node);
    if (v) { v.disconnect(); nodeVis.delete(node); visCount--; }
    for (const c of dom.childrenOf(node)) cleanupVisWalk(c);
  }

  // The node list after a paint that rewrote parts of it. Each edit replaces
  // the stretch [at, end) of the old list with its segments, in order: nodes
  // the paint built (an array), or a kept child's old stretch ({ start, end }),
  // which may hold edits of its own, since the ops inside a kept child use
  // old indices too. Edits nest that way but never overlap, so one pass over
  // the old list, in the new order, gives the new one.
  function composeNodes(old, edits) {
    edits.sort((a, b) => a.at - b.at);
    const out = [];
    // The first edit at or after old index `from`.
    const firstFrom = (from) => {
      let lo = 0, hi = edits.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (edits[mid].at < from) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    // Copy old[from..to) to `out`, applying the edits that start in it. The
    // edits nested in one are applied through its segments, so the next one
    // looked at starts past its end. The copying loops live in pushNodes:
    // V8 compiles a long loop in place, and leaving such a loop inside a
    // function called once per kept child threw that code away every time.
    const copy = (from, to) => {
      let pos = from;
      for (let k = firstFrom(from); k < edits.length && edits[k].at < to; k = firstFrom(pos)) {
        const e = edits[k];
        pushNodes(out, old, pos, e.at);
        for (const seg of e.segs) {
          if (Array.isArray(seg)) pushNodes(out, seg, 0, seg.length);
          else if (edits.length === 1) pushNodes(out, old, seg.start, seg.end);
          else copy(seg.start, seg.end);
        }
        pos = e.end;
      }
      pushNodes(out, old, pos, to);
    };
    copy(0, old.length);
    return out;
  }

  function pushNodes(out, nodes, from, to) {
    for (let t = from; t < to; t++) out.push(nodes[t]);
  }

  function paint() {
    const w = words();
    painting = true;
    try {
      paintApply(w);
    } finally {
      painting = false;
    }
    dom.checkNodes?.(root, nodeList);
  }

  function paintApply(w) {
    if (w[0] === MODE_FULL) {
      if (hydrateFirstPaint) {
        hydrateFirstPaint = false;
        // Nothing else runs until the walk is over, so what others did
        // while the app loaded is final now.
        othersSeen = others?.take() ?? null;
        let claimed;
        try {
          ({ claimed, nodes: nodeList } = hydrateRange(w, 1, w.length));
        } finally {
          othersSeen = null;
        }
        hydrateOutcome = { claimed, mismatch: hydrateMismatch };
        if (hydrateMismatch) {
          console.warn(`Joy hydrate: the server-rendered HTML did not match the app's first render (${hydrateMismatch}). The mismatched nodes and attributes were repaired, so the page is correct, but the server view and the client's init disagree and hydration paid for both.`);
        }
      } else {
        cleanupSubtree(root);
        dom.clear(root);
        const nodes = [];
        buildRange(w, 1, w.length, root, nodes);
        nodeList = nodes;
      }
      return;
    }
    const refs = nodeList;
    // The stretches of the node list the structural ops rewrite (REPLACE
    // and REORDER, see composeNodes). A paint without any leaves the list
    // as it is: SET_TEXT and PATCH_ATTRS change nodes in place.
    const edits = [];
    // Selects whose options this paint changes, pinned once it is done
    // (see buildRange): the options a select's value names may only
    // arrive now.
    let selects = null;
    const optionsChanged = (parent) => {
      const sel = parent === null ? null : selectOf(parent);
      if (sel !== null) (selects ??= []).push(sel);
    };
    let i = 1;
    while (i < w.length) {
      const op = w[i++];
      if (op === OP_SET_TEXT) {
        const idx = w[i++];
        // TODO: a text node others took off the page and put their own in
        // place of (a page translator swapping in its translation) keeps
        // getting its text set off the page, so the app's later changes to
        // it never show. A paint could notice an addressed node without a
        // parent and rebuild it where its neighbours are.
        dom.setText(refs[idx], str(w[i++], w[i++]));
        // An option without a value attribute takes its text as its value.
        const opt = dom.parentOf(refs[idx]);
        if (opt !== null && dom.elementTag(opt) === 'option' && dom.getAttr(opt, 'value') === null) optionsChanged(dom.parentOf(opt));
      } else if (op === OP_REPLACE) {
        const idx = w[i++];
        const span = w[i++];
        const n = w[i++];
        const old = refs[idx];
        const parent = dom.parentOf(old);
        const holder = dom.fragment();
        const fresh = [];
        // Built detached, but in the namespace of the parent it replaces
        // into: a node swapped inside an <svg> stays SVG.
        buildRange(w, i, i + n, holder, fresh, parent ?? root);
        i += n;
        optionsChanged(parent);
        cleanupSubtree(old);
        // A node somebody else took off the page stays off it, and so does
        // its replacement.
        dom.replaceNode(old, fresh[0]);
        edits.push({ at: idx, end: idx + span, segs: [fresh] });
      } else if (op === OP_PATCH_ATTRS) {
        const idx = w[i++];
        const n = w[i++];
        applyAttrOps(w, i, i + n, refs[idx]);
        i += n;
        // An option's new value may be the one its select names.
        if (dom.elementTag(refs[idx]) === 'option') optionsChanged(dom.parentOf(refs[idx]));
      } else if (op === OP_REFRESH_HANDLERS) {
        // The element's attributes are unchanged except that its handlers
        // were re-boxed by the render (they always are), so only the stored
        // handler ids move, with no attribute writes and no listener
        // rebinding.
        const m = eventsFor(refs[w[i++]]);
        const n = w[i++];
        for (let k = 0; k < n; k++) {
          i = sref(w, i);
          const d = m.get(srefVal);
          const id = w[i++];
          if (d) d.id = id;
        }
      } else if (op === OP_REORDER) {
        const parentIdx = w[i++];
        const oldSpan = w[i++];
        const parent = refs[parentIdx];
        const n = w[i++];
        const kept = w[i++];
        const nRemoved = w[i++];
        const removedAt = i;
        i += nRemoved;
        optionsChanged(parent);
        // The parent keeps its place, and the new children take the rest of
        // its stretch.
        const segs = [[parent]];
        if (kept === 0) {
          // No old child survives: drop them all and build the new ones
          // into the parent, where append order is document order. When
          // they are all the parent holds, one clear drops them, the clear
          // and replace-all shape, which skips the per-node removals and
          // inserts of the general path. Otherwise others' nodes sit among
          // them, and only the app's own are removed.
          if (nRemoved > 0 && dom.childCount(parent) === nRemoved) {
            if (visCount > 0) for (let r = 0; r < nRemoved; r++) cleanupVisWalk(refs[w[removedAt + r]]);
            dom.clear(parent);
          } else {
            for (let r = 0; r < nRemoved; r++) {
              const gone = refs[w[removedAt + r]];
              cleanupSubtree(gone);
              dom.remove(gone);
            }
          }
          const fresh = [];
          for (let k = 0; k < n; k++) {
            i++; // kind is always NEW here
            const nw = w[i++];
            buildRange(w, i, i + nw, parent, fresh);
            i += nw;
          }
          segs.push(fresh);
        } else {
          // Resolve every descriptor to a node first, building the NEW
          // subtrees detached.
          const placed = new Array(n);
          const moved = new Uint8Array(n);
          for (let k = 0; k < n; k++) {
            const kind = w[i++];
            if (kind === REORDER_NEW) {
              const nw = w[i++];
              const holder = dom.fragment();
              const fresh = [];
              buildRange(w, i, i + nw, holder, fresh, parent);
              i += nw;
              placed[k] = fresh[0];
              moved[k] = 1;
              segs.push(fresh);
            } else {
              const start = w[i++];
              const count = w[i++];
              placed[k] = refs[start];
              moved[k] = kind === REORDER_MOVE ? 1 : 0;
              segs.push({ start, end: start + count });
            }
          }
          for (let r = 0; r < nRemoved; r++) {
            const gone = refs[w[removedAt + r]];
            cleanupSubtree(gone);
            dom.remove(gone);
          }
          // Right-to-left, inserting each MOVE/NEW before the node that
          // ends up after it. STAY nodes are already in relative order. A
          // node only anchors while it is in the parent: one somebody else
          // took away is passed over for the next one that is.
          let anchor = null;
          for (let k = n - 1; k >= 0; k--) {
            const node = placed[k];
            if (moved[k]) {
              dom.insertBefore(parent, node, anchor);
              anchor = node;
            } else if (dom.parentOf(node) === parent) {
              anchor = node;
            }
          }
        }
        edits.push({ at: parentIdx, end: parentIdx + 1 + oldSpan, segs });
      } else {
        throw new Error(`unknown patch op ${op} at word ${i - 1}`);
      }
    }
    if (selects !== null) for (const sel of selects) restoreControl(sel);
    if (edits.length > 0) nodeList = composeNodes(refs, edits);
  }

  // Copy a JS string into wasm memory via the host's js_alloc; returns [ptr, len].
  function writeString(s) {
    const bytes = encoder.encode(s);
    return writeBytes(bytes);
  }

  function writeBytes(bytes) {
    if (bytes.length === 0) return [0, 0];
    const ptr = exports.js_alloc(bytes.length);
    new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
    return [ptr, bytes.length];
  }

  // Console messages queue host-side (the module is import-free, so the
  // host cannot call out); drain them after every entry call. Each entry is
  // a (ptr, len, level) triple: level 0 is a Console.log message and goes
  // to console.log, level 1 is a compiler `dbg` message and goes to
  // console.debug (the Verbose level in devtools). A recording hot build
  // queues a third level, which Joy's dev module takes over this drain for.
  function drainLog() {
    const n = exports.log_len();
    if (n > 0) {
      const w = new Uint32Array(memory.buffer, exports.log_ptr(), n);
      for (let i = 0; i + 2 < n; i += 3) {
        const msg = str(w[i], w[i + 1]);
        if (w[i + 2] === 1) console.debug(msg);
        else console.log(msg);
      }
      exports.log_clear();
    }
  }

  // Effects queue host-side the same way. Parse them fully, decoding
  // strings and copying argument bytes out of wasm memory, BEFORE running
  // anything, because executing them (js_alloc, dispatch_*) may grow wasm
  // memory and detach the views. The kinds (see the effect queue in
  // host.rs): 1 a feature call, 2 a feature send, 3 a subscription's start,
  // 4 its stop.
  function parseEffects() {
    const n = exports.effects_len();
    if (n === 0) return [];
    const w = new Uint32Array(memory.buffer, exports.effects_ptr(), n);
    const effects = [];
    let i = 0;
    while (i < n) {
      const kind = w[i++];
      if (kind === 4) {
        effects.push({ kind, id: w[i++] });
      } else if (kind >= 1 && kind <= 3) {
        const first = kind === 2 ? 0 : w[i++]; // the callback, or the subscription's slot
        const sent = str(w[i++], w[i++]);
        const effect = plainId(sent);
        const argsPtr = w[i++], argsLen = w[i++];
        const args = argsLen > 0 ? new Uint8Array(memory.buffer, argsPtr, argsLen).slice() : new Uint8Array();
        effects.push(effect === null ? { kind, cb: first, id: first, effect: sent, args, unmarked: true } : { kind, cb: first, id: first, effect, args });
      } else {
        throw new Error(`unknown effect kind ${kind} at word ${i - 1}`);
      }
    }
    exports.effects_clear();
    return effects;
  }

  // False after unmount() or after a wasm trap. Async completions (fetch,
  // timers) can fire later; they must not re-enter a dead instance, and
  // after a trap or paint error the retained nodeList no longer matches the
  // DOM, so continuing would corrupt the page silently.
  let alive = true;

  // True while paint() applies patches, so DOM events the patching itself
  // fires synchronously (see setHandler) cannot re-enter the host.
  let painting = false;

  // Wall-clock ms spent inside enter() since mount, and how many times it
  // ran. This is the app's whole share of a frame (update, render, diff,
  // patch), so an embedder can put it next to the browser's own render
  // time and show where a slow frame actually goes (see www/perf.js, the
  // meter that reads these). Timing runs only while `enabled` is
  // set, which nothing does by default, so apps that never look at this pay
  // a branch per dispatch instead of two clock reads.
  // The phase counters stay 0 unless the wasm is a `joy_bench` build (which
  // exports bench_phase_ms). paintMs only needs `enabled`. All are cumulative
  // like busyMs, so a driver samples before/after and takes the difference.
  let perf = { enabled: false, busyMs: 0, entries: 0, updateMs: 0, renderMs: 0, diffMs: 0, paintMs: 0 };

  // What a `crash` in Roc code said, which the host keeps for this (see
  // roc_crashed in host.rs). Empty when the app stopped for another reason.
  const crashText = () => {
    try {
      const len = exports.crash_len();
      return len > 0 ? str(exports.crash_ptr(), len) : '';
    } catch {
      return '';
    }
  };

  // A wasm trap or a native stack overflow reaches the developer as a bare
  // engine error that never mentions Joy, so wrap it with what the app's
  // `crash` said, or else the likely causes, and keep the original as the
  // cause. Errors from JS code, like a throwing port handler, pass through as
  // they are.
  const crashed = (err) => {
    if (!(err instanceof WebAssembly.RuntimeError || err instanceof RangeError)) return err;
    const said = crashText();
    return said
      ? new Error(`Joy: the app crashed and has stopped. It said: ${said}`, { cause: err })
      : new Error('Joy: the app crashed and has stopped. The usual causes are unbounded recursion in update or render, a view nested thousands of levels deep, or running out of memory.', { cause: err });
  };

  // Every call into the host goes through here: call, drain logs, paint if
  // the view changed, then start any queued effects (whose completions
  // re-enter through here as well). The logs drain before the paint, so the
  // DOM is still the one the call's event happened in (Joy's dev module
  // relies on that, see `ops`).
  //
  // The host takes one call at a time: a paint reads its buffers, which a
  // nested call would write over, and an update's effects start and stop
  // subscriptions in an order a nested update would break. So what arrives
  // while a step is in progress waits for it: a port handler that answers at
  // once, a custom element that calls in while the view is painted. A turn is
  // one such arrival, usually a single step, and each writes its arguments
  // into the host's memory only when its turn comes (see the dispatch
  // functions).
  let turning = false;
  let stepping = false;
  let waiting = [];

  // What the handlers of DOM events took while a step was in progress (see
  // domListener). They run straight after that step, before anything that
  // waits, since their handlers belong to the view that step painted.
  let arrived = [];

  // True while the render is held (see `together`), and the effects asked
  // for meanwhile, which start after the paint as every effect does.
  let holding = false;
  let held = [];

  function run(turn) {
    if (!alive) return;
    if (stepping) {
      defer(turn);
      return;
    }
    if (turning) {
      turn();
      return;
    }
    turning = true;
    try {
      turn();
      while (alive && waiting.length > 0) waiting.shift()();
    } finally {
      turning = false;
      waiting = [];
    }
  }

  function defer(turn) {
    waiting.push(turn);
  }

  function enter(call) {
    run(() => step(call));
  }

  function step(call) {
    const t0 = perf.enabled ? performance.now() : 0;
    stepping = true;
    try {
      const changed = call();
      drainLog();
      const effects = parseEffects();
      if (changed && !holding) {
        const p0 = perf.enabled ? performance.now() : 0;
        paint();
        if (perf.enabled) perf.paintMs += performance.now() - p0;
      }
      if (!holding) for (const e of held.splice(0)) startEffect(e);
      for (const e of effects) runEffect(e);
    } catch (err) {
      alive = false;
      throw crashed(err);
    } finally {
      stepping = false;
      if (perf.enabled) {
        perf.busyMs += performance.now() - t0;
        perf.entries += 1;
        if (exports.bench_phase_ms) {
          perf.updateMs += exports.bench_phase_ms(0);
          perf.renderMs += exports.bench_phase_ms(1);
          perf.diffMs += exports.bench_phase_ms(2);
        }
      }
    }
    if (!holding && arrived.length > 0) {
      const fires = arrived;
      arrived = [];
      deliverAll(fires);
    }
  }

  // Run `work`, whose calls into the host belong to one moment, with the
  // render held: every update runs against the view as it is, then the host
  // renders once and the page is painted once (see hold_render in the host).
  function together(work) {
    run(() => {
      hold(1);
      try {
        work();
      } finally {
        holding = false;
      }
      step(() => exports.release_render());
    });
  }

  // The two halves of `together`, for a replay that holds the render across
  // messages it awaits between (see catchUp in Joy's dev module): 1 holds the
  // subscriptions too, 2 lets them follow each update.
  function hold(what) {
    holding = true;
    exports.hold_render(what);
  }

  function release() {
    if (!holding) return;
    holding = false;
    enter(() => exports.release_render());
  }

  function runEffect(e) {
    if (holding) held.push(e);
    else startEffect(e);
  }

  function startEffect(e) {
    if (e.kind === 1) {
      callFeature(e);
    } else if (e.kind === 2) {
      sendFeature(e);
    } else if (e.kind === 3) {
      listenFeature(e);
    } else {
      subCleanups.get(e.id)?.();
      subCleanups.delete(e.id);
    }
  }

  // An effect that answers (Effect.call): run it and reply with a status
  // byte, 0 for done and 1 for failed, then the answer (see Wire) or the
  // reason (see failureReason). An effect that answers NO_REPLY ends
  // without an answer, and its callback is released.
  function callFeature(e) {
    perform(e).then((reply) => {
      if (reply === NO_REPLY) endCall(e.cb);
      else dispatchBytes(e.cb, reply, e);
    });
  }

  // Run an effect's JavaScript, for its reply as the platform reads it, or
  // NO_REPLY.
  function perform(e) {
    return new Promise((resolve) => resolve(runById(e))).then(
      (answer) => (answer === NO_REPLY ? NO_REPLY : framed(0, answer)),
      (err) => {
        // The app is told as of any failure, and the console says what an
        // app cannot know: this is a mistake in what was deployed or built.
        if (err?.name === 'MissingEffectError' || err?.name === 'UnmarkedIdError') console.error(`Joy: ${err.message}`);
        return framed(1, textEncoder.encode(failureReason(err)));
      },
    );
  }

  // Release the callback of a call that ended without an answer.
  function endCall(cb) {
    if (alive) exports.drop_call_cb(cb);
  }

  // An effect that answers nothing (Effect.send). A failure
  // has nowhere to go but the console.
  function sendFeature(e) {
    new Promise((resolve) => resolve(runById(e)))
      .catch((err) => console.error(`Joy: ${e.effect}: ${failureReason(err)}`));
  }

  // Run the JavaScript an effect names. What it left of its arguments is
  // said once it is done, as its Roc and its JavaScript then disagree on
  // what is passed.
  function runById(e) {
    if (e.unmarked) throw unmarked(e.effect);
    const run = definedEffects.get(e.effect);
    if (run === undefined) throw missing(e.effect);
    const args = new WireReader(e.args);
    const answer = run(args, featureHost);
    Promise.resolve(answer).then(() => unread(e.effect, args), () => {});
    return answer;
  }

  function unread(id, args) {
    const left = args.left();
    if (left > 0) console.warn(`Joy: ${id} left ${left} of the ${args.buf.length} bytes of its arguments unread. Its Roc writes more than its JavaScript reads.`);
  }

  // A feature's events (Sub.listen), stopped when the host stops the
  // subscription.
  function listenFeature(e) {
    const start = e.unmarked ? undefined : definedSubscriptions.get(e.effect);
    if (start === undefined) {
      console.error(`Joy: ${(e.unmarked ? unmarked(e.effect) : missing(e.effect)).message}`);
      return;
    }
    // What its JavaScript throws is this subscription's trouble, not the
    // app's: it is said, and everything else goes on.
    const failed = (when, err) => console.error(`Joy: the subscription ${e.effect} failed ${when}: ${failureReason(err)}`);
    let stopped = false;
    let stop = null;
    subCleanups.set(e.id, () => {
      stopped = true;
      // An async start gives what stops it later.
      if (typeof stop === 'function') {
        try { stop(); } catch (err) { failed('to stop', err); }
      } else if (typeof stop?.then === 'function') {
        stop.then((later) => { if (typeof later === 'function') later(); }).catch((err) => failed('to stop', err));
      }
    });
    try {
      const args = new WireReader(e.args);
      stop = start(args, featureHost, (event) => {
        if (!stopped && alive) dispatchSubBytes(e.id, bytesOf(event), e);
      }) ?? null;
      if (typeof stop?.then === 'function') stop.catch((err) => failed('to start', err));
      unread(e.effect, args);
    } catch (err) {
      failed('to start', err);
    }
  }

  // Deliver a feature event's bytes to its subscription.
  function dispatchSubBytes(id, bytes) {
    enter(() => {
      const [ptr, len] = writeBytes(bytes);
      return exports.dispatch_sub_bytes(id, ptr, len);
    });
  }

  // What an effect's JavaScript may use of the runtime: the browser-held files, to
  // read one the app names by id or to hand the app a new one (a recording,
  // say) as a file input would, the element a selector names, and the DOM
  // adapter. Apps on one page run the same feature code, so what a feature
  // keeps for an app goes in `own`, not at the top of its file.
  const featureHost = {
    file: (id) => files.get(id) ?? null,
    element: (selector) => dom.element?.(selector, root) ?? null,
    root: () => root,
    addFile: (file) => {
      const id = fileIds.next++;
      files.set(id, file);
      return { id, name: file.name ?? '', mime: file.type ?? '', size: file.size ?? 0 };
    },
    dom,
    // The embedder's handler for an outgoing port (app.onPort).
    outPort: (name) => outPorts.get(name),
    // Hear what the embedder sends a port (app.sendPort) until the returned
    // function is called. A later listener for the same name takes over.
    listenPort: (name, fn) => {
      featurePorts.set(name, fn);
      return () => { if (featurePorts.get(name) === fn) featurePorts.delete(name); };
    },
    // Run fn when the app is unmounted, while it is still alive.
    onUnmount: (fn) => { unmountHooks.push(fn); },
    // What the feature keeps under `name` for this app, made on first use.
    own: (name, make) => {
      if (!owned.has(name)) owned.set(name, make());
      return owned.get(name);
    },
  };
  const featurePorts = new Map(); // name -> listener (joy/port/listen)
  let unmountHooks = [];
  let owned = new Map();

  // Modifier/repeat booleans packed for the host (mirrored in its
  // key_event_args): 1 ctrl, 2 shift, 4 alt, 8 meta, 16 repeat,
  // 32 is_composing.
  const keyFlags = (i) =>
    (i.ctrl ? 1 : 0) | (i.shift ? 2 : 0) | (i.alt ? 4 : 0) | (i.meta ? 8 : 0) | (i.repeat ? 16 : 0) |
    (i.isComposing ? 32 : 0);

  function dispatchKey(handlerId, info) {
    enter(() => {
      const [kp, kl] = writeString(info.key);
      const [cp, cl] = writeString(info.code);
      return exports.dispatch_key(handlerId, kp, kl, cp, cl, keyFlags(info));
    });
  }

  function dispatchPointer(handlerId, info) {
    enter(() => exports.dispatch_pointer(
      handlerId,
      info.clientX, info.clientY, info.pageX, info.pageY, info.offsetX, info.offsetY,
      info.button, info.buttons, keyFlags(info),
    ));
  }

  // Register the picked File under a fresh id and deliver its metadata; the
  // File itself stays here for the features that read it (Http.send_file,
  // WebCrypto.digest_file, ...).
  function dispatchFile(handlerId, file, domEvent) {
    const id = fileIds.next++;
    files.set(id, file);
    deliverFile(handlerId, id, file, domEvent);
  }

  function deliverFile(handlerId, id, file) {
    enter(() => {
      const [np, nl] = writeString(file.name ?? '');
      const [mp, ml] = writeString(file.type ?? '');
      return exports.dispatch_file(handlerId, id, np, nl, mp, ml, file.size ?? 0);
    });
  }

  // Deliver a feature's reply to its call's one-shot callback.
  function dispatchBytes(cb, bytes) {
    enter(() => {
      const [ptr, len] = writeBytes(bytes);
      return exports.dispatch_bytes(cb, ptr, len);
    });
  }

  function dispatch(handlerId) {
    enter(() => exports.dispatch(handlerId));
  }

  function dispatchValue(handlerId, value) {
    enter(() => {
      const [ptr, len] = writeString(value);
      return exports.dispatch_value(handlerId, ptr, len);
    });
  }


  // Deliver a value from JavaScript to a port the app listens on (see the
  // platform's Port module). Unknown names are a no-op.
  function sendPort(name, value) {
    featurePorts.get(name)?.(String(value));
  }

  // Boot the app: the flags string is the only thing the pure `init`
  // receives, so the embedder writes any boot data the app needs (time,
  // url, whatever) into it. After boot the app gets its times from timer
  // messages and URL changes through its `on_url_change`.
  function start(flags = '') {
    const [fp, fl] = writeString(flags);
    enter(() => {
      exports.start(fp, fl);
      return true; // first render is always a paint
    });
    deliverTypedAhead();
  }

  // Tell the app what the user typed, ticked or picked in a server-rendered
  // control before the wasm arrived (the claim kept it on the page, see
  // closeFrame). Each control goes through the handler a real input or
  // change event would have reached, so the app sees an ordinary message
  // and may refuse it like any other, which the pin after it then shows. A
  // radio reports only from the one now checked, as the browser's own
  // change event would, and a control with no value handler keeps the
  // input with nobody told, like any input the app does not listen to.
  function deliverTypedAhead() {
    const controls = typedAhead;
    typedAhead = [];
    for (const node of controls) {
      if (!alive) return;
      // An earlier delivery may have re-rendered this control away, and the
      // handler ids of a dropped node are the host's no longer.
      if (!nodeList.includes(node)) continue;
      if (dom.getAttr(node, 'type') === 'radio' && !dom.getProp(node, 'checked')) continue;
      const m = node[EVENTS];
      const input = m?.get('input');
      const change = m?.get('change');
      const d = input?.kind === 'value' ? input : change?.kind === 'value' ? change : null;
      if (d === null) continue;
      dispatchValue(d.id, dom.eventProp({ target: node }, d.prop), { currentTarget: node, type: input?.kind === 'value' ? 'input' : 'change' });
      restoreControl(node);
    }
  }

  // Register a JS handler for an outgoing port (Port.send in the app).
  // Registering a name again replaces the previous handler.
  function onPort(name, fn) {
    outPorts.set(name, fn);
  }

  // Stop everything that outlives a paint: subscriptions (intervals, global
  // key listeners), port registrations in both directions, and any in-flight
  // async completion (fetches, timers), which `alive` turns into no-ops. The
  // DOM is left as-is (the embedder owns the root).
  function unmount() {
    // Features clean up while the instance is still alive (a pending
    // debounce releases its callback), then `alive` turns any other
    // in-flight completion into a no-op.
    for (const hook of unmountHooks.splice(0)) hook();
    stop();
    outPorts.clear();
    files.clear();
    owned.clear();
  }

  // What both unmount and Joy's dev module, retiring the app for a rebuilt
  // one (see www/hot.js), stop: subscriptions, incoming ports, and any
  // in-flight completion. Retiring stops nothing else: outgoing port handlers
  // and picked files stay for the successor, effects under way keep going
  // for it to take over, and it calls nothing in the wasm, which may have
  // trapped (a crash is a common reason to reload).
  function stop() {
    alive = false;
    for (const cleanup of subCleanups.values()) cleanup();
    subCleanups.clear();
    featurePorts.clear();
  }

  const handle = { start, dispatch, dispatchValue, sendPort, onPort, unmount, perf, hydration: () => hydrateOutcome };
  // hot:runtime
  return handle;
}

const MOUNT_OPTIONS = ['wasm', 'root', 'flags', 'dom', 'setup', 'hydrate'];

// ---------------------------------------------------------------------------
// Features
//
// Browser APIs beyond rendering are effects an app reaches by id,
// `joy/media/record` say, through Effect.call (answers once), Effect.send
// (answers nothing) and Sub.listen (events while subscribed). Joy's own
// live in www/features/, an app's custom effects beside its Roc modules,
// and a released app's runtime.js is this core plus the ones whose ids its
// wasm contains (see tools/runtime), so an app ships the code of exactly
// the functions it calls. During development it holds all of them instead.
//
//   defineEffect(id, (args, host) => answer)    for Effect.call and
//       Effect.send. The answer (a Promise is fine) is a WireWriter, bytes,
//       nothing, or NO_REPLY to end a call without answering it. A throw
//       fails the call with the error's name and message.
//   defineSubscription(id, (args, host, emit) => stop)    for Sub.listen. `emit`
//       sends the app an event (a WireWriter or bytes), and `stop` ends
//       the events.
//
// `args` is a WireReader over the arguments the platform module wrote (see
// platform/Wire.roc for the format) and `host` is what the runtime lends an
// effect (see featureHost).

// The custom effects of a project and its packages are a module of their
// own, which a build writes and names in the last line of this file (see
// tools/runtime). Its code is handed what it may use and sees nothing else of
// this file, so what is here can change without breaking a package.
let customEffects = Promise.resolve();
export function loadCustomEffects(load) {
  customEffects = load().then((module) => module.default({ defineEffect, defineSubscription, WireWriter, NO_REPLY, effectError }));
  // A failure is said by the mount it stops.
  customEffects.catch(() => {});
}

// An id without the mark the platform puts around it for a build to find it
// in the wasm (see Id in platform/Effect.roc and Sub.roc):
// `<joy-effect my_app/share_link>` and `<joy-listen my_app/network_changes>`.
// Anything else was not made by the platform's id types, which a build could
// not have seen, so it is no id (null).
const plainId = (text) => (/^<joy-(effect|listen) [^>]+>$/.test(text) ? text.slice(12, -1) : null);

// An id the app made by going around the platform's id types. A build reads
// the ids out of the wasm, where this one is not, so it would work while
// developing and fail once built.
function unmarked(id) {
  const err = new Error(`"${id}" is not an id as Effect.call, Effect.send and Sub.listen take one. Write the id as a string literal in the call.`);
  err.name = 'UnmarkedIdError';
  return err;
}

const definedEffects = new Map(); // id -> run
const definedSubscriptions = new Map(); // id -> start

export function defineEffect(id, run) {
  definedEffects.set(id, run);
}

export function defineSubscription(id, start) {
  definedSubscriptions.set(id, start);
}

// An effect this runtime.js has no JavaScript for. A build finds an app's
// effects in its wasm, so either the runtime.js is older than the app, or
// nothing defines this id: a module's JavaScript file is missing, or the id
// is spelled another way in it. The name is the failure's own, so an
// app never takes it for a browser that lacks the API (NotSupportedError).
function missing(id) {
  const err = new Error(`${id} is not in this runtime.js. Build the app's runtime.js again from its wasm, and check that the JavaScript beside the module that calls it defines this id.`);
  err.name = 'MissingEffectError';
  return err;
}

// Why an effect failed, as "<error name>: <message>". The name is how a
// platform module tells failures apart (a browser's NotAllowedError, say).
function failureReason(err) {
  if (err && typeof err.name === 'string') return `${err.name}: ${err.message}`;
  return `Error: ${err}`;
}

// The answer an effect gives to end a call without answering it.
export const NO_REPLY = Symbol('no reply');

// A failed reply frame: status byte 1, then UTF-8 "<name>: <message>".
export function effectError(name, message) {
  return framed(1, textEncoder.encode(`${name}: ${message}`));
}

// A reply as the platform reads it: the status byte, then the answer.
function framed(status, answer) {
  const body = bytesOf(answer);
  const out = new Uint8Array(body.length + 1);
  out[0] = status;
  out.set(body, 1);
  return out;
}

function bytesOf(value) {
  if (value === undefined || value === null) return new Uint8Array();
  if (value instanceof WireWriter) return value.done();
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError('an effect answers with a WireWriter, bytes or nothing, and a subscription emits a WireWriter or bytes');
}

// Arguments as an effect's JavaScript reads them: the fields the platform module
// wrote, in its order (see platform/Wire.roc). Bytes come out as views,
// never copies.
export class WireReader {
  constructor(bytes) {
    this.buf = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.at = 0;
    // How many values were read, to say which one is wrong.
    this.values = 0;
  }
  // How many bytes are unread.
  left() { return this.buf.length - this.at; }
  // Where the next `size` bytes start, and past them.
  take(size, what) {
    if (size > this.left()) throw wireError('WireEndedError', `The bytes ended in value ${this.values}, ${what}: ${this.left()} of ${this.buf.length} are left at byte ${this.at}.`);
    const at = this.at;
    this.at += size;
    return at;
  }
  // Past the tag of the next value, which has to be `tag`.
  tagged(tag) {
    if (this.left() === 0) throw wireError('WireEndedError', `The bytes ended before value ${this.values + 1}, ${WIRE_KINDS[tag]}.`);
    const found = this.view.getUint8(this.at++);
    this.values += 1;
    if (found !== tag) throw wireError('WireMismatchError', `Value ${this.values} is ${WIRE_KINDS[found] ?? 'no value a writer wrote'}, where the JavaScript reads ${WIRE_KINDS[tag]}.`);
    return WIRE_KINDS[tag];
  }
  u8() { return this.view.getUint8(this.take(1, this.tagged(1))); }
  u16() { return this.view.getUint16(this.take(2, this.tagged(2)), true); }
  u32() { return this.view.getUint32(this.take(4, this.tagged(3)), true); }
  // Exact 64-bit integers as BigInt; u64()/i64() convert to Number when safe.
  u64Big() { return this.view.getBigUint64(this.take(8, this.tagged(4)), true); }
  i64Big() { return this.view.getBigInt64(this.take(8, this.tagged(5)), true); }
  // A JavaScript number, exact up to 2^53 - 1; throws if outside safe range.
  u64() {
    const v = this.u64Big();
    if (v > MAX_SAFE_BIGINT) throw new RangeError(`Wire: u64 value ${v} exceeds Number.MAX_SAFE_INTEGER; use u64Big()`);
    return Number(v);
  }
  i64() {
    const v = this.i64Big();
    if (v < MIN_SAFE_BIGINT || v > MAX_SAFE_BIGINT) throw new RangeError(`Wire: i64 value ${v} is outside safe integer range; use i64Big()`);
    return Number(v);
  }
  f64() { return this.view.getFloat64(this.take(8, this.tagged(6)), true); }
  bool() { return this.view.getUint8(this.take(1, this.tagged(7))) !== 0; }
  // The bytes a length is in front of, for a value of kind `what`.
  sized(what) {
    const len = this.view.getUint32(this.take(4, what), true);
    const at = this.take(len, what);
    return this.buf.subarray(at, at + len);
  }
  bytes() { return this.sized(this.tagged(8)); }
  str() { return textDecoder.decode(this.sized(this.tagged(9))); }
  u16s() {
    const what = this.tagged(10);
    const count = this.view.getUint32(this.take(4, what), true);
    const at = this.take(count * 2, what);
    return Array.from({ length: count }, (_, i) => this.view.getUint16(at + i * 2, true));
  }
  // What is left unread, as it is, for an effect that takes raw bytes: what
  // was not written through a writer has no kinds to read it by.
  remaining() {
    const out = this.buf.subarray(this.at);
    this.at = this.buf.length;
    return out;
  }
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_U64_BIGINT = 0xffffffffffffffffn;
const MIN_I64_BIGINT = -0x8000000000000000n;
const MAX_I64_BIGINT = 0x7fffffffffffffffn;

// The byte in front of each value, which says what it is. platform/Wire.roc
// has the same ones.
const WIRE_KINDS = [undefined, 'a u8', 'a u16', 'a u32', 'a u64', 'an i64', 'an f64', 'a bool', 'bytes', 'a string', 'a list of u16'];

// A read that found something else than it asked for: the Roc and the
// JavaScript of an effect disagree. It fails the call by its own name.
function wireError(name, what) {
  const err = new Error(`${what} The Roc and the JavaScript disagree on what is passed, or on its order.`);
  err.name = name;
  return err;
}

// An answer or an event as an effect's JavaScript writes it, for the platform module
// to read in the same order.
export class WireWriter {
  constructor() {
    this.parts = [];
    this.length = 0;
  }
  push(part) {
    this.parts.push(part);
    this.length += part.length;
    return this;
  }
  // A value's tag, then `size` bytes that `set` fills.
  tagged(tag, size, set) {
    const part = new Uint8Array(size + 1);
    part[0] = tag;
    set(new DataView(part.buffer, 1));
    return this.push(part);
  }
  // A whole number from 0 to `most`, with what is after the point dropped.
  // One that does not fit would wrap into another number, so it is refused.
  whole(n, most, what) {
    const whole = Math.trunc(n);
    if (!(whole >= 0 && whole <= most)) throw new RangeError(`Wire: ${what}(${n}) takes a number from 0 to ${most}`);
    return whole;
  }
  // A safe integer Number or BigInt within [min, max].
  bigint(n, min, max, what) {
    let v;
    if (typeof n === 'bigint') v = n;
    else if (typeof n === 'number' && Number.isSafeInteger(n)) v = BigInt(n);
    else throw new RangeError(`Wire: ${what}(${n}) takes a safe integer or BigInt`);
    if (v < min || v > max) throw new RangeError(`Wire: ${what}(${n}) is out of range (${min} to ${max})`);
    return v;
  }
  u8(n) { return this.tagged(1, 1, (v) => v.setUint8(0, this.whole(n, 0xff, 'u8'))); }
  u16(n) { return this.tagged(2, 2, (v) => v.setUint16(0, this.whole(n, 0xffff, 'u16'), true)); }
  u32(n) { return this.tagged(3, 4, (v) => v.setUint32(0, this.whole(n, 0xffffffff, 'u32'), true)); }
  u64(n) { return this.tagged(4, 8, (v) => v.setBigUint64(0, this.bigint(n, 0n, MAX_U64_BIGINT, 'u64'), true)); }
  i64(n) { return this.tagged(5, 8, (v) => v.setBigInt64(0, this.bigint(n, MIN_I64_BIGINT, MAX_I64_BIGINT, 'i64'), true)); }
  ok() { return this.u8(0); }
  err() { return this.u8(1); }
  f64(n) { return this.tagged(6, 8, (v) => v.setFloat64(0, n, true)); }
  bool(b) { return this.tagged(7, 1, (v) => v.setUint8(0, b ? 1 : 0)); }
  bytes(b) {
    const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
    return this.tagged(8, 4, (v) => v.setUint32(0, bytes.length, true)).push(bytes);
  }
  str(s) {
    const bytes = textEncoder.encode(s);
    return this.tagged(9, 4, (v) => v.setUint32(0, bytes.length, true)).push(bytes);
  }
  u16s(list) {
    return this.tagged(10, 4 + list.length * 2, (v) => {
      v.setUint32(0, list.length, true);
      list.forEach((n, i) => v.setUint16(4 + i * 2, n, true));
    });
  }
  done() {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Start an app and return a handle on it.
//
//   wasm   a URL to fetch, or the module's bytes
//   root   the element to render into
//   flags  the string handed to the app's `init`, "" when it has no use for
//          one. Required because the Roc side has no default either: every
//          `init : Str -> ...` receives something, so the page always says what.
//   dom    the DOM adapter, browser by default. The Node harnesses pass a fake
//          one to drive an app with no browser around.
//   setup  runs before the app starts, so outgoing-port handlers can be
//          registered in time to receive sends from `init`.
//   hydrate  claim the server-rendered children of `root` on the first paint
//          instead of clearing them. The server must have rendered the same
//          view the app's init produces (SSR with joy-html). Mismatches are
//          repaired and warned about. An empty root hydrates as a plain
//          build, so one loader serves both cases. The returned handle's
//          hydration() reports the outcome ({ claimed, mismatch }, or null
//          when hydrate was off), for tests and monitoring. What others
//          change on the page from the call on (a browser extension's nodes
//          and attributes, say) is left to them, except nodes they put in
//          place of the page's own before the app ran (a translation for a
//          text, a wrapper around a video): the app's nodes take their place
//          back, so the page never shows both.
//          Known issue: what others added before the call looks like the
//          server's markup, so the claim may remove it or take it for the
//          app's own (see dropStray in makeRuntime).
export async function mount(options) {
  const { wasm, root, flags, dom = browserDom, setup = null, hydrate = false } = options ?? {};

  // Named options make a typo silent by default, and each of these would fail
  // far from its cause: a misspelled `flags` looks like empty flags, and a
  // misspelled `dom` quietly mounts a test into the real document.
  for (const key of Object.keys(options ?? {})) {
    if (!MOUNT_OPTIONS.includes(key)) {
      throw new TypeError(`mount: unknown option \`${key}\`, expected ${MOUNT_OPTIONS.join(', ')}`);
    }
  }
  if (wasm == null) throw new TypeError('mount: `wasm` is required, a URL to fetch or the module bytes');
  if (root == null) throw new TypeError('mount: `root` is required, the element to render into');
  if (typeof flags !== 'string') throw new TypeError('mount: `flags` is required, the string passed to init ("" when unused)');

  // The server-rendered page is live while the wasm loads, and a browser
  // extension or another script on the page may add nodes to it, set
  // attributes on it or change its text in that time. The claim walk must
  // not take any of that for the server's, so the root is watched from here
  // until the walk runs. What happened before this point cannot be told
  // apart from the server's markup.
  const others = hydrate ? dom.watchOthers?.(root) ?? null : null;
  try {
    let instance = await instantiate(wasm);
    await customEffects.catch((err) => {
      throw new Error(`Joy: the app's custom effects did not load, so it was not started. ${err?.message ?? err}`, { cause: err });
    });
    let rt = makeRuntime(instance.exports, dom, root, hydrate, others);
    const app = { instance, dispatch: rt.dispatch, dispatchValue: rt.dispatchValue, sendPort: rt.sendPort, onPort: rt.onPort, unmount: rt.unmount, perf: rt.perf, hydration: rt.hydration };
    setup?.(app);
    // hot:mount
    rt.start(flags);
    return app;
  } finally {
    others?.take(); // stops watching when the walk did not get to run
  }
}

// A URL streams from the network straight into the compiler, which is faster
// than fetching the bytes first and saves every page the same three lines.
// Streaming only works when the server labels the response `application/wasm`
// though, and plenty of static hosts call it octet-stream, so check the header
// rather than compiling a fallback out of a failure.
async function instantiate(wasm) {
  // A normal host declares no imports and ignores this object entirely. A
  // `joy_bench` build (see host.rs) imports a clock to time its phases, and
  // providing it unconditionally keeps instantiation uniform.
  const imports = { env: { joy_bench_now: () => performance.now() } };
  if (typeof wasm !== 'string') {
    return WebAssembly.instantiate(await WebAssembly.compile(wasm), imports);
  }
  const res = await fetch(wasm);
  if (!res.ok) throw new Error(`mount: could not fetch ${wasm} (${res.status} ${res.statusText})`);
  if (res.headers.get('content-type')?.startsWith('application/wasm')) {
    return (await WebAssembly.instantiateStreaming(res, imports)).instance;
  }
  return WebAssembly.instantiate(await WebAssembly.compile(await res.arrayBuffer()), imports);
}

// Write a text control's value and keep the caret where the user had it.
// A bare assignment moves the caret to the end. The write happens only on
// drift: the common case, the view taking what the user typed, already
// matches, and an assignment would also end an IME composition. The
// selection offsets shift by the length difference, which is what an edit
// before the caret amounts to: a refused insertion of k characters at p
// left the caret at p+k and goes back to p, a refused backspace goes
// forward again, and a normalized value of the same length keeps its
// caret. Clamped to the new value, and a plain assignment for the input
// types (email, number) that expose no selection.
function writeValue(node, v) {
  const before = node.value;
  if (before === v) return;
  // Only the field being typed in has a caret worth keeping. Anywhere else,
  // a detached node in a fresh build included, a plain assignment does, and
  // touching a selection there is work some engines answer with selection
  // events or focus.
  if (node.getRootNode?.().activeElement !== node) {
    node.value = v;
    return;
  }
  let start = null, end = null, dir = null;
  try { start = node.selectionStart; end = node.selectionEnd; dir = node.selectionDirection; } catch {}
  node.value = v;
  if (typeof before !== 'string' || typeof start !== 'number' || typeof node.setSelectionRange !== 'function') return;
  const shift = before.length - v.length;
  const clamp = (n) => Math.max(0, Math.min(v.length, n - shift));
  try { node.setSelectionRange(clamp(start), clamp(end ?? start), dir ?? undefined); } catch {}
}

// Browser DOM adapter.
// An attribute on a non-HTML element, the way the HTML parser would have
// stored it (see foreignAttr).
const foreignAttrOf = (node, k) => foreignAttr(node.namespaceURI === NS.svg ? 'svg' : 'math', k);

// The option index a single-row select shows when nobody has touched it: the
// last option the markup marks selected, else the first enabled one. Used
// to tell a user's pick from the default.
function defaultOptionIndex(select) {
  const options = Array.from(select.options);
  for (let k = options.length - 1; k >= 0; k--) if (options[k].defaultSelected) return k;
  if (select.size > 1) return -1;
  return options.findIndex((o) => !o.disabled);
}

// The element a selector-addressed effect targets, or null: the first match
// inside `within`, the app's root, and otherwise on the page, so copies of an
// app on one page reach their own elements. querySelector
// throws on a selector it cannot parse ("#12": an id cannot start with a
// digit), and such a selector matches nothing either, so it gets the same
// no-op and warning as a missing element instead of killing the app.
function query(selector, within) {
  try {
    return within?.querySelector(selector) ?? document.querySelector(selector);
  } catch {
    return null;
  }
}

// The value an input gets from its markup alone: a detached twin carrying
// the same attributes, sanitized by the browser like the original was.
function pristineValue(input) {
  const twin = input.ownerDocument.createElement('input');
  for (const a of input.attributes) twin.setAttribute(a.name, a.value);
  return twin.value;
}

// Who hears of a URL change the page makes itself (see pushUrl): every app
// on the page that listens, since the URL is the page's.
const urlListeners = new Set();
let warnedNoUrlListener = false;

function urlChanged() {
  for (const fn of [...urlListeners]) fn();
}

// Whether `url` is the URL already showing.
function showsUrl(url) {
  try {
    return new URL(url, location.href).href === location.href;
  } catch {
    return false;
  }
}

// Where a page the browser loads would start: at the element its fragment
// names, or at the top.
function scrollToFragment() {
  let id = location.hash.slice(1);
  try { id = decodeURIComponent(id); } catch {}
  const el = id === '' ? null : document.getElementById(id) ?? document.getElementsByName(id)[0] ?? null;
  if (el) el.scrollIntoView();
  else window.scrollTo(0, 0);
}

export const browserDom = {
  createElement: (tag, ns) =>
    ns === 'svg' || ns === 'math'
      ? document.createElementNS(NS[ns], foreignTagName(ns, tag))
      : document.createElement(tag),
  nsOf: (n) => (n.namespaceURI === NS.svg ? 'svg' : n.namespaceURI === NS.math ? 'math' : 'html'),
  parentOf: (n) => n.parentNode,
  createText: (s) => document.createTextNode(s),
  fragment: () => document.createDocumentFragment(),
  append: (parent, child) => parent.appendChild(child),
  clear: (node) => { node.replaceChildren(); },
  on: (node, event, fn) => node.addEventListener(event, fn),
  setText: (node, s) => { node.nodeValue = s; },
  childrenOf: (node) => Array.from(node.childNodes),
  childCount: (node) => node.childNodes.length,
  // replaceWith and remove do nothing to a node without a parent.
  replaceNode: (oldNode, newNode) => oldNode.replaceWith(newNode),
  insertBefore: (parent, node, anchor) => parent.insertBefore(node, anchor),
  remove: (node) => node.remove(),
  setAttr: (node, k, v) => {
    if (node.namespaceURI !== NS.html) {
      const a = foreignAttrOf(node, k);
      if (a.ns === null) node.setAttribute(a.name, v);
      else node.setAttributeNS(a.ns, a.name, v);
      return;
    }
    node.setAttribute(k, v);
    // Live form-control state follows the property, not the attribute: once
    // the user has interacted, the attribute only describes the default.
    if (k === 'value' && 'value' in node) writeValue(node, v);
    else if (k === 'checked' && 'checked' in node) node.checked = true;
    else if (k === 'selected' && 'selected' in node) node.selected = true;
  },
  // `exact` takes `k` as the qualified name the element reports (from
  // attrNames) rather than a name a view wrote, so a stray lowercase viewbox
  // is removed without touching the viewBox the adjustment would point at.
  removeAttr: (node, k, exact = false) => {
    if (node.namespaceURI !== NS.html) {
      if (exact) {
        node.removeAttribute(k);
        return;
      }
      const a = foreignAttrOf(node, k);
      if (a.ns === null) node.removeAttribute(a.name);
      else node.removeAttributeNS(a.ns, a.name.slice(a.name.indexOf(':') + 1));
      return;
    }
    node.removeAttribute(k);
    if (k === 'value' && 'value' in node) node.value = '';
    else if (k === 'checked' && 'checked' in node) node.checked = false;
    else if (k === 'selected' && 'selected' in node) node.selected = false;
  },
  // Read the named property off the event target, stringified; missing,
  // null and NaN read as "". Booleans arrive as "true"/"false", numbers as
  // their decimal text (see Attribute.on_property).
  eventProp: (e, prop) => {
    const v = e?.target?.[prop];
    return v == null || v !== v ? '' : String(v);
  },
  eventKeyInfo: (e) => ({
    key: e?.key ?? '',
    code: e?.code ?? '',
    ctrl: !!e?.ctrlKey,
    shift: !!e?.shiftKey,
    alt: !!e?.altKey,
    meta: !!e?.metaKey,
    repeat: !!e?.repeat,
    isComposing: !!e?.isComposing,
  }),
  eventPointerInfo: (e) => ({
    clientX: e?.clientX ?? 0,
    clientY: e?.clientY ?? 0,
    pageX: e?.pageX ?? 0,
    pageY: e?.pageY ?? 0,
    offsetX: e?.offsetX ?? 0,
    offsetY: e?.offsetY ?? 0,
    button: e?.button > 0 ? e.button : 0, // pointermove reports -1
    buttons: e?.buttons ?? 0,
    ctrl: !!e?.ctrlKey,
    shift: !!e?.shiftKey,
    alt: !!e?.altKey,
    meta: !!e?.metaKey,
  }),
  // The first picked file, or null (clearing a file input fires change with
  // an empty file list).
  eventFile: (e) => e?.target?.files?.[0] ?? null,
  // The element a selector names, or null, for feature modules (see
  // featureHost).
  element: (selector, within) => query(selector, within),
  showModal: (selector, within) => {
    const el = query(selector, within);
    if (el && typeof el.showModal === 'function' && !el.open) el.showModal();
    return el !== null;
  },
  closeModal: (selector, within) => {
    const el = query(selector, within);
    if (el && typeof el.close === 'function' && el.open) el.close();
    return el !== null;
  },
  // These three report whether the selector matched at all, so the
  // runtime can warn about the ones that did nothing.
  focus: (selector, within) => {
    const el = query(selector, within);
    if (!el || typeof el.focus !== 'function') return el !== null;
    el.focus();
    // A text field gets its caret at the end, where typing continues the
    // value (a bare focus() leaves it at the start). Some input types
    // (email, number) refuse setSelectionRange, which is fine to ignore.
    if (typeof el.setSelectionRange === 'function' && typeof el.value === 'string') {
      try { el.setSelectionRange(el.value.length, el.value.length); } catch {}
    }
    return true;
  },
  onGlobal: (event, fn) => {
    document.addEventListener(event, fn);
    return () => document.removeEventListener(event, fn);
  },
  navigate: (url) => location.assign(url),
  // A new history entry, shown from its fragment's element or from the top
  // as a page the browser loads is. The URL already showing is left alone.
  pushUrl: (url) => {
    if (showsUrl(url)) return;
    history.pushState(null, '', url);
    urlChanged();
    // The apps that heard of it have painted by then.
    queueMicrotask(scrollToFragment);
  },
  // The URL rewritten in place, with the page where it is scrolled to.
  replaceUrl: (url) => {
    if (showsUrl(url)) return;
    history.replaceState(null, '', url);
    urlChanged();
  },
  // The URL rewritten in place without a word to the apps, for a replay
  // that ends where the session was.
  restoreUrl: (url) => history.replaceState(null, '', url),
  // Every change of the URL: Back, Forward and a link to a #fragment of the
  // page, which fire popstate on window (it does not reach document
  // listeners), and pushUrl and replaceUrl above, by any app on the page.
  onUrlChange: (fn) => {
    urlListeners.add(fn);
    window.addEventListener('popstate', fn);
    return () => {
      urlListeners.delete(fn);
      window.removeEventListener('popstate', fn);
    };
  },
  // The clicks on links inside `root` that would load a page of this site
  // in this tab, taken from the browser and handed to `fn` as the link's
  // whole address. A click a handler of the app's own has
  // prevented, one with a modifier key or another button, and a link that
  // opens elsewhere, downloads or leaves the site are the browser's.
  onLinkClick: (root, fn) => {
    const heard = (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (link === null || !root.contains(link)) return;
      const target = link.getAttribute('target');
      if ((target !== null && target !== '' && target !== '_self') || link.hasAttribute('download')) return;
      let url;
      try { url = new URL(link.getAttribute('href'), document.baseURI); } catch { return; }
      if (url.origin !== location.origin) return;
      e.preventDefault();
      if (urlListeners.size === 0 && !warnedNoUrlListener) {
        warnedNoUrlListener = true;
        console.warn('Joy: the app takes over its links with on_link_click, but nothing hears the URL change. Subscribe to Navigation.on_url_change too.');
      }
      fn(url.href);
    };
    root.addEventListener('click', heard);
    return () => root.removeEventListener('click', heard);
  },
  currentUrl: () => location.href,
  setTitle: (title) => { document.title = title; },
  scrollTo: (x, y) => window.scrollTo(x, y),
  clickedAttr: (e, name) => {
    for (let el = e.target; el && el.nodeType === 1; el = el.parentElement) {
      if (el.hasAttribute(name)) return el.getAttribute(name);
    }
    return null;
  },
  textOf: (selector, within) => query(selector, within)?.textContent ?? null,
  observeVisibility: (node, rootMargin, fire) => {
    const observer = new IntersectionObserver(
      (entries) => entries.forEach((entry) => { if (entry.isIntersecting) fire(); }),
      { rootMargin },
    );
    observer.observe(node);
    return () => observer.disconnect();
  },
  // The hydration probes: what a node is (localName keeps SVG's camelCase,
  // the claim walk compares caselessly), what a text node holds, splitting a
  // text node the serializer merged, and reading an attribute back so
  // matching values skip the write.
  elementTag: (n) => (n.nodeType === 1 ? n.localName : null),
  textValue: (n) => (n.nodeType === 3 ? n.nodeValue : null),
  splitText: (n, offset) => n.splitText(offset),
  getAttr: (n, k, exact = false) => n.getAttribute(exact || n.namespaceURI === NS.html ? k : foreignAttrOf(n, k).name),
  attrNames: (n) => n.getAttributeNames(),
  attrName: (n, k) => (n.namespaceURI === NS.html ? k.toLowerCase() : foreignAttrOf(n, k).name),
  // Whether the user changed a server-rendered control before the app
  // booted: its live state against the default the markup gave it.
  userChanged: (n) => {
    if (n.localName === 'select') {
      if (n.multiple) return Array.from(n.options).some((o) => o.selected !== o.defaultSelected);
      const def = defaultOptionIndex(n);
      return Array.from(n.options).some((o, k) => o.selected !== (k === def));
    }
    if (n.type === 'checkbox' || n.type === 'radio') return n.checked !== n.defaultChecked;
    if (n.type === 'file') return false;
    if (n.value === n.defaultValue) return false;
    // The browser sanitizes an input's value, so an untouched one can still
    // read differently from its value attribute: a range without one sits
    // at its midpoint, a color reads #000000, an email loses its spaces.
    // What the same markup gives a fresh input is the default to compare.
    return n.localName !== 'input' || n.value !== pristineValue(n);
  },
  controlState: (n) =>
    n.localName === 'select' ? Array.from(n.options, (o) => o.selected) : { value: n.value, checked: n.checked },
  restoreControlState: (n, s) => {
    if (Array.isArray(s)) {
      Array.from(n.options).forEach((o, k) => { if (k < s.length && o.selected !== s[k]) o.selected = s[k]; });
    } else if (n.type === 'checkbox' || n.type === 'radio') {
      if (n.checked !== s.checked) n.checked = s.checked;
    } else if (n.type !== 'file') {
      writeValue(n, s.value);
    }
  },
  getProp: (n, k) => n[k],
  setProp: (n, k, v) => { if (k === 'value' && 'value' in n) writeValue(n, v); else n[k] = v; },
  // Every radio sharing the node's name within its form (or the document
  // when it has none): the set the browser toggles together.
  radioGroup: (n) => {
    if (!n.name) return [];
    const scope = n.form ?? n.ownerDocument;
    return Array.from(scope.querySelectorAll('input[type="radio"]')).filter((r) => r.name === n.name);
  },
  // The parser parks a template's children in its content fragment, where
  // the claim walk (which builds them as regular children, like
  // createElement) would leave them duplicated.
  clearParsedTemplate: (n) => { if (n.content instanceof DocumentFragment) n.content.replaceChildren(); },
  // Record what others change under `root` until take(): the nodes they
  // add, the attributes they set (by qualified name, as getAttributeNames
  // reports it), the text nodes whose text they change and the parents they
  // take nodes of the page out of. A node of the page they put back
  // somewhere, moved or wrapped in one of theirs, shows up among the added
  // ones but stays the page's. The runtime changes nothing in the meantime,
  // so every change is somebody else's.
  watchOthers: (root) => {
    const seen = { nodes: new Set(), attrs: new Map(), texts: new Set(), cut: new Set() };
    const taken = new Set();
    const note = (records) => {
      for (const r of records) {
        if (r.type === 'childList') {
          // A replaceWith() takes the old node out and puts the new one in
          // within one record, so what it removed is looked at first.
          for (const n of r.removedNodes) {
            if (!seen.nodes.has(n)) {
              seen.cut.add(r.target);
              taken.add(n);
            }
          }
          for (const n of r.addedNodes) if (!taken.has(n)) seen.nodes.add(n);
        } else if (r.type === 'attributes') {
          const name = r.attributeNamespace === null
            ? r.attributeName
            : r.target.getAttributeNodeNS(r.attributeNamespace, r.attributeName)?.name ?? r.attributeName;
          let names = seen.attrs.get(r.target);
          if (names === undefined) seen.attrs.set(r.target, (names = new Set()));
          names.add(name);
        } else {
          seen.texts.add(r.target);
        }
      }
    };
    const observer = new MutationObserver(note);
    observer.observe(root, { childList: true, attributes: true, characterData: true, subtree: true });
    let watching = true;
    return {
      take: () => {
        if (watching) {
          note(observer.takeRecords());
          observer.disconnect();
          watching = false;
        }
        return seen;
      },
    };
  },
};
