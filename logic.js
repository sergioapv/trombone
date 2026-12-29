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
// Volume pela altura: y0 é "baixinho" (mais abaixo), y1 é "forte".
export const volumeFrom = (y, y0, y1) => (y1 === y0 ? 0.5 : clamp((y - y0) / (y1 - y0)));
// Amplitude: de -30 dB (pp) a 0 dB.
export const amplitude = (vol) => 10 ** ((-30 + 30 * clamp(vol)) / 20);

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

// Dos pontos do MediaPipe para coordenadas já espelhadas (espaço do ecrã).
export function handFeatures(landmarks, world) {
  const thumb = { x: 1 - landmarks[4].x, y: landmarks[4].y };
  const index = { x: 1 - landmarks[8].x, y: landmarks[8].y };
  return {
    ratio: dist3(world[4], world[8]) / Math.max(dist3(world[0], world[9]), 1e-6),
    x: (thumb.x + index.x) / 2,
    y: (thumb.y + index.y) / 2,
    thumb,
    index,
  };
}

// Vídeo com "object-fit: cover" dentro de um retângulo: onde fica a imagem completa.
export function coverRect(videoW, videoH, box) {
  const scale = Math.max(box.w / videoW, box.h / videoH);
  const w = videoW * scale;
  const h = videoH * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

// ---------- Calibração ----------

export const DEFAULT_CALIBRATION = { open: 0.95, closed: 0.2, x0: 0.45, x1: 0.8, y0: 0.75, y1: 0.3 };

export const STEPS = [
  { id: 'open', key: 'open', text: 'Abre os dedos' },
  { id: 'closed', key: 'closed', text: 'Junta o polegar e o indicador' },
  { id: 'x0', key: 'x0', text: 'Vara recolhida: leva a mão até perto da boca' },
  { id: 'x1', key: 'x1', text: 'Puxa a vara até ao fim' },
  { id: 'y0', key: 'y0', text: 'Mão em baixo: som baixinho' },
  { id: 'y1', key: 'y1', text: 'Mão em cima: som forte' },
];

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
export function createCalibration({ minReachX = 0.2, minReachY = 0.15 } = {}) {
  return {
    step: 0, values: {}, samples: [], stepStart: null, holdStart: null,
    progress: 0, fails: 0, error: '', done: false, minReachX, minReachY,
  };
}

function isSteady(samples) {
  const sd = (k) => stdDev(samples.map((s) => s[k]));
  return sd('ratio') < 0.09 && sd('x') < 0.022 && sd('y') < 0.028;
}

function rejection(state, id, value) {
  const v = state.values;
  if (id === 'closed' && v.open - value < 0.25) {
    return 'Os dedos ficaram pouco juntos. Toca com o polegar no indicador.';
  }
  if (id === 'x1' && Math.abs(value - v.x0) < state.minReachX) {
    return 'Preciso de mais alcance. Puxa a mão mais para o lado.';
  }
  if (id === 'y1' && v.y0 - value < state.minReachY) {
    return 'Sobe mais a mão.';
  }
  return '';
}

// Uma amostra: {time (s), visible, ratio, x, y}. Devolve 'success', 'reject' ou null.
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
  if (state.samples.length > 2 && !isSteady(state.samples)) {
    state.samples = [sample];
    state.holdStart = sample.time;
  }
  const held = sample.time - state.holdStart;
  state.progress = clamp(Math.min(held / HOLD_TIME, state.samples.length / MIN_SAMPLES));
  if (state.progress < 1) return null;

  const { id, key } = STEPS[state.step];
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
  state.error = '';
  state.fails = 0;
  state.step += 1;
  if (state.step >= STEPS.length) state.done = true;
  return 'success';
}

export function validCalibration(c) {
  return !!c && ['open', 'closed', 'x0', 'x1', 'y0', 'y1'].every((k) => Number.isFinite(c[k]))
    && c.open > c.closed && c.x0 !== c.x1 && c.y0 !== c.y1;
}
