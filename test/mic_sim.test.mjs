// Simulação do microfone: ruído da sala + trombone que volta do altifalante + sopro.
// Usa o banco de sons e as mesmas funções que a página (logic.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as L from '../logic.js';

const SR = 48000;
const FRAME = 800; // 60 atualizações por segundo
const manifest = JSON.parse(fs.readFileSync(new URL('../samples/trombone.json', import.meta.url)));
const bin = fs.readFileSync(new URL('../samples/trombone.bin', import.meta.url));
const samples = new Int16Array(bin.buffer, bin.byteOffset, bin.length / 2);

let seed = 1;
const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

function biquad(type, fc, q = 0.707) {
  const w = (2 * Math.PI * fc) / SR, cos = Math.cos(w), alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha;
  const k = type === 'hp' ? (1 + cos) / 2 : (1 - cos) / 2;
  const b = [k / a0, ((type === 'hp' ? -2 : 2) * k) / a0, k / a0], a = [(-2 * cos) / a0, (1 - alpha) / a0];
  let z1 = 0, z2 = 0;
  return (x) => { const y = b[0] * x + z1; z1 = b[1] * x - a[0] * y + z2; z2 = b[2] * x - a[1] * y; return y; };
}
const chain = (...fs_) => (x) => fs_.reduce((v, f) => f(v), x);

// O trombone tal como audio.js o mistura (zonas, intensidades e volume pelo sopro).
function createSynth() {
  const zones = [...new Set(manifest.layers.map((l) => l.midi))].sort((a, b) => a - b);
  const names = ['soft', 'mid', 'loud'];
  let position = 0, gain = 0, level = 0;
  return (midi, breath, on) => {
    const out = new Float32Array(FRAME);
    const zw = L.neighbourWeights(midi, zones), dw = L.dynamicWeights(breath);
    const active = [];
    zones.forEach((z, i) => {
      if (!zw[i]) return;
      const layers = manifest.layers.filter((l) => l.midi === z);
      const pos = layers.map((l) => L.DYNAMIC_SLOTS[names.indexOf(l.dyn)]);
      const mix = L.DYNAMIC_SLOTS.map((s) => L.neighbourWeights(s, pos));
      layers.forEach((layer, j) => {
        const w = zw[i] * dw.reduce((sum, d, slot) => sum + d * mix[slot][j], 0);
        if (w) active.push([layer, w]);
      });
    });
    const step = (L.midiToFreq(midi) * manifest.samplesPerPeriod) / SR;
    const target = on ? L.dbToGain(L.breathDb(breath)) : 0;
    for (let n = 0; n < FRAME; n++) {
      level += (target - level) * 0.0012; // ~17 ms
      position += step;
      let v = 0;
      for (const [layer, w] of active) {
        const p = position % layer.length, i = Math.floor(p), f = p - i;
        v += w * ((1 - f) * samples[layer.offset + i] + f * samples[layer.offset + ((i + 1) % layer.length)]);
      }
      if (on) gain = v; // a cauda mantém a última forma
      out[n] = (v / 32767) * level;
    }
    return out;
  };
}

// Sala: quatro combs, para a fuga ter cauda como num quarto.
function room() {
  const combs = [1557, 1867, 2053, 2251].map((n) => ({ line: new Float32Array(n), i: 0 }));
  return (x) => {
    let wet = 0;
    for (const c of combs) {
      const y = c.line[c.i];
      c.line[c.i] = x + 0.72 * y;
      c.i = (c.i + 1) % c.line.length;
      wet += y;
    }
    return x + 0.12 * wet;
  };
}

/*
 * leakDb: RMS com que o trombone no máximo chega ao microfone (dBFS).
 * speaker: passa-alto do altifalante; micHp: passa-alto do microfone (0 = sem).
 */
function createRig({ leakDb = -20, speaker = 180, micHp = 0 } = {}) {
  seed = 12345;
  const synth = createSynth();
  const play = chain(biquad('hp', speaker, 0.54), biquad('hp', speaker, 1.31), room());
  const delay = new Float32Array(1440); let d = 0; // 30 ms
  const mic = micHp ? chain(biquad('hp', micHp)) : (x) => x;
  const hiss = biquad('lp', 3000), rumble = biquad('lp', 70);
  const turbulence = chain(biquad('lp', 110, 0.6));
  const history = new Float32Array(L.MIC_WINDOW);
  // fator que põe o trombone no máximo a leakDb
  const probe = createSynth(), probeSpeaker = chain(biquad('hp', speaker, 0.54), biquad('hp', speaker, 1.31), room());
  let sum = 0, count = 0;
  for (let k = 0; k < 120; k++) {
    for (const v of probe(58 - k / 10, 1, true)) { const y = probeSpeaker(v); if (k > 10) { sum += y * y; count++; } }
  }
  const scale = 10 ** (leakDb / 20) / Math.sqrt(sum / count);
  let phase = 0;
  return {
    scale,
    // blowDb: RMS do sopro (ou null). Devolve as medidas depois deste bloco.
    frame({ midi = 58, breath = 0, on = false, blowDb = null, extra = null, gainUp = 1 }) {
      const out = synth(midi, breath, on);
      history.copyWithin(0, FRAME);
      for (let n = 0; n < FRAME; n++) {
        delay[d] = play(out[n]) * scale * gainUp;
        d = (d + 1) % delay.length;
        let v = delay[d] + hiss(random()) * 0.0025 + rumble(random()) * 0.012; // ruído ~-55 dBFS
        if (blowDb !== null) {
          phase += (2 * Math.PI * 3.3) / SR;
          // turbulência: quase tudo grave, mais um sopro agudo fraco
          v += 10 ** (blowDb / 20) * (1 + 0.2 * Math.sin(phase)) * (turbulence(random()) * 19 + random() * 0.09);
        } else turbulence(0);
        if (extra) v += extra(n);
        history[L.MIC_WINDOW - FRAME + n] = Math.max(-1, Math.min(1, mic(v)));
      }
      return L.breathFeatures(history, SR);
    },
  };
}

function calibrate(rig, strongDb = -10) {
  const c = L.createMicCalibration();
  let t = 0, phaseStart = 0, phase = c.phase;
  while (c.phase !== 'done' && c.phase !== 'reject') {
    t += FRAME / SR;
    if (c.phase !== phase) { phase = c.phase; phaseStart = t; }
    const e = t - phaseStart;
    const leaking = c.phase === 'leak' && e < L.LEAK_SECONDS;
    const features = rig.frame({
      midi: 58 - 12 * L.clamp(e / L.LEAK_SECONDS), breath: 1, on: leaking,
      blowDb: c.phase === 'strong' && e > 0.8 ? strongDb : null,
    });
    L.micCalibrationStep(c, { time: t, ...features });
    assert.ok(t < 30);
  }
  return c.result;
}

// Ciclo fechado: o que se toca depende do que se ouve, que inclui o que se toca.
function run(rig, mic, seconds, blowAt, midiAt = (t) => 58 - ((t * 5) % 12), extra = () => ({})) {
  let breath = 0, on = false, t = 0;
  const log = [];
  for (let k = 0; k < (seconds * SR) / FRAME; k++) {
    t = k * (FRAME / SR);
    const blowDb = blowAt(t);
    const features = rig.frame({ midi: midiAt(t), breath, on, blowDb, ...extra(t) });
    breath = L.smoothBreath(breath, L.micLevel(features, mic), FRAME / SR);
    on = L.micGate(on, breath);
    log.push({ t, breath, on, blowDb });
  }
  return log;
}

const share = (rows) => rows.filter((r) => r.on).length / Math.max(rows.length, 1);

function pearson(a, b) {
  const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;
  const ma = mean(a), mb = mean(b);
  let ab = 0, aa = 0, bb = 0;
  a.forEach((x, i) => { ab += (x - ma) * (b[i] - mb); aa += (x - ma) ** 2; bb += (b[i] - mb) ** 2; });
  return ab / Math.sqrt(aa * bb);
}

function measure(options) {
  const rig = createRig(options);
  const result = calibrate(rig);
  const row = { ...options, sepLow: result.low.separation, sepValley: result.valley.separation, ok: result.ok };
  if (!result.ok) return row;
  const mic = L.micSettings(result);
  // 1. Só fuga: o trombone toca sozinho, com várias intensidades, em glissando.
  let driven = 0;
  const alone = [];
  for (let k = 0; k < 600; k++) {
    const t = k / 60;
    const features = rig.frame({ midi: 58 - Math.abs(((t * 9) % 24) - 12), breath: [0.2, 0.6, 1][Math.floor(t / 1.2) % 3], on: true });
    driven = L.smoothBreath(driven, L.micLevel(features, mic), 1 / 60);
    alone.push({ on: (alone.at(-1)?.on ? driven >= 0.04 : driven > 0.08) });
  }
  row.falseRate = share(alone.slice(12));
  // 2. Ciclo fechado: sopra 2 s e pára; o som não pode sustentar-se sozinho.
  run(rig, mic, 1, () => null);
  const loop = run(rig, mic, 6, (t) => (t >= 1 && t < 3 ? -14 : null));
  const onset = loop.find((r) => r.t >= 1 && r.on);
  const release = loop.find((r) => r.t >= 3 && !r.on);
  row.onsetMs = onset ? Math.round((onset.t + FRAME / SR - 1) * 1000) : null;
  row.releaseMs = release ? Math.round((release.t + FRAME / SR - 3) * 1000) : null;
  row.afterStop = share(loop.filter((r) => r.t >= 3.4));
  row.before = share(loop.filter((r) => r.t < 1));
  // 3. Sopro a variar: a estimativa segue a força?
  const levels = [-10, -26, -18, -34, -12, -22, -40, -14, -30, -16];
  const varying = run(rig, mic, 8, (t) => levels[Math.floor(t / 0.8) % levels.length]);
  const settled = varying.filter((r) => (r.t % 0.8) > 0.25);
  row.correlation = pearson(settled.map((r) => r.blowDb), settled.map((r) => r.breath));
  row.mid = varying.filter((r) => r.blowDb === -18 && r.t % 0.8 > 0.25).reduce((s, r, _, a) => s + r.breath / a.length, 0);
  return row;
}

const rows = [];
for (const micHp of [0, 100]) {
  for (const leakDb of [-30, -20, -12, -6]) {
    for (const speaker of [150, 200]) rows.push(measure({ micHp, leakDb, speaker }));
  }
}

test('calibration separates breath from the leaked trombone', () => {
  console.table(rows.map((r) => ({
    'micHP Hz': r.micHp, 'fuga dBFS': r.leakDb, 'altif. Hz': r.speaker, 'sep low': +r.sepLow.toFixed(1),
    'sep valley': +r.sepValley.toFixed(1), aceite: r.ok, 'falsos %': r.ok ? +(100 * r.falseRate).toFixed(2) : null,
    'início ms': r.onsetMs, 'fim ms': r.releaseMs, 'depois de parar %': r.ok ? +(100 * r.afterStop).toFixed(2) : null,
    'correl.': r.ok ? +r.correlation.toFixed(3) : null, 'médio': r.ok ? +r.mid.toFixed(2) : null,
  })));
  // Com o trombone a chegar a -12 dBFS ou menos, a calibração tem de ser aceite.
  assert.ok(rows.filter((r) => r.leakDb <= -12).every((r) => r.ok));
});

test('no false triggers, no self-sustain, follows the blow', () => {
  for (const r of rows.filter((x) => x.ok)) {
    const id = JSON.stringify({ micHp: r.micHp, leakDb: r.leakDb, speaker: r.speaker });
    assert.ok(r.falseRate < 0.01, `falsos ${r.falseRate} ${id}`);
    assert.equal(r.before, 0, id);
    assert.equal(r.afterStop, 0, `sustenta-se ${id}`);
    assert.ok(r.onsetMs <= 120 && r.releaseMs <= 350, `latência ${r.onsetMs}/${r.releaseMs} ${id}`);
    // a -6 dBFS de fuga sobra pouca gama: só se exige que não se realimente
    if (r.leakDb <= -12) assert.ok(r.correlation > 0.85, `correlação ${r.correlation} ${id}`);
  }
});

test('louder speaker after calibrating, speech and claps', () => {
  const rig = createRig({ leakDb: -20, micHp: 100 });
  const mic = L.micSettings(calibrate(rig));
  for (const up of [2, 4]) {
    const log = run(rig, mic, 4, (t) => (t >= 0.5 && t < 1.5 ? -14 : null), undefined, () => ({ gainUp: up }));
    console.log(`volume +${(20 * Math.log10(up)).toFixed(0)} dB depois de calibrar: ligado ${(100 * share(log.filter((r) => r.t > 2))).toFixed(1)} % depois de parar de soprar`);
  }
  // Fala: impulsos glotais a 130 Hz com dois formantes e sílabas.
  let n = 0;
  const f1 = biquad('lp', 700, 4), f2 = biquad('lp', 2200, 5), tilt = biquad('hp', 90);
  const speech = (db) => (i) => {
    n++;
    const pulse = n % 369 < 4 ? 1 : 0;
    const syllable = Math.max(0, Math.sin((2 * Math.PI * 4 * n) / SR));
    return tilt(f1(pulse) + 0.5 * f2(pulse)) * syllable * 10 ** (db / 20) * 6;
  };
  for (const db of [-30, -20]) {
    const log = run(rig, mic, 5, () => null, undefined, () => ({ extra: speech(db) }));
    console.log(`fala ${db} dBFS: ligado ${(100 * share(log)).toFixed(1)} % do tempo`);
  }
  const clap = run(rig, mic, 5, () => null, undefined, (t) => ({ extra: t % 1 < 0.02 ? () => random() * 0.6 : null }));
  console.log(`palmas (1 por segundo, 20 ms): ligado ${(100 * share(clap)).toFixed(1)} % do tempo`);
});

test('leak louder than the blow is rejected', () => {
  const rig = createRig({ leakDb: -8, speaker: 60 }); // altifalante com graves, colado ao microfone
  const result = calibrate(rig, -38);
  assert.equal(result.ok, false, `low ${result.low.separation} valley ${result.valley.separation}`);
});
