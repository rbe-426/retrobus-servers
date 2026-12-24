import test from 'node:test';
import assert from 'node:assert/strict';
import { INEO_SUPPORT_SOURCE, validateIneoSupport } from '../src/lib/ineoSupport.js';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const report = () => ({
  category: INEO_SUPPORT_SOURCE, title: 'Bug', description: 'Description',
  details: { source: INEO_SUPPORT_SOURCE, type: 'bug', page: 'missions', version: '1.00.000', capturedAt: '2026-12-24T15:00:00Z', comment: '', screenshot: png }
});

test('accepts a captured report, a suggestion without image and existing tickets', () => {
  assert.equal(validateIneoSupport(report()), null);
  const suggestion = report();
  suggestion.details.type = 'feature';
  suggestion.details.screenshot = null;
  assert.equal(validateIneoSupport(suggestion), null);
  assert.equal(validateIneoSupport({ title: 'Existing ticket', details: { type: 'performance' } }), null);
});

test('rejects invalid origin, missing text and unsupported types', () => {
  for (const change of [
    r => { r.category = 'GENERAL'; },
    r => { r.title = ' '; },
    r => { r.description = 'x'.repeat(10001); },
    r => { r.details.type = 'invalid'; },
    r => { r.details.capturedAt = 'invalid'; }
  ]) {
    const r = report();
    change(r);
    assert.equal(typeof validateIneoSupport(r), 'string');
  }
});

test('rejects non-PNG, malformed base64, oversized bytes and oversized dimensions', () => {
  for (const screenshot of [
    'data:image/svg+xml;base64,PHN2Zy8+',
    png + '!',
    'data:image/png;base64,' + Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64')
  ]) {
    const r = report();
    r.details.screenshot = screenshot;
    assert.equal(typeof validateIneoSupport(r), 'string');
  }
  const bytes = Buffer.from(png.split(',')[1], 'base64');
  bytes.writeUInt32BE(1601, 16);
  const r = report();
  r.details.screenshot = 'data:image/png;base64,' + bytes.toString('base64');
  assert.equal(typeof validateIneoSupport(r), 'string');
});
