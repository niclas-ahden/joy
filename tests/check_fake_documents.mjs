import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakeDocument, El, FakeFile, parsedCopy } from './fakedom.mjs';
import { countingDom } from './harness.mjs';

function screen() {
  const page = createFakeDocument({ url: '/start' });
  const { root, dom } = page;
  const section = dom.createElement('section');
  const field = dom.createElement('input');
  const dialog = dom.createElement('dialog');
  dom.setAttr(field, 'id', 'option');
  dom.setAttr(field, 'name', 'group');
  dom.setAttr(field, 'type', 'radio');
  dom.setAttr(dialog, 'id', 'detail');
  dom.append(root, section);
  dom.append(section, field);
  dom.append(section, dialog);
  return { page, section, field, dialog };
}

test('two simultaneous mounts can use the same selectors and radio names', () => {
  const a = screen(), b = screen();
  for (const { page, field } of [b, a]) {
    assert.equal(page.dom.element('#option'), field);
    assert.deepEqual(page.dom.radioGroup(field), [field]);
  }
  assert.equal(b.page.dom.focus('#option'), true);
  assert.equal(b.page.focused.el, b.field);
  assert.equal(a.page.focused.el, null);
  assert.equal(a.page.dom.showModal('#detail'), true);
  assert.equal(a.dialog.open, true);
  assert.equal(b.dialog.open, undefined);
  assert.equal(b.page.modalCalls.length, 0);
  a.page.dom.remove(a.section);
  assert.equal(a.page.dom.focus('#option'), false);
  assert.equal(a.page.dom.element('#option'), null);
  assert.equal(a.page.dom.closeModal('#detail'), false);
  assert.deepEqual(a.page.dom.radioGroup(a.field), []);
  a.page.dispose();
  assert.equal(b.page.dom.element('#option'), b.field);
  b.page.dispose();
});

test('selectors follow tree order, including hydrated markup and moves', () => {
  const { page, section, field } = screen();
  const copy = createFakeDocument({ root: parsedCopy(page.root) });
  assert.notEqual(copy.dom.element('#option'), field);
  assert.equal(copy.dom.element('#option'), copy.root.children[0].children[0]);
  const earlier = page.dom.createElement('input');
  page.dom.insertBefore(section, earlier, field);
  assert.equal(page.dom.element('input'), earlier);
  page.dom.remove(earlier);
  assert.equal(page.dom.element('input'), field);
  const counted = countingDom(page.dom);
  assert.equal(counted.dom.createElement('svg', 'svg').ns, 'svg');
  page.dispose();
  copy.dispose();
});

test('disposal releases document state and leaves the other document live', () => {
  const { page: a, section, field } = screen();
  const { page: b } = screen();
  const events = [];
  for (const [name, page] of [['a', a], ['b', b]]) {
    page.dom.onUrlChange(() => events.push([name, page.dom.currentUrl()]));
    page.dom.onLinkClick(page.root, url => events.push([name, url]));
    page.dom.onGlobal('resize', () => {});
    page.dom.observeVisibility(page.root, '', () => {}, false);
    page.dom.on(page.root, 'click', () => {});
    page.dom.focus('#option');
  }
  a.dom.showModal('#detail');
  a.dom.setTitle('First');
  a.dom.scrollTo(3, 7);
  a.dom.pushUrl('/one');
  b.popstate('/two');
  b.linkClick(b.root, '/link');
  assert.deepEqual(events, [['a', '/one'], ['b', '/two'], ['b', '/link']]);
  assert.equal(a.dom.currentUrl(), '/one');
  assert.equal(b.document.title, '');
  assert.equal(b.scrolls.length, 0);
  const watch = a.dom.watchOthers(a.root);
  const previous = b.dom.watchOthers(b.root);
  a.others.setAttr(field, 'title', 'visible');
  assert.equal(previous.take().attrs.size, 0);
  const global = a.activeGlobalListeners()[0];
  const observer = a.activeObservers()[0];
  field.fakeFile = new FakeFile('empty', '');
  a.dom.on(field, 'change', () => {});
  a.dispose();
  a.dispose();
  assert.equal(a.root.children.length, 0);
  assert.equal(a.root.listenerCount('click'), 0);
  assert.equal(field.listenerCount('change'), 0);
  assert.equal(a.dom.eventFile({ target: field }), null);
  assert.equal(a.document.title, '');
  assert.equal(a.dom.currentUrl(), '/start');
  assert.equal(a.focused.el, null);
  assert.equal(global.active, false);
  assert.equal(observer.active, false);
  for (const history of [a.elements, a.dialogs, a.modalCalls, a.focusCalls, a.scrolls,
    a.navigations, a.observers, a.globalListeners, a.urlListeners, a.linkListeners]) {
    assert.equal(history.length, 0);
  }
  a.others.append(a.root, new El('div'));
  assert.equal(watch.take().nodes.size, 0);
  assert.equal(section.parent, null);
  assert.equal(b.activeGlobalListeners().length, 1);
  assert.equal(b.activeObservers().length, 1);
  assert.equal(b.activeUrlListeners().length, 1);
  assert.equal(b.dom.currentUrl(), '/two');
  assert.equal(b.root.listenerCount('click'), 1);
  b.dispose();
});
