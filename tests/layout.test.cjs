const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

test('cached native offsets cannot misalign rows during remount or late media growth', t => {
  const dom = new JSDOM(`<div id="grid">${Array.from({ length: 6 }, (_, index) =>
    `<div data-bxl-cell="tweet" style="position:absolute;transform:translateY(${1000 + index * 100}px)"><div><article data-testid="tweet"><a href="/u/status/${index + 1}"><time>now</time></a></article></div></div>`).join('')}</div>`, { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.eval(fs.readFileSync(path.join(__dirname, '..', 'layout.js'), 'utf8'));
  const layout = new window.BxlVirtualGrid((element, name, value = '') => element.setAttribute(name, value), () => {});
  t.after(() => layout.clear());
  const grid = window.document.querySelector('#grid');
  grid.getBoundingClientRect = () => ({ width: 1600 });
  const cells = [...grid.children];
  let height = 500;
  cells.forEach((cell, index) => {
    cell.getBoundingClientRect = () => ({ width: 280, height: 129, top: 1000 + index * 100 });
    cell.firstElementChild.getBoundingClientRect = () => ({ height });
  });
  const tops = () => cells.filter(cell => cell.isConnected).map(cell => cell.getBoundingClientRect().top + parseFloat(cell.firstElementChild.style.getPropertyValue('--bxl-rise')));
  layout.update(grid);
  assert.deepEqual(tops(), [1000, 1000, 1000, 1000, 1516, 1516]);
  height = 850; layout.update(grid);
  assert.deepEqual(tops(), [1000, 1000, 1000, 1000, 1868, 1868]);
  cells.slice(0, 3).forEach(cell => cell.remove());
  layout.update(grid);
  assert.deepEqual(tops(), [649, 1517, 1517], 'a partial first row remains clear of the next row');
  // A feedback block can become the first mounted cell while the last
  // column of its row is still present. The next row clears both.
  const notice = window.document.createElement('div');
  notice.dataset.bxlCell = 'other';
  notice.innerHTML = '<div>Feedback</div>';
  notice.getBoundingClientRect = () => ({ width: 1168, height: 120, top: 1300 });
  grid.prepend(notice);
  layout.update(grid);
  assert.equal(notice.firstElementChild.style.getPropertyValue('--bxl-rise'), '217px');
  assert.deepEqual(tops(), [649, 1637, 1637]);
  assert.ok(cells.every((cell, index) => cell.style.transform === `translateY(${1000 + index * 100}px)`));
});

test('stable updates and media growth touch only mounted rows after a long scroll', t => {
  const dom = new JSDOM('<div id="grid"><div data-bxl-cell="tweet" style="position:absolute;transform:translateY(100px)"><div><article data-testid="tweet"><a href="/u/status/1"><time>now</time></a></article></div></div></div>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.eval(fs.readFileSync(path.join(__dirname, '..', 'layout.js'), 'utf8'));
  const layout = new window.BxlVirtualGrid((element, name, value = '') => element.setAttribute(name, value), () => {});
  t.after(() => layout.clear());
  const grid = window.document.querySelector('#grid');
  const cell = grid.firstElementChild;
  let height = 320;
  cell.firstElementChild.getBoundingClientRect = () => ({ height });
  layout.update(grid);
  // Simulate retained history without mounting thousands of DOM nodes.
  for (let index = 1; index < 20000; index++) {
    const key = `tweet:${index + 1}`;
    layout.indices.set(key, index);
    layout.positions.set(index, key);
    layout.heights.set(key, 500);
    layout.rows.set(Math.floor(index / 4), 500);
  }
  layout.nextIndex = 20000;
  const visitHistory = () => { throw new Error('routine update traversed the full history'); };
  layout.indices[Symbol.iterator] = visitHistory;
  layout.indices.values = visitHistory;
  layout.heights[Symbol.iterator] = visitHistory;
  layout.update(grid);
  assert.equal(cell.style.getPropertyValue('--bxl-slot-height'), '129px');
  height = 800; layout.update(grid);
  assert.equal(cell.style.getPropertyValue('--bxl-slot-height'), '204px');
  height = 100; layout.update(grid);
  assert.equal(cell.style.getPropertyValue('--bxl-slot-height'), '129px', 'unmounted peers retain their height when visible media shrinks');
});
