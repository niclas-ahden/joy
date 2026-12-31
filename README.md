# Joy

[![Joy](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fniclas-ahden.github.io%2Fjoy%2Fbadges.json&query=%24.joy&label=Joy&color=7c38f5)](https://github.com/niclas-ahden/joy/releases/latest) [![Roc](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fniclas-ahden.github.io%2Fjoy%2Fbadges.json&query=%24.roc&label=Roc&color=7c38f5)](https://www.roc-lang.org/install)

Joy is a full-stack web framework in Roc! It's a jolt of happiness for those wanting a fast and productive way to write high-quality web applications.

You use The Elm Architecture on the front-end and any Roc back-end you'd like. You're able to share code like views and API definitions, and have type-safety from the database to the browser.

[Joy Guide & Quick start](https://niclas-ahden.github.io/joy/) • [Docs](https://niclas-ahden.github.io/joy/latest/) • [Playground](https://niclas-ahden.github.io/joy/editor/index.html) • [Roc Zulip](https://roc.zulipchat.com/)

Want me to walk you through it? Here's an introduction to Joy on YouTube :)

[![An introduction to Joy, watch it on YouTube](.github/readme/intro.jpg)](https://www.youtube.com/watch?v=FN2VwXFcM1s&t=1666s)

## Status

Joy was started as a labour of love to *get to* use Roc for client work. Now it's a great framework that you can be really productive in. It's currently being used in production in a number of businesses, and we have a strong testing focus to ensure that we don't unintentionally break things.

The most desired features of Joy are already in place, and you can use them to build fully-featured web apps today. Joy's full-stack features are also in, but there are no guides or examples for those yet. The next release is focused on full-stack apps and will feature a guide and examples to get you going!

If you're new to Joy and need some help, then ping [Niclas Åhdén](https://roc.zulipchat.com/#user/524503) on [the Roc Zulip](https://roc.zulipchat.com/) and I'll help you out :)

Have fun and expect changes as we continue to improve Joy!

## Example

A client-side counter:

```roc
app [Model, Msg, init, update, view, subscriptions] {
    pf: platform "https://github.com/niclas-ahden/joy/releases/download/0.35.1/FtRCTy7CSPSdS2vLzGJPwYfcGurQfoaADXPNT8aJBBCr.tar.zst",
    html: "https://github.com/niclas-ahden/joy-html/releases/download/0.18.0/6XAQypURmG12GNMHHZmjcXVGtctYy52mmPZoaUMWejRK.tar.zst",
}

import html.Html exposing [div, button, text]
import html.Attribute exposing [on_click]
import pf.Effect

Model : { count : I64 }

Msg : [Increment, Decrement]

init : Str -> (Model, List(Effect(Msg)))
init = |_| ({ count: 0 }, [])

update : Model, Msg -> (Model, List(Effect(Msg)))
update = |model, msg|
    match msg {
        Increment => ({ count: model.count + 1 }, [])
        Decrement => ({ count: model.count - 1 }, [])
    }

view : Model -> Html(Msg)
view = |model|
    div(
        [],
        [
            button([on_click(Increment)], [text("+")]),
            text(model.count.to_str()),
            button([on_click(Decrement)], [text("-")]),
        ],
    )

subscriptions = |_model| []
```

[Run it in your browser](https://niclas-ahden.github.io/joy/#example-counter)

## Getting started

[The Joy guide](https://niclas-ahden.github.io/joy/) gets you going step by step, and everything in it runs right in your browser.

* New to Joy? [Start from the beginning](https://niclas-ahden.github.io/joy/#welcome)
* Already know Joy? [Go straight to installation](https://niclas-ahden.github.io/joy/#install)

## Performance

Joy is tracked against the [js-framework-benchmark](https://github.com/krausest/js-framework-benchmark), with keyed and non-keyed entries. Numbers below are from a local run and give you a rough idea of our relative performance:

| | Joy (keyed) | Joy (non-keyed) | Elm (keyed) | Elm (non-keyed) | Leptos | SolidJS | React | vanilla JS |
|---|---|---|---|---|---|---|---|---|
| CPU geomean (ms) | 29.6 | 26.7 | 31.7 | 29.0 | 29.0 | 26.0 | 40.7 | 22.4 |
| Slowdown vs best | 1.42× | 1.28× | 1.52× | 1.39× | 1.39× | 1.24× | 1.95× | 1.07× |
| Memory (MB) | 3.6 | 3.6 | 1.3 | 1.3 | 3.5 | 1.0 | 2.2 | 0.8 |
| Bundle, compressed (KB) | 27.5 | 27.3 | 7.9 | 8.2 | 48.8 | 4.5 | 51.4 | 2.4 |

Bundle is the brotli-compressed transfer of everything the page loads, so for Joy that covers the WASM, the JS runtime, and the HTML. The WASM is the bulk of it at 22.1 KB, and the minified JS runtime is 5.0 KB.

Every framework in the table was measured in one session on a machine running NixOS, x86, AMD 9950X. Hopefully we can get Joy into the official benchmark soon!

### And of course it runs DOOM

What better test of real-world performance than porting DOOM to Roc & Joy and running it in the browser? :P

[![DOOM running in Joy, watch it on YouTube](.github/readme/doom.jpg)](https://www.youtube.com/watch?v=FN2VwXFcM1s&t=2055s)

## Contributing

Contributions are very welcome, including feature requests, design discussion, etc.

## Development setup

### Dependencies

Clone the repo and use the included Nix flake to set up your development environment:

```sh
$ nix develop # Oh, lord, have mercy! This is great!
```

If you don't want to use Nix then please install:

* `roc` built from source at the commit `flake.nix` pins in `roc-src.url`.
* `rustc` (v1.94 + `wasm32-unknown-unknown`)
* `node` (v22)
* `watchexec`
* `playwright` with its browsers, for the browser E2E suite (`npm install -g playwright && playwright install chromium firefox webkit`)

The scripts in the repo root are Roc programs: on Linux and macOS their shebang runs them (`./tests.roc --opt=speed`), on Windows hand them to roc (`roc ./tests.roc --opt=speed`), which works everywhere.

### Starting a project from your clone

To start a project that builds against your clone instead of a release, run the command line from the clone and name the clone:

```sh
$ roc run ~/src/joy/cli/main.roc init --joy-checkout ~/src/joy
```

### Running an example

To serve an [example](https://github.com/niclas-ahden/joy/tree/main/examples) from your clone while you work on Joy:

```sh
$ ./watch.roc examples/hello.roc
```

The application should now be available at: [`http://localhost:8000`](http://localhost:8000)

That builds at `--opt=speed`, the default. To pick another level, pass it after the script: `./watch.roc --opt=dev examples/hello.roc`.

The app is recompiled when you save. Refresh the browser to see the change.

### Running the tests

```sh
$ ./tests.roc                # Roc unit tests and the fake-DOM harnesses in tests/
$ ./e2e.roc                  # the browser suite in tests/e2e/, in headless Chromium
$ ./e2e.roc --browser=all    # the same in Chromium, Firefox and WebKit
$ roc cli/tests.roc          # the tests of the ./joy command line
$ ./examples.roc             # the suite of each example that has one (examples/*/tests.roc)
```

`./tests.roc` and `./e2e.roc` build at `--opt=dev`, the quickest while you work. Add `--opt=speed` to test the builds an app ships with. CI runs every level, and each one builds into its own `build/<opt>/`.

**The fake-DOM harnesses** in `tests/` mount the built apps on a fake DOM and cover the app and runtime logic.

* They find elements the way the browser suite does: by role and accessible name, label or test id (`byRole`, `byLabel` and `byTestId` in `tests/fakedom.mjs`).
* They can put a work budget on a step. `meter` in `tests/harness.mjs` counts patch ops and DOM mutations, so a test can check that a click cost one text write and no rebuild.

For tests that share a process, import `createFakeDocument` from `tests/fakedom.mjs`. Each document owns its selectors, focus, dialogs, location, listeners and recorded calls. Use `page.others` for external edits and `countingDom(page.dom)` for work budgets. Pass `{ root: parsedCopy(source) }` to hydrate an existing tree.

```js
const page = createFakeDocument({ url: '/inbox' });
const app = await mount({ wasm, root: page.root, dom: page.dom, flags: '' });
try {
  // Drive the app and inspect page.focused.el or page.navigations.
} finally {
  app.unmount();
  page.dispose();
}
```

**The browser suite** in `tests/e2e/` runs on [roc-spec](https://github.com/niclas-ahden/roc-spec) and [roc-playwright](https://github.com/niclas-ahden/roc-playwright). It covers the parts which actually need a real browser, such as event dispatch and bubbling, `<dialog>`, the History API, WebCrypto, fetch, real timers, keyboard and mouse input, and recording from a fake microphone.
