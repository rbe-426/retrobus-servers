import assert from 'node:assert/strict';
import test from 'node:test';
import { maintenanceInput, serviceScheduleInput, MaintenanceInputError } from '../src/lib/vehicleMaintenanceInput.js';

test('maintenance keeps the entered mileage, mechanic, location and notes', () => {
  const data = maintenanceInput({ description: ' Vidange ', cost: '42.50', mileage: '12345', performedBy: ' Atelier ', location: ' Depot ', notes: ' Filtre changé ' });
  assert.equal(data.description, 'Vidange');
  assert.equal(data.cost, 42.5);
  assert.equal(data.mileage, 12345);
  assert.equal(data.performedBy, 'Atelier');
  assert.equal(data.location, 'Depot');
  assert.equal(data.notes, 'Filtre changé');
  assert.ok(data.updatedAt instanceof Date);
});

test('invalid inputs are rejected rather than truncated or silently stored', () => {
  for (const body of [
    { description: ' ' }, { description: 'Test', cost: '12oops' },
    { description: 'Test', cost: -1 }, { description: 'Test', mileage: '12.5' },
    { description: 'Test', date: 'invalide' }, { description: 'Test', date: '2027-02-29' },
    { description: 'Test', date: false }, { description: 'Test', cost: true },
    { description: 'Test', cost: [] }, { description: 'Test', mileage: 2147483648 }
  ]) assert.throws(() => maintenanceInput(body), MaintenanceInputError);
  const empty = maintenanceInput({ description: 'Test', cost: '', mileage: '' });
  assert.equal(empty.cost, 0);
  assert.equal(empty.mileage, null);
});

test('schedule preserves the chosen date and satisfies the required update timestamp', () => {
  const data = serviceScheduleInput({ serviceType: 'oil_change', plannedDate: '2027-03-15', notes: 'Prévoir filtre' });
  assert.equal(data.plannedDate.toISOString(), '2027-03-15T00:00:00.000Z');
  assert.equal(data.notes, 'Prévoir filtre');
  assert.ok(data.updatedAt instanceof Date);
  assert.throws(() => serviceScheduleInput({ plannedDate: 'invalide' }), MaintenanceInputError);
  assert.throws(() => serviceScheduleInput({ plannedDate: '2027-02-30' }), MaintenanceInputError);
  assert.equal(serviceScheduleInput({ plannedDate: '2028-02-29' }).plannedDate.toISOString(), '2028-02-29T00:00:00.000Z');
});
