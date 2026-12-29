import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../logic.js';

const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} != ${b}`);

test('mapping works in both horizontal directions', () => {
  near(L.slideT(0.4, 0.4, 0.9), 0); near(L.slideT(0.9, 0.4, 0.9), 1);
  near(L.slideT(0.6, 0.6, 0.1), 0); near(L.slideT(0.1, 0.6, 0.1), 1);
  near(L.slideT(0.35, 0.6, 0.1), 0.5); near(L.slideT(2, 0.4, 0.9), 1);
  near(L.volumeFrom(0.8, 0.8, 0.3), 0); near(L.volumeFrom(0.3, 0.8, 0.3), 1);
  near(L.breathDb(0), -26); near(L.breathDb(1), 0); assert.ok(L.breathDb(0.5) > -16);
  assert.equal(L.breathGate(false, 0.05), false); assert.equal(L.breathGate(false, 0.07), true);
  assert.equal(L.breathGate(true, 0.04), true); assert.equal(L.breathGate(true, 0.02), false);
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
  const h = L.handFeatures(lm, world, 'Left');
  near(h.x, 0.8); near(h.ratio, 0.5); near(h.palm.x, 0.8); near(h.palm.y, 0.4); assert.equal(h.label, 'Left');
  const r = L.coverRect(640, 480, { x: 0, y: 0, w: 390, h: 780 });
  near(r.h, 780); near(r.w, 1040); near(r.x, -325);
});

// Conduz a máquina de estados a 30 fps.
function drive(c, sample, seconds, clock, jitter = 0.002) {
  for (let i = 0; i < seconds * 30; i++) {
    clock.t += 1 / 30;
    const n = () => (Math.random() - 0.5) * jitter;
    const s = sample ? { label: 'Left', time: clock.t, visible: true, ratio: sample.ratio + n(), x: sample.x + n(), y: sample.y + n() }
      : { time: clock.t, visible: false };
    const e = L.calibrationStep(c, s);
    if (e) return e;
  }
  return null;
}
const open = { ratio: 1.0, x: 0.6, y: 0.5 };
const pinch = (x, y = 0.5) => ({ ratio: 0.2, x, y });
const low = { ratio: 1.1, x: 0.25, y: 0.8, label: 'Right' };
const high = { ...low, y: 0.3 };

test('steps: right hand first, then left hand for breath', () => {
  assert.deepEqual(L.STEPS.map((s) => s.hand), ['slide', 'slide', 'slide', 'slide', 'breath', 'breath']);
  assert.equal(L.STEPS[0].text, 'Mão direita: abre os dedos');
  assert.equal(L.STEPS[5].text, 'Mão esquerda em cima: sopro máximo');
});

test('full calibration, both slide directions, stores the slide hand label', () => {
  for (const x1 of [0.92, 0.3]) {
    const c = L.createCalibration(); const clock = { t: 0 };
    for (const s of [open, pinch(0.6), pinch(0.6), pinch(x1), low, high]) assert.equal(drive(c, s, 5, clock), 'success');
    assert.ok(c.done); assert.ok(L.validCalibration(c.values));
    assert.equal(c.values.slideLabel, 'Left');
    near(c.values.x1, x1, 0.01); near(c.values.y0, 0.8, 0.01); near(c.values.y1, 0.3, 0.01);
  }
});

test('breath steps ignore the finger ratio', () => {
  const c = L.createCalibration(); const clock = { t: 0 };
  for (const s of [open, pinch(0.6), pinch(0.6), pinch(0.9)]) drive(c, s, 5, clock);
  let event = null;
  for (let i = 0; i < 90 && !event; i++) {
    clock.t += 1 / 30;
    event = L.calibrationStep(c, { time: clock.t, visible: true, ratio: (i % 10) / 5, x: 0.25, y: 0.8 });
  }
  assert.equal(event, 'success');
});

test('needs get-ready plus hold; losing or moving the hand resets', () => {
  const c = L.createCalibration(); const clock = { t: 0 };
  assert.equal(drive(c, open, 2.0, clock), null);
  assert.ok(c.progress > 0.6);
  drive(c, null, 0.1, clock); assert.equal(c.progress, 0);
  drive(c, open, 0.6, clock); const before = c.progress;
  drive(c, { ...open, x: 0.8 }, 0.04, clock); assert.ok(c.progress < before);
  for (let i = 0; i < 90; i++) { // sempre a mexer: nunca avança
    clock.t += 1 / 30;
    assert.equal(L.calibrationStep(c, { time: clock.t, visible: true, ratio: 1, x: (i % 20) / 20, y: 0.5 }), null);
  }
  assert.equal(c.step, 0);
});

test('rejections name the hand and retry; two failures go back one step', () => {
  const c = L.createCalibration(); const clock = { t: 0 };
  drive(c, open, 5, clock);
  assert.equal(drive(c, { ...open, ratio: 0.85 }, 5, clock), 'reject');
  assert.equal(c.step, 1); assert.match(c.error, /direita.*indicador/);
  drive(c, pinch(0.6), 5, clock);
  drive(c, pinch(0.6), 5, clock);
  assert.equal(drive(c, pinch(0.7), 5, clock), 'reject');
  assert.equal(c.step, 3); assert.match(c.error, /alcance.*direita/);
  drive(c, pinch(0.68), 5, clock); assert.equal(c.step, 2);
  drive(c, pinch(0.55), 5, clock);
  drive(c, pinch(0.9), 5, clock);
  drive(c, low, 5, clock);
  assert.equal(drive(c, { ...low, y: 0.72 }, 5, clock), 'reject');
  assert.equal(c.step, 5); assert.match(c.error, /esquerda/);
});

// ---------- Duas mãos ----------

const hand = (x, y, label) => ({ palm: { x, y }, label });
const at = (x, y, time = 10) => ({ x, y, time });
const R = 'Left'; // o rótulo que o detetor dá à mão da vara não interessa: aprende-se

test('two hands: roles follow position and label, in any order', () => {
  const a = hand(0.7, 0.5, R), b = hand(0.25, 0.6, 'Right');
  for (const list of [[a, b], [b, a]]) {
    const roles = L.assignHands(list, {}, R, 10);
    assert.equal(roles.slide, a); assert.equal(roles.breath, b);
  }
  // sem rótulo nem histórico: a mais à direita é a da vara
  assert.equal(L.assignHands([b, a], {}, null, 10).slide, a);
});

test('one hand takes only the cheaper role', () => {
  const tracks = { slide: at(0.7, 0.5), breath: at(0.25, 0.6) };
  const s = L.assignHands([hand(0.68, 0.5, R)], tracks, R, 10.1);
  assert.ok(s.slide); assert.equal(s.breath, null);
  const b = L.assignHands([hand(0.27, 0.62, 'Right')], tracks, R, 10.1);
  assert.ok(b.breath); assert.equal(b.slide, null);
  // a esquerda aparece pela primeira vez, só há histórico da direita
  assert.ok(L.assignHands([hand(0.2, 0.7, 'Right')], { slide: at(0.7, 0.5) }, R, 10.1).breath);
  // tudo perdido há muito: decide o rótulo, mesmo do "lado errado"
  assert.ok(L.assignHands([hand(0.2, 0.7, R)], tracks, R, 20).slide);
  assert.deepEqual(L.assignHands([], tracks, R, 10), { slide: null, breath: null });
});

test('same label on both hands: continuity decides', () => {
  const tracks = { slide: at(0.7, 0.5), breath: at(0.25, 0.6) };
  const a = hand(0.72, 0.5, R), b = hand(0.27, 0.6, R);
  const roles = L.assignHands([b, a], tracks, R, 10.1);
  assert.equal(roles.slide, a); assert.equal(roles.breath, b);
});

test('crossing hands keep their roles, also with a flickering label', () => {
  let tracks = { slide: at(0.75, 0.4), breath: at(0.25, 0.6) };
  for (let i = 1; i <= 30; i++) {
    const time = 10 + i / 30;
    const s = hand(0.75 - i / 60, 0.4, i === 12 ? 'Right' : R);
    const b = hand(0.25 + i / 60, 0.6, 'Right');
    const roles = L.assignHands(i % 2 ? [s, b] : [b, s], tracks, R, time);
    assert.equal(roles.slide, s, `frame ${i}`); assert.equal(roles.breath, b);
    tracks = { slide: at(s.palm.x, s.palm.y, time), breath: at(b.palm.x, b.palm.y, time) };
  }
  assert.ok(tracks.slide.x < tracks.breath.x, 'cruzaram');
});

test('calibration: slide steps use the only or right-most hand', () => {
  const a = hand(0.7, 0.5, R), b = hand(0.25, 0.6, 'Right');
  assert.equal(L.calibrationHands([b, a], 'slide', {}, null, 10).slide, a);
  assert.equal(L.calibrationHands([b], 'slide', {}, null, 10).slide, b);
  assert.equal(L.calibrationHands([b], 'breath', { slide: at(0.7, 0.5, 2) }, R, 10).breath, b);
  assert.equal(L.majority(['Left', 'Right', 'Left', '']), 'Left');
});

// ---------- Banco de sons ----------

test('zone and dynamic weights sum to one', () => {
  const zones = [46, 50, 53, 58, 62, 67];
  assert.deepEqual(L.neighbourWeights(40, zones), [1, 0, 0, 0, 0, 0]);
  assert.deepEqual(L.neighbourWeights(70, zones), [0, 0, 0, 0, 0, 1]);
  assert.deepEqual(L.neighbourWeights(48, zones), [0.5, 0.5, 0, 0, 0, 0]);
  for (let b = 0; b <= 1; b += 0.01) near(L.dynamicWeights(b).reduce((a, v) => a + v), 1);
  assert.deepEqual(L.dynamicWeights(0.6), [0, 1, 0]);
});

// ---------- Modo microfone ----------

// Mão sintética: pulso na origem, nó do médio a 1; cada ponta a "d" do pulso.
function fingers(index, middle, ring, little) {
  const w = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
  w[9] = { x: 0, y: 1, z: 0 };
  [[8, index], [12, middle], [16, ring], [20, little]].forEach(([i, d]) => { w[i] = { x: 0, y: d, z: 0 }; });
  return w;
}

test('closure: open, fist, and a pinch with curled fingers', () => {
  const open = L.closureRatio(fingers(1.9, 2.0, 1.9, 1.7));
  const fist = L.closureRatio(fingers(0.95, 0.9, 0.85, 0.85));
  const pinch = L.closureRatio(fingers(1.45, 0.95, 0.9, 0.9));
  near(open, 1.875); assert.ok(fist < 0.9 + 1e-9);
  const th = L.pinchThresholds(open, fist);
  assert.ok(L.pinchState(false, fist, th)); assert.ok(L.pinchState(false, pinch, th));
  assert.ok(!L.pinchState(false, open, th));
  assert.ok(L.pinchState(true, th.on + 0.05, th)); assert.ok(!L.pinchState(false, th.on + 0.05, th));
});

test('back camera is not mirrored', () => {
  const lm = Array.from({ length: 21 }, () => ({ x: 0.2, y: 0.4, z: 0 }));
  const w = fingers(1, 1, 1, 1);
  near(L.handFeatures(lm, w, '', false).palm.x, 0.2); near(L.handFeatures(lm, w, '', false).x, 0.2);
  near(L.handFeatures(lm, w).palm.x, 0.8);
});

test('mic hand calibration uses its own texts and thresholds', () => {
  const c = L.createCalibration({ ...L.MIC_CALIBRATION_OPTIONS }); const clock = { t: 0 };
  assert.equal(c.steps[0].text, 'Mão direita aberta');
  drive(c, { ratio: 1.9, x: 0.6, y: 0.5 }, 5, clock);
  assert.equal(drive(c, { ratio: 1.7, x: 0.6, y: 0.5 }, 5, clock), 'reject');
  assert.match(c.error, /Fecha mais a mão/);
  for (const x of [0.6, 0.55, 0.85]) assert.equal(drive(c, { ratio: 0.95, x, y: 0.5 }, 5, clock), 'success');
  assert.ok(c.done); near(c.values.x1, 0.85, 0.01);
});

test('features: rumble raises "low", noise fills the valleys between harmonics', () => {
  const sr = 48000, n = L.MIC_WINDOW;
  const make = (f) => Float32Array.from({ length: n }, (_, i) => f(i / sr));
  const tone = (t) => [1, 2, 3, 4, 5, 6, 7, 8].reduce((s, k) => s + Math.sin(2 * Math.PI * 233 * k * t) * 0.05, 0);
  let seed = 7;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const clean = L.breathFeatures(make(tone), sr);
  const windy = L.breathFeatures(make((t) => tone(t) + 0.05 * noise()), sr);
  const rumble = L.breathFeatures(make((t) => tone(t) + 0.2 * Math.sin(2 * Math.PI * 30 * t)), sr);
  assert.ok(windy.valley - clean.valley > 20, `${clean.valley} ${windy.valley}`);
  assert.ok(rumble.low - clean.low > 15, `${clean.low} ${rumble.low}`);
  near(rumble.valley, clean.valley, 3);
});

test('feature choice, blend and rejection', () => {
  const noise = { low: -70, valley: -90 };
  const one = L.chooseFeatures(noise, { low: -60, valley: -55 }, { low: -20, valley: -50 });
  assert.equal(one.best, 'low'); assert.equal(one.low.weight, 1); assert.equal(one.valley.weight, 0);
  near(one.low.floor, -56); assert.ok(one.ok);
  const both = L.chooseFeatures(noise, { low: -60, valley: -80 }, { low: -20, valley: -50 });
  near(both.low.weight + both.valley.weight, 1); assert.ok(both.low.weight > both.valley.weight && both.valley.weight > 0);
  const bad = L.chooseFeatures(noise, { low: -30, valley: -55 }, { low: -20, valley: -50 });
  assert.equal(bad.ok, false);
  const forced = L.micSettings(bad);
  assert.ok(forced.low.top - forced.low.floor >= L.MIC_MIN_SEPARATION);
});

test('breath mapping: monotonic, mid effort near the middle, gate and smoothing', () => {
  const mic = { low: { floor: -55, top: -10, weight: 1 }, valley: { floor: -80, top: -60, weight: 0 } };
  const at = (low) => L.micLevel({ low, valley: -90 }, mic);
  assert.equal(at(-60), 0); assert.equal(at(-10), 1); assert.equal(at(0), 1);
  for (let db = -55; db < -10; db++) assert.ok(at(db + 1) >= at(db));
  assert.ok(at(-19) > 0.45 && at(-19) < 0.75, String(at(-19)));
  assert.equal(L.micGate(false, 0.07), false); assert.equal(L.micGate(false, 0.09), true);
  assert.equal(L.micGate(true, 0.05), true); assert.equal(L.micGate(true, 0.03), false);
  near(L.smoothBreath(0, 1, 0.015), 1 - Math.exp(-1), 1e-9);
  near(L.smoothBreath(1, 0, 0.06), Math.exp(-1), 1e-9);
});

test('breath calibration: phases, a clap does not count, silence is rejected', () => {
  const run = (blow) => {
    const c = L.createMicCalibration(); const phases = [];
    let t = 0;
    while (c.phase !== 'done' && c.phase !== 'reject' && t < 40) {
      t += 1 / 60;
      const loud = c.phase === 'strong' && blow(t - c.start);
      const next = L.micCalibrationStep(c, { time: t, low: loud ? -15 : -70, valley: -90 });
      if (next) phases.push(next);
    }
    return { c, phases };
  };
  const good = run((e) => (e > 1 && e < 1.1) || e > 3); // estalo e depois sopro
  assert.deepEqual(good.phases, ['leak', 'strong', 'done']);
  near(good.c.strong.low, -15, 0.1);
  const none = run(() => false);
  assert.deepEqual(none.phases, ['leak', 'strong', 'reject']);
});
