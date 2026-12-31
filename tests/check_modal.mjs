// Node harness for modal: DOM.show_modal/close_modal commands cross as effects, hit
// the dialog matched by the CSS selector, and compose with model updates
// (including an arm that keeps the model unchanged but still runs its effect).
// Run from the repo root: node tests/check_modal.mjs
import { readFileSync } from 'node:fs';
import { createFakeDocument, find, htmlBare } from './fakedom.mjs';
import { appRuntime, expect, wasmPath } from './harness.mjs';

const { mount } = await appRuntime('modal');

const bytes = readFileSync(wasmPath('modal'));

const page = createFakeDocument();
const { root, dom, dialogs, modalCalls } = page;
const app = await mount({ wasm: bytes, root, flags: '', dom });

expect('dialog rendered', dialogs.length, 1);
expect('dialog closed initially', !!dialogs[0].open, false);
expect('no modal calls yet', modalCalls.length, 0);

// Open: the model updates AND the dialog opens (paint before effects, so
// the dialog exists/has fresh content when showModal runs).
find(root, 'Delete everything').listeners.click();
expect('show_modal reached the dialog', dialogs[0].open, true);
expect('show call recorded', JSON.stringify(modalCalls[0]), JSON.stringify({ kind: 'show', selector: '#confirm' }));
expect('model updated alongside', htmlBare(root).includes('Opened 1, confirmed 0'), true);

// Confirm: closes and counts.
find(root, 'Yes, delete').listeners.click();
expect('close_modal closed the dialog', !!dialogs[0].open, false);
expect('confirm counted', htmlBare(root).includes('Opened 1, confirmed 1'), true);

// Dismiss: update keeps the model unchanged, but the close effect still runs.
find(root, 'Delete everything').listeners.click();
expect('reopened', dialogs[0].open, true);
find(root, 'Keep it').listeners.click();
expect('dismiss closed the dialog despite unchanged model', !!dialogs[0].open, false);
expect('dismiss changed no counts', htmlBare(root).includes('Opened 2, confirmed 1'), true);

app.unmount();
page.dispose();
