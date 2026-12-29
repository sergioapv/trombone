import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../logic.js';

const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} != ${b}`);

test('mapping works in both horizontal directions', () => {
  near(L.slideT(0.4, 0.4, 0.9), 0); near(L.slideT(0.9, 0.4, 0.9), 1);
  near(L.slideT(0.6, 0.6, 0.1), 0); near(L.slideT(0.1, 0.6, 0.1), 1);
  near(L.slideT(0.35, 0.6, 0.1), 0.5); near(L.slideT(2, 0.4, 0.9), 1);
  near(L.volumeFrom(0.8, 0.8, 0.3), 0); near(L.volumeFrom(0.3, 0.8, 0.3), 1);
  assert.ok(L.amplitude(0) > 0.01);
});

test('ranges: closed is highest, names in Portuguese', () => {
  assert.deepEqual([L.pitchAt(0, 'pos7'), L.pitchAt(1, 'pos7')], [58, 52]);
  assert.deepEqual([L.pitchAt(0, 'oct1'), L.pitchAt(1, 'oct1')], [58, 46]);
  assert.deepEqual([L.pitchAt(0, 'oct2'), L.pitchAt(1, 'oct2')], [70, 46]);
  assert.equal(L.noteName(58), 'Si♭'); assert.equal(L.noteName(52), 'Mi'); assert.equal(L.noteName(60), 'Dó');
});

test('tuning warp is continuous, monotonic and attracts to semitones', () => {
  for (const range of Object.keys(L.RANGES)) {
    let prev = L.pitchAt(0, range, L.MAGNET);
    for (let i = 1; i <= 20000; i++) {
      const p = L.pitchAt(i / 20000, range, L.MAGNET);
      assert.ok(p < prev, 'monotonic'); assert.ok(prev - p < 0.01, 'continuous');
      prev = p;
    }
    near(L.pitchAt(1, range, L.MAGNET), L.pitchAt(1, range), 1e-9);
  }
  assert.ok(Math.abs(L.warpSemitones(3.2, L.MAGNET) - 3) < 0.2 * 0.5);
  assert.ok(L.magnetStrength(0) > 0.8); assert.equal(L.magnetStrength(30), 0);
});

test('pinch hysteresis at 35% and 55%', () => {
  const th = L.pinchThresholds(1.0, 0.2);
  near(th.on, 0.48); near(th.off, 0.64);
  assert.equal(L.pinchState(false, 0.5, th), false);
  assert.equal(L.pinchState(false, 0.47, th), true);
  assert.equal(L.pinchState(true, 0.6, th), true);
  assert.equal(L.pinchState(true, 0.65, th), false);
});

test('one euro follows a fast slide with little lag and smooths jitter', () => {
  const f = new L.OneEuro({ minCutoff: 1.5, beta: 8 });
  let out;
  for (let i = 0; i <= 15; i++) out = f.filter((i / 15) * 0.6, i / 30);
  assert.ok(0.6 - out < 0.05, `lag ${0.6 - out}`);
  f.reset();
  const vals = Array.from({ length: 90 }, (_, i) => f.filter(0.5 + (i % 2 ? 0.004 : -0.004), i / 30));
  assert.ok(Math.abs(vals[88] - vals[89]) < 0.003);
});

test('features are mirrored; cover crop', () => {
  const lm = Array.from({ length: 21 }, () => ({ x: 0.2, y: 0.4, z: 0 }));
  const world = lm.map(() => ({ x: 0, y: 0, z: 0 }));
  world[9] = { x: 0, y: 0.1, z: 0 }; world[8] = { x: 0.05, y: 0, z: 0 };
  const h = L.handFeatures(lm, world);
  near(h.x, 0.8); near(h.ratio, 0.5);
  const r = L.coverRect(640, 480, { x: 0, y: 0, w: 390, h: 780 });
  near(r.h, 780); near(r.w, 1040); near(r.x, -325);
});

// Conduz a máquina de estados a 30 fps.
function drive(c, sample, seconds, clock, jitter = 0.002) {
  const events = [];
  for (let i = 0; i < seconds * 30; i++) {
    clock.t += 1 / 30;
    const n = () => (Math.random() - 0.5) * jitter;
    const s = sample ? { time: clock.t, visible: true, ratio: sample.ratio + n(), x: sample.x + n(), y: sample.y + n() }
      : { time: clock.t, visible: false };
    const e = L.calibrationStep(c, s);
    if (e) { events.push(e); break; }
  }
  return events[0] || null;
}
const open = { ratio: 1.0, x: 0.5, y: 0.5 };

test('full calibration, both directions', () => {
  for (const x1 of [0.85, 0.12]) {
    const c = L.createCalibration(); const clock = { t: 0 };
    for (const s of [open, { ...open, ratio: 0.2 }, { ratio: 0.2, x: 0.5, y: 0.5 }, { ratio: 0.2, x: x1, y: 0.5 },
      { ratio: 0.2, x: 0.5, y: 0.8 }, { ratio: 0.2, x: 0.5, y: 0.3 }]) {
      assert.equal(drive(c, s, 5, clock), 'success');
    }
    assert.ok(c.done); assert.ok(L.validCalibration(c.values));
    near(c.values.x1, x1, 0.01); near(c.values.y1, 0.3, 0.01);
  }
});

test('needs get-ready plus hold; losing or moving the hand resets', () => {
  const c = L.createCalibration(); const clock = { t: 0 };
  assert.equal(drive(c, open, 2.0, clock), null);
  assert.ok(c.progress > 0.6);
  drive(c, null, 0.1, clock); assert.equal(c.progress, 0);
  drive(c, open, 0.6, clock); const before = c.progress;
  drive(c, { ...open, x: 0.7 }, 0.04, clock); assert.ok(c.progress < before);
  for (let i = 0; i < 90; i++) { // sempre a mexer: nunca avança
    clock.t += 1 / 30;
    assert.equal(L.calibrationStep(c, { time: clock.t, visible: true, ratio: 1, x: (i % 20) / 20, y: 0.5 }), null);
  }
  assert.equal(c.step, 0);
});

test('rejections explain and retry; two failures go back one step', () => {
  const c = L.createCalibration(); const clock = { t: 0 };
  drive(c, open, 5, clock);
  assert.equal(drive(c, { ...open, ratio: 0.85 }, 5, clock), 'reject');
  assert.equal(c.step, 1); assert.match(c.error, /juntos/);
  drive(c, { ...open, ratio: 0.2 }, 5, clock);
  drive(c, { ratio: 0.2, x: 0.5, y: 0.5 }, 5, clock);
  assert.equal(drive(c, { ratio: 0.2, x: 0.62, y: 0.5 }, 5, clock), 'reject');
  assert.equal(c.step, 3); assert.match(c.error, /alcance/);
  drive(c, { ratio: 0.2, x: 0.6, y: 0.5 }, 5, clock); assert.equal(c.step, 2);
  drive(c, { ratio: 0.2, x: 0.4, y: 0.5 }, 5, clock);
  drive(c, { ratio: 0.2, x: 0.8, y: 0.5 }, 5, clock);
  drive(c, { ratio: 0.2, x: 0.5, y: 0.7 }, 5, clock);
  assert.equal(drive(c, { ratio: 0.2, x: 0.5, y: 0.62 }, 5, clock), 'reject');
  assert.equal(c.step, 5);
});
