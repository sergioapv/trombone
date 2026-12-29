// Funções puras: sem DOM, sem áudio. Testadas com node (test/logic.test.mjs).

export const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

// ---------- Notas ----------

export const RANGES = {
  pos7: { label: 'Real, 7 posições', high: 58, semis: 6 },   // Si♭3 a Mi3
  oct1: { label: '1 oitava', high: 58, semis: 12 },          // Si♭3 a Si♭2
  oct2: { label: '2 oitavas', high: 70, semis: 24 },         // Si♭4 a Si♭2
};
export const DEFAULT_RANGE = 'oct1';

const NAMES = ['Dó', 'Dó♯', 'Ré', 'Mi♭', 'Mi', 'Fá', 'Fá♯', 'Sol', 'Lá♭', 'Lá', 'Si♭', 'Si'];
export const noteName = (midi) => NAMES[((Math.round(midi) % 12) + 12) % 12];
export const midiToFreq = (midi) => 440 * 2 ** ((midi - 69) / 12);

// Posição da vara: t=0 recolhida, t=1 puxada até ao fim.
export const slideT = (x, x0, x1) => (x1 === x0 ? 0 : clamp((x - x0) / (x1 - x0)));
// Sopro (ou volume) pela altura: y0 é o mínimo (mais abaixo), y1 o máximo.
export const volumeFrom = (y, y0, y1) => (y1 === y0 ? 0.5 : clamp((y - y0) / (y1 - y0)));
// Volume pelo sopro: de -26 dB a 0 dB, a subir mais depressa no início.
export const breathDb = (b) => -26 * (1 - clamp(b)) ** 1.6;
export const dbToGain = (db) => 10 ** (db / 20);
// Com a mão esquerda, há sopro a partir de 0,06 e acaba abaixo de 0,03.
export const breathGate = (was, b) => (was ? b >= 0.03 : b > 0.06);

// ---------- Banco de sons ----------

export const DYNAMIC_SLOTS = [0.2, 0.6, 1]; // suave, médio, forte

// Interpolação linear entre os dois pontos vizinhos; fora das pontas fica o extremo.
export function neighbourWeights(value, points) {
  const w = points.map(() => 0);
  if (value <= points[0]) w[0] = 1;
  else if (value >= points[points.length - 1]) w[points.length - 1] = 1;
  else {
    const i = points.findIndex((p) => p > value) - 1;
    const f = (value - points[i]) / (points[i + 1] - points[i]);
    w[i] = 1 - f;
    w[i + 1] = f;
  }
  return w;
}

export const dynamicWeights = (breath) => neighbourWeights(breath, DYNAMIC_SLOTS);

export const MAGNET = 0.82;

// Força do íman conforme a velocidade da vara (meios-tons por segundo).
export function magnetStrength(speed) {
  return MAGNET * (1 - clamp((Math.abs(speed) - 2) / 10));
}

// Íman suave: achata a curva junto de cada meio-tom. A derivada é 1 - k*cos(2*pi*f),
// sempre positiva para k<1, por isso o glissando continua contínuo e monótono.
export function warpSemitones(s, k) {
  return s - (k * Math.sin(2 * Math.PI * s)) / (2 * Math.PI);
}

export function pitchAt(t, rangeKey, magnetK = 0) {
  const r = RANGES[rangeKey] || RANGES[DEFAULT_RANGE];
  const s = clamp(t) * r.semis;
  return r.high - (magnetK ? warpSemitones(s, magnetK) : s);
}

// ---------- Filtros e pinça ----------

export class OneEuro {
  constructor({ minCutoff = 1.5, beta = 6, dCutoff = 1 } = {}) {
    Object.assign(this, { minCutoff, beta, dCutoff });
    this.reset();
  }
  reset() { this.x = null; this.dx = 0; this.t = 0; }
  static alpha(cutoff, dt) { return 1 / (1 + 1 / (2 * Math.PI * cutoff * dt)); }
  filter(value, time) { // time em segundos
    if (this.x === null) { this.x = value; this.t = time; return value; }
    const dt = Math.max(time - this.t, 1e-3);
    this.t = time;
    this.dx += OneEuro.alpha(this.dCutoff, dt) * ((value - this.x) / dt - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuro.alpha(cutoff, dt) * (value - this.x);
    return this.x;
  }
}

export function pinchThresholds(open, closed) {
  return { on: closed + 0.35 * (open - closed), off: closed + 0.55 * (open - closed) };
}

export function pinchState(wasPinched, ratio, { on, off }) {
  return wasPinched ? ratio <= off : ratio < on;
}

const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, (a.z || 0) - (b.z || 0));

const PALM = [0, 5, 9, 13, 17];

// Dos pontos do MediaPipe para coordenadas já espelhadas (espaço do ecrã).
export function handFeatures(landmarks, world, label = '', mirrored = true) {
  const sx = (x) => (mirrored ? 1 - x : x); // a câmara de trás não se espelha
  const thumb = { x: sx(landmarks[4].x), y: landmarks[4].y };
  const index = { x: sx(landmarks[8].x), y: landmarks[8].y };
  const mean = (k) => PALM.reduce((sum, i) => sum + landmarks[i][k], 0) / PALM.length;
  return {
    ratio: dist3(world[4], world[8]) / Math.max(dist3(world[0], world[9]), 1e-6),
    x: (thumb.x + index.x) / 2,
    y: (thumb.y + index.y) / 2,
    palm: { x: sx(mean('x')), y: mean('y') },
    closure: closureRatio(world),
    thumb,
    index,
    label,
  };
}

// Mão fechada: distância média das pontas 8, 12, 16 e 20 ao pulso, em unidades
// pulso-nó do dedo médio. Aberta anda perto de 2; num punho, perto de 1.
// Uma pinça com os outros dedos dobrados também conta como fechada.
export function closureRatio(world) {
  const tips = [8, 12, 16, 20].reduce((sum, i) => sum + dist3(world[i], world[0]), 0) / 4;
  return tips / Math.max(dist3(world[0], world[9]), 1e-6);
}

// ---------- Que mão é qual ----------

const RECENT = 0.5;        // s: posição anterior ainda conta
const UNKNOWN_DIST = 0.3;  // custo de um papel sem posição recente
const LABEL_COST = 0.35;

// Atribui as mãos vistas aos papéis "slide" (vara) e "breath" (sopro) pelo menor
// custo total. tracks = {slide: {x, y, time}, breath: {...}} com a palma.
// O rótulo do MediaPipe só se compara com o que ele próprio deu na calibração.
export function assignHands(hands, tracks, slideLabel, now) {
  const cost = (hand, role) => {
    const last = tracks[role];
    const distance = last && now - last.time < RECENT
      ? Math.hypot(hand.palm.x - last.x, hand.palm.y - last.y) : UNKNOWN_DIST;
    const mismatch = slideLabel && hand.label && (hand.label === slideLabel) !== (role === 'slide');
    return distance + (mismatch ? LABEL_COST : 0);
  };
  // A mais à direita primeiro: em caso de empate é a mão da vara.
  const [a, b] = [...hands].sort((p, q) => q.palm.x - p.palm.x);
  if (!a) return { slide: null, breath: null };
  if (!b) {
    const difference = cost(a, 'slide') - cost(a, 'breath');
    const isSlide = Math.abs(difference) < 1e-9 ? a.palm.x > 0.5 : difference < 0;
    return isSlide ? { slide: a, breath: null } : { slide: null, breath: a };
  }
  const straight = cost(a, 'slide') + cost(b, 'breath');
  const swapped = cost(a, 'breath') + cost(b, 'slide');
  return swapped < straight - 1e-9 ? { slide: b, breath: a } : { slide: a, breath: b };
}

// Na calibração, os passos da vara definem a mão: a única, ou a mais à direita.
export function calibrationHands(hands, stepHand, tracks, slideLabel, now) {
  if (stepHand === 'breath') return assignHands(hands, tracks, slideLabel, now);
  const right = hands.reduce((best, h) => (!best || h.palm.x > best.palm.x ? h : best), null);
  return { slide: right, breath: null };
}

export function majority(values) {
  const count = new Map();
  for (const v of values) if (v) count.set(v, (count.get(v) || 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// Vídeo com "object-fit: cover" dentro de um retângulo: onde fica a imagem completa.
export function coverRect(videoW, videoH, box) {
  const scale = Math.max(box.w / videoW, box.h / videoH);
  const w = videoW * scale;
  const h = videoH * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

// ---------- Calibração ----------

export const DEFAULT_CALIBRATION = { open: 0.95, closed: 0.2, x0: 0.5, x1: 0.85, y0: 0.8, y1: 0.35, slideLabel: null };

// hand: que mão se mede em cada passo ("slide" é a direita, "breath" a esquerda).
export const STEPS = [
  { id: 'open', key: 'open', hand: 'slide', text: 'Mão direita: abre os dedos' },
  { id: 'closed', key: 'closed', hand: 'slide', text: 'Junta o polegar e o indicador' },
  { id: 'x0', key: 'x0', hand: 'slide', text: 'Vara recolhida: leva a mão direita até perto da boca' },
  { id: 'x1', key: 'x1', hand: 'slide', text: 'Puxa a vara até ao fim' },
  { id: 'y0', key: 'y0', hand: 'breath', text: 'Mão esquerda em baixo: sem sopro' },
  { id: 'y1', key: 'y1', hand: 'breath', text: 'Mão esquerda em cima: sopro máximo' },
];

// Modo "Soprar no microfone": uma só mão (a direita), fechada na vara.
export const MIC_STEPS = [
  { id: 'open', key: 'open', hand: 'slide', text: 'Mão direita aberta' },
  { id: 'closed', key: 'closed', hand: 'slide', text: 'Fecha a mão, como a agarrar a vara' },
  { id: 'x0', key: 'x0', hand: 'slide', text: 'Vara recolhida: leva a mão até perto da boca' },
  { id: 'x1', key: 'x1', hand: 'slide', text: 'Puxa a vara até ao fim' },
];
export const MIC_DEFAULT_HAND = { open: 1.8, closed: 1.0, x0: 0.5, x1: 0.85 };
export const MIC_CALIBRATION_OPTIONS = {
  steps: MIC_STEPS, minClose: 0.35, steadyRatio: 0.16,
  closedError: 'Fecha mais a mão direita, como a agarrar a vara.',
};

export const READY_TIME = 1.0;
export const HOLD_TIME = 1.2;
const MIN_SAMPLES = 8;

export function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function stdDev(values) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length);
}

// minReachX / minReachY vêm em unidades do vídeo (dependem do corte visível).
export function createCalibration({
  minReachX = 0.2, minReachY = 0.15, steps = STEPS, minClose = 0.25, steadyRatio = 0.09,
  closedError = 'Mão direita: toca com o polegar no indicador.',
} = {}) {
  return {
    steps, minClose, steadyRatio, closedError,
    step: 0, values: {}, samples: [], stepStart: null, holdStart: null,
    progress: 0, fails: 0, error: '', done: false, minReachX, minReachY, labels: [],
  };
}

function isSteady(samples, hand, steadyRatio) {
  const sd = (k) => stdDev(samples.map((s) => s[k]));
  // Na mão do sopro os dedos são livres.
  return (hand === 'breath' || sd('ratio') < steadyRatio) && sd('x') < 0.022 && sd('y') < 0.028;
}

function rejection(state, id, value) {
  const v = state.values;
  if (id === 'closed' && v.open - value < state.minClose) return state.closedError;
  if (id === 'x1' && Math.abs(value - v.x0) < state.minReachX) {
    return 'Preciso de mais alcance. Puxa a mão direita mais para o lado.';
  }
  if (id === 'y1' && v.y0 - value < state.minReachY) {
    return 'Sobe mais a mão esquerda.';
  }
  return '';
}

// Uma amostra da mão do passo: {time (s), visible, ratio, x, y, label}. Devolve 'success', 'reject' ou null.
export function calibrationStep(state, sample) {
  if (state.done) return null;
  if (state.stepStart === null) state.stepStart = sample.time;
  if (!sample.visible || sample.time - state.stepStart < READY_TIME) {
    state.samples = [];
    state.holdStart = null;
    state.progress = 0;
    return null;
  }
  if (state.holdStart === null) state.holdStart = sample.time;
  state.samples.push(sample);
  if (state.samples.length > 2 && !isSteady(state.samples, state.steps[state.step].hand, state.steadyRatio)) {
    state.samples = [sample];
    state.holdStart = sample.time;
  }
  const held = sample.time - state.holdStart;
  state.progress = clamp(Math.min(held / HOLD_TIME, state.samples.length / MIN_SAMPLES));
  if (state.progress < 1) return null;

  const { id, key, hand } = state.steps[state.step];
  const labels = state.samples.map((s) => s.label);
  const field = id === 'open' || id === 'closed' ? 'ratio' : id[0];
  const value = median(state.samples.map((s) => s[field]));
  const error = rejection(state, id, value);
  state.samples = [];
  state.holdStart = null;
  state.stepStart = sample.time;
  state.progress = 0;
  if (error) {
    state.error = error;
    state.fails += 1;
    // Depois de duas tentativas, talvez o passo anterior tenha ficado mal.
    if (state.fails >= 2) { state.step -= 1; state.fails = 0; }
    return 'reject';
  }
  state.values[key] = value;
  if (hand === 'slide') {
    state.labels.push(...labels);
    state.values.slideLabel = majority(state.labels);
  }
  state.error = '';
  state.fails = 0;
  state.step += 1;
  if (state.step >= state.steps.length) state.done = true;
  return 'success';
}

export function validCalibration(c) {
  return !!c && ['open', 'closed', 'x0', 'x1', 'y0', 'y1'].every((k) => Number.isFinite(c[k]))
    && c.open > c.closed && c.x0 !== c.x1 && c.y0 !== c.y1;
}

export function validMicCalibration(c) {
  return !!c && ['open', 'closed', 'x0', 'x1'].every((k) => Number.isFinite(c[k]))
    && c.open > c.closed && c.x0 !== c.x1 && typeof c.wide === 'boolean' && !!c.facing
    && ['low', 'valley'].every((k) => ['floor', 'top', 'weight'].every((f) => Number.isFinite(c.mic?.[k]?.[f])));
}

// ---------- Sopro no microfone ----------
/*
 * O microfone também ouve o trombone pelo altifalante, por isso o volume simples
 * realimentava-se. Medem-se duas coisas onde o trombone quase não chega:
 *   low    - energia abaixo de ~80 Hz (a turbulência do sopro é enorme aí);
 *   valley - ruído entre os harmónicos, de 300 a 5000 Hz.
 */

export const MIC_WINDOW = 4096; // amostras analisadas de cada vez (~85 ms)
const LOW_CUTOFF = 80;
const LOW_SECONDS = 0.025;
const toDb = (power) => 10 * Math.log10(power + 1e-12);

// RMS dos últimos 25 ms depois de um passa-baixo de 4.ª ordem (dois biquads).
export function lowDb(samples, sr) {
  const w = (2 * Math.PI * LOW_CUTOFF) / sr;
  const cos = Math.cos(w);
  const stages = [0.5412, 1.3066].map((q) => {
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    return { b0: (1 - cos) / 2 / a0, b1: (1 - cos) / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0, z1: 0, z2: 0 };
  });
  const from = samples.length - Math.round(LOW_SECONDS * sr);
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    let v = samples[i];
    for (const f of stages) {
      const out = f.b0 * v + f.z1;
      f.z1 = f.b1 * v - f.a1 * out + f.z2;
      f.z2 = f.b0 * v - f.a2 * out;
      v = out;
    }
    if (i >= from) sum += v * v;
  }
  return toDb(sum / (samples.length - from));
}

// FFT radix-2, no próprio lugar. O tamanho tem de ser potência de 2.
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const stepRe = Math.cos(angle), stepIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wr = 1, wi = 0;
      for (let k = i; k < i + len / 2; k++) {
        const m = k + len / 2;
        const tr = re[m] * wr - im[m] * wi;
        const ti = re[m] * wi + im[m] * wr;
        re[m] = re[k] - tr; im[m] = im[k] - ti;
        re[k] += tr; im[k] += ti;
        [wr, wi] = [wr * stepRe - wi * stepIm, wr * stepIm + wi * stepRe];
      }
    }
  }
}

// Em 8 bandas, o percentil 25 da potência (o "fundo dos vales"), em dB e em média.
export function valleyDb(samples, sr) {
  const n = MIC_WINDOW;
  const re = new Float64Array(n), im = new Float64Array(n);
  const from = samples.length - n;
  for (let i = 0; i < n; i++) re[i] = samples[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
  fft(re, im);
  const scale = 1 / (0.375 * n * n); // ruído branco: potência média por bin = RMS² / n
  const bands = 8;
  let total = 0;
  for (let b = 0; b < bands; b++) {
    const lo = Math.round((300 * (5000 / 300) ** (b / bands) * n) / sr);
    const hi = Math.round((300 * (5000 / 300) ** ((b + 1) / bands) * n) / sr);
    const power = new Float64Array(hi - lo);
    for (let i = lo; i < hi; i++) power[i - lo] = (re[i] * re[i] + im[i] * im[i]) * scale;
    power.sort();
    total += toDb(power[Math.floor(power.length * 0.25)]);
  }
  return total / bands;
}

export const breathFeatures = (samples, sr) => ({ low: lowDb(samples, sr), valley: valleyDb(samples, sr) });

export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = clamp(p / 100) * (sorted.length - 1);
  const i = Math.floor(at);
  return sorted[i] + (sorted[Math.min(i + 1, sorted.length - 1)] - sorted[i]) * (at - i);
}

const FEATURES = ['low', 'valley'];
export const MIC_MARGIN = 4;      // dB acima do ruído e da fuga
export const MIC_MIN_SEPARATION = 8;  // gama mínima usada nas contas
export const MIC_ACCEPT_SEPARATION = 14; // abaixo disto a calibração é recusada
const BLEND_SEPARATION = 10;

// noise e leak: percentil 95 de cada medida; strong: sopro forte.
export function chooseFeatures(noise, leak, strong) {
  const out = {};
  for (const k of FEATURES) {
    const floor = Math.max(noise[k], leak[k]) + MIC_MARGIN;
    out[k] = { floor, top: strong[k], separation: strong[k] - floor, weight: 0 };
  }
  const best = out.low.separation >= out.valley.separation ? 'low' : 'valley';
  const blend = FEATURES.every((k) => out[k].separation > BLEND_SEPARATION);
  const sum = out.low.separation + out.valley.separation;
  for (const k of FEATURES) out[k].weight = blend ? out[k].separation / sum : Number(k === best);
  return { ...out, best, separation: out[best].separation, ok: out[best].separation >= MIC_ACCEPT_SEPARATION };
}

// Nível de sopro 0..1. Só contam os 30 dB abaixo do sopro forte (ou menos, se o
// chão estiver mais perto), com uma curva suave para o esforço médio soar a meio.
export const MIC_RANGE = 30;
export function micLevel(features, mic) {
  let level = 0;
  for (const k of FEATURES) {
    const { floor, top, weight } = mic[k];
    if (!(weight > 0)) continue;
    const low = Math.max(floor, top - MIC_RANGE);
    level += weight * clamp((features[k] - low) / Math.max(top - low, MIC_MIN_SEPARATION));
  }
  return clamp(level) ** 1.4;
}

// Suavização: sobe em ~15 ms e desce em ~60 ms.
export function smoothBreath(previous, target, dt, attack = 0.015, release = 0.06) {
  const tau = target > previous ? attack : release;
  return previous + (target - previous) * (1 - Math.exp(-dt / tau));
}

export const micGate = (was, b) => (was ? b >= 0.04 : b > 0.08);

/*
 * Calibração do sopro: silêncio, fuga do próprio trombone e sopro forte.
 * phase: noise -> leak -> strong -> done | reject
 */
export const MIC_PHASES = ['noise', 'leak', 'strong'];
export const LEAK_SECONDS = 2.0;       // glissando que a página toca
const LEAK_TAIL = 0.35;                // ainda se ouve um pouco depois
const NOISE_READY = 1.0, NOISE_SECONDS = 1.2;
const STRONG_READY = 0.5, STRONG_SECONDS = 1.5, STRONG_TIMEOUT = 10;
const ONSET_DB = 8;

export function createMicCalibration() {
  return { phase: 'noise', start: null, samples: [], onset: null, noise: null, leak: null, strong: null, result: null, progress: 0, level: 0 };
}

const summary = (samples, p) => Object.fromEntries(FEATURES.map((k) => [k, percentile(samples.map((s) => s[k]), p)]));

function nextPhase(state, phase, time) {
  state.phase = phase;
  state.start = time;
  state.samples = [];
  state.onset = null;
  state.progress = 0;
}

// sample = {time (s), low, valley}. Devolve a fase nova quando muda, senão null.
export function micCalibrationStep(state, sample) {
  if (state.start === null) state.start = sample.time;
  const t = sample.time - state.start;
  if (state.phase === 'noise') {
    if (t < NOISE_READY) return null;
    state.samples.push(sample);
    state.progress = clamp((t - NOISE_READY) / NOISE_SECONDS);
    if (state.progress < 1) return null;
    state.noise = summary(state.samples, 95);
    nextPhase(state, 'leak', sample.time);
  } else if (state.phase === 'leak') {
    if (t > 0.15) state.samples.push(sample);
    state.progress = clamp(t / (LEAK_SECONDS + LEAK_TAIL));
    if (state.progress < 1) return null;
    state.leak = summary(state.samples, 95);
    nextPhase(state, 'strong', sample.time);
  } else if (state.phase === 'strong') {
    // Nível para o anel: quanto está acima do silêncio.
    const above = Math.max(sample.low - state.noise.low, sample.valley - state.noise.valley);
    state.level = clamp(above / 40);
    if (t < STRONG_READY) return null;
    const blowing = above > ONSET_DB + MIC_MARGIN;
    if (state.onset === null) {
      if (blowing) state.onset = sample.time;
      else if (t < STRONG_TIMEOUT) return null;
    }
    if (state.onset !== null) {
      const held = sample.time - state.onset;
      // Um estalo ou uma palavra curta não contam: recomeça.
      if (!blowing && held < 0.4) { state.onset = null; state.samples = []; state.progress = 0; return null; }
      if (blowing) state.samples.push(sample);
      state.progress = clamp(held / STRONG_SECONDS);
      if (state.progress < 1) return null;
    }
    state.strong = state.samples.length ? summary(state.samples, 80) : state.noise;
    state.result = chooseFeatures(state.noise, state.leak, state.strong);
    nextPhase(state, state.result.ok ? 'done' : 'reject', sample.time);
  } else return null;
  return state.phase;
}

// O que se guarda. Ao "continuar assim" garante-se uma gama mínima.
export function micSettings(result) {
  return Object.fromEntries(FEATURES.map((k) => {
    const { floor, top, weight } = result[k];
    return [k, { floor, top: Math.max(top, floor + MIC_MIN_SEPARATION), weight }];
  }));
}
