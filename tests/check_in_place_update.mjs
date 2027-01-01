// Node harness verifying that `apply_msg` transfers MODEL into `update` at
// refcount 1 so unshared collections mutate in place instead of allocating an
// O(N) copy on every dispatch.
// Run from the repo root: JOY_OPT=speed node --test tests/check_in_place_update.mjs
import { readFileSync } from 'node:fs';
import { El, byId, fakeDom } from './fakedom.mjs';
import { appRuntime, expect, expectAtMost, wasmPath } from './harness.mjs';

const opt = process.env.JOY_OPT ?? 'dev';
const { mount } = await appRuntime('in_place_update');
const root = new El('#root');
const app = await mount({ wasm: readFileSync(wasmPath('in_place_update')), root, flags: '', dom: fakeDom });
const mutate = byId(root, 'mutate');
const heap = () => app.instance.exports.heap_used();

expect('initial summary', byId(root, 'summary').children[0].text, 'head=0 len=10000');

const before = heap();
for (let i = 0; i < 20; i++) mutate.listeners.click();
const after = heap();
const growth = after - before;

expect('updated summary after 20 mutations', byId(root, 'summary').children[0].text, 'head=20 len=10000');
expect('no free went astray', app.instance.exports.dealloc_miss(), 0);
if (opt !== 'size') {
	// The list is 80,000 bytes (a 131,072-byte span in the host allocator).
	// If MODEL entered `update` at rc >= 2, `List.set` allocates a second
	// 131 KB span while the old one is still retained, growing `heap_used`
	// past 80 KB. With rc == 1 in-place mutation, only tiny view/message
	// allocations touch the bump region.
	expectAtMost('in-place update does not allocate a second 80 KB list buffer (bytes)', growth, 16_384);
}
