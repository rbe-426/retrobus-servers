import assert from 'node:assert/strict';
import test from 'node:test';
import { validateContentConfig } from '../src/lib/ineoDesktop.js';

const block = (kind, extra = {}) => ({ kind, text: '', announcementId: '', pauseMs: 300, rate: 100, pitch: 0, ...extra });
const sequence = () => ({
  enabled: true, distanceMeters: 150,
  blocks: [block('TEXT', { text: 'Prochain arrêt', rate: 80, pitch: -2 }), block('PAUSE'), block('STOP')]
});
const modules = () => ({
  enabled: true, before: sequence(), arrival: { enabled: false, distanceMeters: 50, blocks: [] },
  intro: sequence(), welcome: sequence(), terminus: sequence(),
  traffic: [{ line: '402', text: 'Déviation en centre-ville' }],
  stops: [{ line: '402', city: 'Ville', label: 'Gare', lat: 48, lng: 2,
    stopText: 'Gare centrale', lineText: 'quatre cent deux', directionText: 'Centre-ville',
    custom: false, before: sequence(), arrival: { enabled: false, distanceMeters: 50, blocks: [] } }]
});

test('published content preserves ordered modules, manual variables and inherited settings', () => {
  const input = modules();
  input.before.blocks.push(block('LINE'), block('DIRECTION'), block('TRAFFIC'));
  const result = validateContentConfig({ announcementModules: input });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.value.announcementModules, { ...input, lines: [], stops: input.stops.map(s => ({ ...s, direction: '' })) });
  assert.equal(validateContentConfig({}).value.announcementModules, null);
});

test('line templates and stops remain independent in each direction', () => {
  const input = modules();
  const template = direction => ({
    line: '402', direction, custom: false, lineText: 'quatre cent deux', destination: direction,
    before: sequence(), arrival: sequence(), intro: sequence(), welcome: sequence(), terminus: sequence()
  });

  input.lines = [template('ALLER'), template('RETOUR')];
  input.stops[0].direction = 'ALLER';
  input.stops.push({ ...input.stops[0], direction: 'RETOUR' });
  const result = validateContentConfig({ announcementModules: input });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.value.announcementModules, input);
  input.lines.push(template('ALLER'));
  assert.match(validateContentConfig({ announcementModules: input }).error, /dupliqu/);
});

test('old line compositions remain custom while new inheritance is persisted', () => {
  const input = modules();
  input.lines = [{
    line: '402', direction: 'ALLER', lineText: '402', destination: 'Gare',
    before: sequence(), arrival: sequence(), intro: sequence(), welcome: sequence(), terminus: sequence()
  }];
  assert.equal(validateContentConfig({ announcementModules: input }).value.announcementModules.lines[0].custom, true);
  input.lines[0].custom = false;
  const stored = validateContentConfig({ announcementModules: input }).value.announcementModules;
  assert.equal(stored.lines[0].custom, false);
  assert.deepEqual(stored.intro, input.intro);
  assert.deepEqual(stored.welcome, input.welcome);
  assert.deepEqual(stored.terminus, input.terminus);
});

test('existing announcement references preserve their media dependency', () => {
  const input = modules();
  input.before.blocks.push(block('EXISTING', { announcementId: 'old' }));
  assert.match(validateContentConfig({ announcementModules: input }).error, /introuvable/);
  const file = 'a'.repeat(32) + '.wav';
  const result = validateContentConfig({ announcementModules: input, announcements: [{ id: 'old', soundFile: file }] });
  assert.equal(result.error, undefined);
  assert.ok(result.value.files.includes(file));
});

test('rejects invalid block settings rather than dropping or silently changing them', () => {
  for (const change of [
    m => { m.before.blocks[0].pitch = 11; },
    m => { m.before.blocks[0].rate = 49; },
    m => { m.before.blocks[1].pauseMs = 10001; },
    m => { m.before.blocks[0].kind = 'SCRIPT'; },
    m => { m.before.distanceMeters = -1; },
    m => { m.before.blocks = Array.from({ length: 41 }, () => block('STOP')); },
    m => { m.stops.push(m.stops[0]); },
    m => { m.stops[0].lat = 91; },
    m => { m.enabled = 'true'; }
  ]) {
    const input = modules();
    change(input);
    assert.ok(validateContentConfig({ announcementModules: input }).error);
  }
});
