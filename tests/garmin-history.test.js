import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize, UnsupportedActivity } from '../src/import.js';
import { recentRange } from '../src/analysis.js';

test('Los periodos incluyen hoy en Madrid incluso al cambiar de hora o año', () => {
  assert.deepEqual(recentRange(7, '2026-03-29T22:30:00Z'), { from: '2026-03-24', to: '2026-03-30' });
  assert.deepEqual(recentRange(28, '2026-01-01T10:00:00Z'), { from: '2025-12-05', to: '2026-01-01' });
  assert.deepEqual(recentRange(90, '2026-12-14T10:00:00Z'), { from: '2026-09-16', to: '2026-12-14' });
});
test('Solo las incompatibilidades conocidas se pueden omitir', () => {
  const data = { start: '2026-01-01', points: [] };
  assert.throws(() => normalize(data), UnsupportedActivity);
  assert.throws(() => normalize({ ...data, sport: 'cycling' }), UnsupportedActivity);
  assert.throws(
    () => normalize({ ...data, start: 'invalid' }),
    (e) => !(e instanceof UnsupportedActivity),
  );
});
