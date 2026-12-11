import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { vehicleFuelInput, FuelInputError } from '../src/lib/vehicleFuelInput.js';

const reading = { fuel: 25, mileage: 123456, fuelRecordedAt: '2026-12-11' };

test('fuel updates exclude characteristics and retain the reading date and mileage', () => {
  const result = vehicleFuelInput({ ...reading, caracteristiques: [], description: 'overwrite' });
  assert.equal(result.fuel, 25);
  assert.equal(result.fuelMileage, 123456);
  assert.equal(result.mileage, 123456);
  assert.equal(result.fuelRecordedAt.toISOString(), '2026-12-11T00:00:00.000Z');
  assert.equal('caracteristiques' in result, false);
  assert.equal('description' in result, false);
  assert.equal(vehicleFuelInput({ ...reading, fuel: 0, mileage: 0 }).fuel, 0);
});

test('invalid or missing readings are explicitly rejected', () => {
  for (const patch of [
    { fuel: null }, { fuel: '' }, { fuel: false }, { fuel: 101 }, { fuel: -1 },
    { mileage: '' }, { mileage: -5 }, { mileage: Infinity },
    { fuelRecordedAt: '' }, { fuelRecordedAt: '2026-02-30' }
  ]) assert.throws(() => vehicleFuelInput({ ...reading, ...patch }), FuelInputError);
});

test('saving fuel then reloading the vehicle list preserves technical data and returns the reading', async () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const routes = new Map();
  let vehicle = { id: 920, parc: '920', caracteristiques: '[{"label":"Moteur","value":"existant"}]' };
  let writes = 0;
  const prisma = {
    vehicle: {
      update: async ({ data }) => { writes++; vehicle = { ...vehicle, ...data }; return vehicle; },
      findMany: async ({ select }) => [Object.fromEntries(Object.keys(select).map(key => [key, vehicle[key]]))]
    }
  };
  const app = Object.fromEntries(['put', 'get'].map(method => [
    method, (paths, ...handlers) => paths.forEach(path => routes.set(`${method} ${path}`, handlers.at(-1)))
  ]));
  const fuelStart = source.indexOf("app.put(['/vehicles/:parc/fuel'");
  const fuelEnd = source.indexOf("app.put(['/vehicles/:parc','", fuelStart);
  const listStart = source.indexOf("app.get(['/vehicles', '/api/vehicles']");
  const listEnd = source.indexOf("app.post(['/vehicles', '/api/vehicles']", listStart);
  assert.ok(fuelStart >= 0 && fuelEnd > fuelStart && listStart >= 0 && listEnd > listStart);
  vm.runInNewContext(source.slice(fuelStart, fuelEnd) + source.slice(listStart, listEnd), {
    app, prisma, vehicleFuelInput, FuelInputError, requireAuth() {}, console
  });
  let status = 200;
  let payload;
  const res = { status(code) { status = code; return this; }, json(value) { payload = value; return this; } };
  await routes.get('put /vehicles/:parc/fuel')({ params: { parc: '920' }, body: { ...reading, caracteristiques: [] } }, res);
  assert.equal(status, 200);
  assert.equal(writes, 1);
  await routes.get('get /vehicles')({}, res);
  assert.equal(payload[0].fuel, 25);
  assert.equal(payload[0].fuelMileage, 123456);
  assert.equal(payload[0].caracteristiques, '[{"label":"Moteur","value":"existant"}]');
  assert.equal(payload[0].fuelRecordedAt.toISOString(), '2026-12-11T00:00:00.000Z');
  await routes.get('put /vehicles/:parc/fuel')({ params: { parc: '920' }, body: {} }, res);
  assert.equal(status, 400);
  assert.equal(writes, 1);
});
