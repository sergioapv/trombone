// Câmara, deteção da mão, interface e desenho.
import {
  clamp, RANGES, DEFAULT_RANGE, noteName, slideT, volumeFrom, pitchAt, magnetStrength,
  OneEuro, pinchThresholds, pinchState, breathGate, handFeatures, assignHands, calibrationHands, coverRect,
  DEFAULT_CALIBRATION, STEPS, createCalibration, calibrationStep, validCalibration,
  MIC_STEPS, MIC_DEFAULT_HAND, MIC_CALIBRATION_OPTIONS, validMicCalibration,
  createMicCalibration, micCalibrationStep, micSettings, micLevel, smoothBreath, micGate, LEAK_SECONDS,
} from './logic.js';
import { createTrombone } from './audio.js';
import { createBreathMeter, playAndRecord, MIC_CONSTRAINTS } from './breath.js';

const RED = '#d9341c', BRASS = '#f6c23c', CREAM = '#fff3dc', INK = '#2a0f0a';
const MODEL_BYTES = 7819105;
// Segundos que se aguenta uma mão perdida.
const LOST_HOLD = 0.15;    // vara
const BREATH_HOLD = 0.25;  // sopro
const FIST_HOLD = 0.25;    // vara no modo microfone: um punho perde-se mais
const SIDE = { slide: 'direita', breath: 'esquerda' };

const $ = (id) => document.getElementById(id);
const stage = $('stage'), canvas = $('canvas'), video = $('video'), frame = $('frame');
const g = canvas.getContext('2d');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const store = {
  get(key) { try { return JSON.parse(localStorage.getItem('trombone.' + key)); } catch { return null; } },
  set(key, value) { try { localStorage.setItem('trombone.' + key, JSON.stringify(value)); } catch { /* sem armazenamento */ } },
};

const settings = {
  range: RANGES[store.get('range')] ? store.get('range') : DEFAULT_RANGE,
  tune: store.get('tune') !== false,
  facing: store.get('facing') === 'environment' ? 'environment' : 'user',
};

const state = {
  playMode: null,     // hands | mic | touch
  mode: 'idle',       // idle | loading | choose | calibrating | play | error
  camera: false,
  cal: null,          // calibração em uso (coordenadas do vídeo, espelhadas)
  calib: null,        // máquina de estados durante a calibração da mão
  micCalib: null,     // idem, para o sopro no microfone
  stale: '',          // porque é que a calibração deixou de servir (modo microfone)
  cameras: 0,
  slide: null,        // mão direita (vara), última vez vista
  slideSeenAt: -10,
  breathHand: null,   // mão esquerda (sopro)
  breathSeenAt: -10,
  tracks: {},         // últimas posições das palmas, para saber que mão é qual
  pinched: false,
  breath: 0,
  breathOn: false,
  breathAt: 0,
  pointer: null,      // {id, x, y} em píxeis do palco
  keys: { space: false, semi: 0, vol: 0.6 },
  t: 0, vol: 0.6, midi: RANGES[settings.range].high,
  magnet: 0, speed: 0, lastT: 0, lastTime: 0,
  detections: 0,
  W: 0, H: 0,
};

let audio = null;
let stream = null;
let landmarker = null;
let delegate = '';
let session = 0;      // muda sempre que a câmara é ligada ou desligada
let injected = null;  // testes: resultados sintéticos em vez do detetor
let modelBytes = null;
let meter = null;         // medidor do sopro no microfone
let injectedMic = null;   // testes: medidas sintéticas em vez do microfone
let restoreSession = null;
let numHands = 2;
let landmarkerHands = 0;  // quantas mãos o detetor procura agora

const filters = {
  x: new OneEuro({ minCutoff: 1.5, beta: 8 }),
  y: new OneEuro({ minCutoff: 1.5, beta: 8 }),
  ratio: new OneEuro({ minCutoff: 5, beta: 2 }),
  breathX: new OneEuro({ minCutoff: 1.5, beta: 6 }),
  breathY: new OneEuro({ minCutoff: 1.5, beta: 6 }),
};

const nowS = () => performance.now() / 1000;

// ---------- Áudio ----------

function wakeAudio() {
  if (!audio) audio = createTrombone();
  if (audio) audio.resume();
}

const micMode = () => state.playMode === 'mic';
const mirrored = () => !(micMode() && settings.facing === 'environment');
const videoWide = () => video.videoWidth > video.videoHeight;

// ---------- Geometria do palco ----------

function videoRect() {
  const box = { x: frame.offsetLeft + 4, y: frame.offsetTop + 4, w: frame.clientWidth, h: frame.clientHeight };
  return coverRect(video.videoWidth || 640, video.videoHeight || 480, box);
}

const toStage = (p, r) => ({ x: r.x + p.x * r.w, y: r.y + p.y * r.h });

// Onde fica a vara no ecrã: recolhida (a) e puxada (b).
function slideEnds() {
  if (state.camera && state.cal) {
    const r = videoRect();
    return { a: r.x + state.cal.x0 * r.w, b: r.x + state.cal.x1 * r.w };
  }
  return { a: state.W * 0.34, b: state.W * 0.88 };
}

// ---------- Fontes de controlo ----------

const slideHold = () => (micMode() ? FIST_HOLD : LOST_HOLD);
const slideVisible = (now) => !!state.slide && now - state.slideSeenAt <= slideHold();
const breathVisible = (now) => !!state.breathHand && now - state.breathSeenAt <= BREATH_HOLD;
const handsPlaying = () => state.mode === 'play' && state.camera && !!state.cal;

// Sopro pela altura da mão esquerda; sem mão, aguenta um pouco e depois esvai-se.
function updateBreath(now) {
  const dt = clamp(now - state.breathAt, 0, 0.1);
  state.breathAt = now;
  if (micMode()) { updateMicBreath(dt); return; }
  if (!handsPlaying()) state.breath = 0;
  else if (breathVisible(now)) state.breath = volumeFrom(state.breathHand.y, state.cal.y0, state.cal.y1);
  else state.breath = Math.max(0, state.breath - dt / 0.25);
  state.breathOn = handsPlaying() && breathGate(state.breathOn, state.breath);
}

const readMic = () => (injectedMic ? injectedMic() : meter?.read());

function updateMicBreath(dt) {
  const features = handsPlaying() && !state.stale ? readMic() : null;
  if (!features) { state.breath = 0; state.breathOn = false; return; }
  state.breath = smoothBreath(state.breath, micLevel(features, state.cal.mic), dt);
  state.breathOn = micGate(state.breathOn, state.breath);
}

function control(now) {
  const semis = RANGES[settings.range].semis;
  const { a, b } = slideEnds();
  // Na calibração do sopro, a própria página toca um glissando para medir a fuga.
  if (state.micCalib) {
    if (state.micCalib.phase !== 'leak') return { on: false, t: state.t, vol: state.vol };
    const elapsed = state.micCalib.start === null ? 0 : now - state.micCalib.start;
    return { on: elapsed < LEAK_SECONDS, t: clamp(elapsed / LEAK_SECONDS), vol: 1 };
  }
  if (state.pointer) {
    return {
      on: true,
      t: slideT(state.pointer.x, a, b),
      vol: volumeFrom(state.pointer.y, state.H * 0.85, state.H * 0.2),
    };
  }
  if (state.keys.space) return { on: true, t: state.keys.semi / semis, vol: state.keys.vol };
  if (handsPlaying()) {
    return {
      on: state.pinched && state.breathOn,
      t: slideVisible(now) ? slideT(state.slide.x, state.cal.x0, state.cal.x1) : state.t,
      vol: state.breath,
    };
  }
  return { on: false, t: state.t, vol: state.vol };
}

function updateSound(now) {
  updateBreath(now);
  const c = control(now);
  const dt = clamp(now - state.lastTime, 0.001, 0.1);
  state.lastTime = now;
  const semis = RANGES[settings.range].semis;
  // Velocidade da vara suavizada: o íman alivia quando se mexe depressa.
  const speed = Math.abs(c.t - state.lastT) * semis / dt;
  state.lastT = c.t;
  state.speed += (speed - state.speed) * Math.min(1, dt / 0.09);
  const wanted = settings.tune ? magnetStrength(state.speed) : 0;
  state.magnet += (wanted - state.magnet) * Math.min(1, dt / 0.06);
  state.t = c.t;
  state.vol = c.vol;
  state.midi = pitchAt(c.t, settings.range, state.magnet);
  if (!audio) return;
  if (c.on) audio.play(state.midi, c.vol);
  else audio.stop();
}

// ---------- Deteção ----------

async function loadModel(onProgress) {
  if (modelBytes) { onProgress(1); return modelBytes; }
  const response = await fetch(new URL('./vendor/hand_landmarker.task', import.meta.url));
  if (!response.ok) throw new Error('modelo ' + response.status);
  const total = Number(response.headers.get('content-length')) || MODEL_BYTES;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    onProgress(Math.min(size / Math.max(total, size), 1));
  }
  modelBytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { modelBytes.set(chunk, offset); offset += chunk.length; }
  return modelBytes;
}

async function createLandmarker(which) {
  const { HandLandmarker } = await import('./vendor/vision_bundle.mjs');
  const fileset = {
    wasmLoaderPath: new URL('./vendor/vision_wasm_internal.js', import.meta.url).href,
    wasmBinaryPath: new URL('./vendor/vision_wasm_internal.wasm', import.meta.url).href,
  };
  const made = await HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetBuffer: modelBytes.slice(), delegate: which },
    runningMode: 'VIDEO',
    numHands,
  });
  delegate = which;
  landmarkerHands = numHands;
  return made;
}

async function ensureLandmarker() {
  if (landmarker) return;
  try {
    landmarker = await createLandmarker('GPU');
  } catch (error) {
    console.warn('GPU indisponível, a usar CPU', error);
    landmarker = await createLandmarker('CPU');
  }
}

// No modo microfone só há uma mão: o detetor fica mais rápido.
async function useHands(count) {
  numHands = count;
  if (landmarker && landmarkerHands !== count) {
    await landmarker.setOptions({ numHands: count });
    landmarkerHands = count;
  }
}

let lastStamp = 0;
let firstDetect = true;

async function detect() {
  if (injected) return injected();
  if (!landmarker) return null;
  lastStamp = Math.max(lastStamp + 1, Math.round(performance.now()));
  try {
    const result = landmarker.detectForVideo(video, lastStamp);
    firstDetect = false;
    return result;
  } catch (error) {
    if (!firstDetect || delegate !== 'GPU') throw error;
    console.warn('GPU falhou na primeira deteção, a usar CPU', error);
    try { landmarker.close(); } catch { /* já estava partido */ }
    landmarker = null;
    landmarker = await createLandmarker('CPU');
    return null;
  }
}

function seeHand(role, hand, now) {
  const slide = role === 'slide';
  const seenAt = slide ? state.slideSeenAt : state.breathSeenAt;
  state.tracks[role] = { x: hand.palm.x, y: hand.palm.y, time: now };
  // Depois de uma falha, os filtros recomeçam para não arrastar a posição antiga.
  const lost = now - seenAt > (slide ? slideHold() : BREATH_HOLD);
  if (slide) {
    if (lost) [filters.x, filters.y, filters.ratio].forEach((f) => f.reset());
    state.slide = {
      ...hand,
      x: filters.x.filter(hand.x, now),
      y: filters.y.filter(hand.y, now),
      ratio: filters.ratio.filter(hand.ratio, now),
    };
    state.slideSeenAt = now;
  } else {
    if (lost) [filters.breathX, filters.breathY].forEach((f) => f.reset());
    // Na mão do sopro conta o centro da palma.
    state.breathHand = {
      ...hand,
      x: filters.breathX.filter(hand.palm.x, now),
      y: filters.breathY.filter(hand.palm.y, now),
    };
    state.breathSeenAt = now;
  }
}

// Modo microfone: uma mão; a posição é o centro da palma e "ratio" é a abertura da mão.
function onMicHand(found, now) {
  const hand = found[0];
  if (hand) {
    seeHand('slide', { ...hand, x: hand.palm.x, y: hand.palm.y, ratio: hand.closure }, now);
    state.detections += 1;
    if (state.cal) {
      state.pinched = pinchState(state.pinched, state.slide.ratio, pinchThresholds(state.cal.open, state.cal.closed));
    }
  } else if (now - state.slideSeenAt > FIST_HOLD) {
    state.pinched = false;
  }
  if (state.mode === 'calibrating' && state.calib) advanceCalibration({ slide: hand }, now);
}

function onHands(result, now) {
  const labels = result?.handedness || result?.handednesses;
  const found = (result?.landmarks || []).map((landmarks, i) =>
    handFeatures(landmarks, result.worldLandmarks[i], labels?.[i]?.[0]?.categoryName, mirrored()));
  if (micMode()) { onMicHand(found, now); return; }
  const calib = state.mode === 'calibrating' ? state.calib : null;
  const roles = calib
    ? calibrationHands(found, STEPS[calib.step].hand, state.tracks, calib.values.slideLabel, now)
    : assignHands(found, state.tracks, state.cal?.slideLabel, now);
  if (roles.slide) seeHand('slide', roles.slide, now);
  if (roles.breath) seeHand('breath', roles.breath, now);
  if (found.length) state.detections += 1;
  if (roles.slide && state.cal) {
    state.pinched = pinchState(state.pinched, state.slide.ratio, pinchThresholds(state.cal.open, state.cal.closed));
  } else if (now - state.slideSeenAt > LOST_HOLD) {
    state.pinched = false;
  }
  if (calib) advanceCalibration(roles, now);
}

function trackingLoop(mine) {
  let lastVideoTime = -1;
  const useFrameCallback = 'requestVideoFrameCallback' in video;
  const schedule = () => {
    if (mine !== session) return;
    if (useFrameCallback) video.requestVideoFrameCallback(step);
    else requestAnimationFrame(step);
  };
  const step = async () => {
    if (mine !== session) return;
    if (video.readyState >= 2 && (useFrameCallback || video.currentTime !== lastVideoTime)) {
      lastVideoTime = video.currentTime;
      try {
        const result = await detect();
        if (mine !== session) return;
        onHands(result, nowS());
        updateSound(nowS());
      } catch (error) {
        console.error(error);
        stopCamera();
        showError('A deteção da mão falhou. Toca com o dedo ou tenta outra vez.');
        return;
      }
    }
    schedule();
  };
  schedule();
}

// ---------- Câmara ----------

const VIDEO_SIZE = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } };
const CAMERA_HELP = 'Abre esta página no browser (Chrome ou Safari) para usar a câmara.';

function cameraError(error) {
  const why = error.name === 'NotAllowedError' ? 'Não tenho permissão para usar a câmara.'
    : error.name === 'NotFoundError' ? 'Não encontrei nenhuma câmara.'
      : 'A câmara não está disponível aqui.';
  return `${why} ${CAMERA_HELP}`;
}

// Câmara (e microfone). Se falhar, a mensagem diz o que foi recusado.
async function openStream(withMic) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error(cameraError({ name: 'NotSupportedError' }));
  const videoWanted = { facingMode: withMic ? settings.facing : 'user', ...VIDEO_SIZE };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: withMic ? MIC_CONSTRAINTS : false, video: videoWanted });
  } catch (error) {
    if (!withMic) throw new Error(cameraError(error));
    // Se a câmara sozinha abrir, o problema é o microfone.
    let probe;
    try {
      probe = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoWanted });
    } catch (videoError) {
      throw new Error(cameraError(videoError));
    }
    probe.getTracks().forEach((t) => t.stop());
    throw new Error(error.name === 'NotFoundError'
      ? 'Não encontrei nenhum microfone. Liga um ou escolhe outro modo.'
      : 'A câmara está bem, mas não tenho permissão para usar o microfone. Aceita o microfone nas definições do browser ou escolhe outro modo.');
  }
}

async function startCamera(playMode = 'hands') {
  wakeAudio();
  stopCamera();
  const mine = session;
  const mic = playMode === 'mic';
  state.playMode = playMode;
  showPlay();
  state.mode = 'loading';
  showPanel(mic ? 'A ligar a câmara e o microfone…' : 'A ligar a câmara…', [], 0);
  if (mic) restoreSession = playAndRecord();
  try {
    const got = await openStream(mic);
    if (mine !== session) { got.getTracks().forEach((t) => t.stop()); return; }
    stream = got;
  } catch (error) {
    if (mine !== session) return;
    stopMic();
    showError(error.message, mic);
    return;
  }
  try {
    state.camera = true;
    video.srcObject = stream;
    video.style.transform = mirrored() ? '' : 'none';
    frame.hidden = false;
    $('liveText').textContent = mic ? 'Câmara e microfone ligados' : 'Câmara ligada';
    $('live').hidden = false;
    refreshButtons();
    await video.play();
    if (mic) {
      meter = createBreathMeter(audio.ctx, stream);
      countCameras();
    }
    showPanel('A preparar o detetor de mãos e o trombone…', [], 0);
    const done = { model: 0, bank: 0 };
    const progress = (part) => (p) => {
      done[part] = p;
      if (mine === session) setProgress(0.62 * done.model + 0.28 * done.bank);
    };
    await Promise.all([loadModel(progress('model')), audio?.loadBank(progress('bank'))]);
    if (mine !== session) return;
    numHands = mic ? 1 : 2;
    await ensureLandmarker();
    if (mine !== session) return;
    await useHands(numHands);
    if (mine !== session) return;
    setProgress(1);
  } catch (error) {
    if (mine !== session) return;
    console.error(error);
    stopCamera();
    showError('Não consegui carregar o detetor de mãos. Toca com o dedo ou tenta outra vez.', mic);
    return;
  }
  trackingLoop(mine);
  if (mic) { offerMicCalibration(); return; }
  const saved = store.get('calibration2');
  if (validCalibration(saved)) {
    state.mode = 'choose';
    showPanel('Já calibraste antes.', [
      ['Usar a última calibração', () => finishCalibration(saved, false), true],
      ['Calibrar de novo', startCalibration],
    ]);
  } else {
    startCalibration();
  }
}

function stopMic() {
  meter?.stop();
  meter = null;
  restoreSession?.();
  restoreSession = null;
}

function stopCamera() {
  session += 1;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  stopMic();
  video.srcObject = null;
  frame.hidden = true;
  $('live').hidden = true;
  $('calib').hidden = true;
  $('panel').hidden = true;
  Object.assign(state, {
    camera: false, calib: null, micCalib: null, stale: '', cal: null, tracks: {}, pinched: false, breath: 0, breathOn: false,
    slide: null, slideSeenAt: -10, breathHand: null, breathSeenAt: -10,
  });
  if (state.mode !== 'idle') state.mode = 'play';
  audio?.stop();
  refreshButtons();
}

// ---------- Calibração ----------

function startCalibration() {
  if (!state.camera) return;
  $('panel').hidden = true;
  const r = videoRect();
  // Os mínimos são frações do que se vê, convertidas para unidades do vídeo.
  state.calib = createCalibration({
    minReachX: 0.2 * Math.min(1, frame.clientWidth / r.w),
    minReachY: 0.15 * Math.min(1, frame.clientHeight / r.h),
    ...(micMode() ? MIC_CALIBRATION_OPTIONS : {}),
  });
  state.micCalib = null;
  state.stale = '';
  state.cal = null;
  state.pinched = false;
  state.mode = 'calibrating';
  $('calib').hidden = false;
  refreshButtons();
  renderCalibrationText();
}

const MIC_TEXT = {
  noise: 'Silêncio, não sopres',
  leak: 'Ouve, sem soprar',
  strong: 'Sopra com força',
};
const MIC_PHASE_INDEX = { noise: 0, leak: 1, strong: 2, done: 2, reject: 2 };

function renderCalibrationText() {
  const msg = $('calibMsg');
  const mc = state.micCalib;
  if (mc) {
    const n = MIC_STEPS.length + 1 + MIC_PHASE_INDEX[mc.phase];
    $('calibStep').textContent = `Passo ${n} de ${MIC_STEPS.length + 3}`;
    $('calibText').textContent = MIC_TEXT[mc.phase] || MIC_TEXT.strong;
    $('calib').classList.remove('low');
    msg.classList.remove('error');
    msg.textContent = '';
    return;
  }
  const c = state.calib;
  const step = c.steps[c.step];
  const total = micMode() ? c.steps.length + 3 : c.steps.length;
  $('calibStep').textContent = `Passo ${c.step + 1} de ${total}`;
  $('calibText').textContent = step.text;
  $('calib').classList.toggle('low', step.id === 'y1');
  msg.classList.toggle('error', !!c.error);
  msg.textContent = c.error || (c.step === 2 ? (micMode() ? 'Daqui em diante, mantém a mão fechada.' : 'Daqui em diante, mantém os dedos juntos.') : '');
}

function advanceCalibration(roles, now) {
  const c = state.calib;
  const role = c.steps[c.step].hand;
  const hand = roles[role] && (role === 'slide' ? state.slide : state.breathHand);
  const sample = hand
    ? { time: now, visible: true, ratio: hand.ratio, x: hand.x, y: hand.y, label: hand.label }
    : { time: now, visible: false };
  const event = calibrationStep(c, sample);
  if (!event) return;
  if (event === 'success') audio?.tick();
  if (c.done && micMode()) startBreathCalibration(c.values);
  else if (c.done) finishCalibration(c.values, true);
  else renderCalibrationText();
}

// ---------- Calibração do modo microfone ----------

// A parte da mão fica presa ao tipo de vídeo e à câmara com que foi feita.
const handPart = (v) => ({
  open: v.open, closed: v.closed, x0: v.x0, x1: v.x1,
  wide: v.wide ?? videoWide(), facing: v.facing ?? settings.facing,
});

function offerMicCalibration() {
  const saved = store.get('calibrationMic');
  if (!validMicCalibration(saved)) { startCalibration(); return; }
  state.mode = 'choose';
  showPanel('Já calibraste antes.', [
    ['Usar a última calibração', () => useMicCalibration(saved), true],
    ['Só o sopro', () => startBreathCalibration(saved)],
    ['Calibrar de novo', startCalibration],
  ]);
  refreshButtons();
}

// Segunda parte: silêncio, fuga do trombone e sopro forte.
function startBreathCalibration(values) {
  state.cal = handPart(values);
  state.calib = null;
  state.micCalib = createMicCalibration();
  state.pinched = false;
  state.stale = '';
  state.mode = 'calibrating';
  $('panel').hidden = true;
  $('calib').hidden = false;
  refreshButtons();
  renderCalibrationText();
}

function advanceMicCalibration(now) {
  const mc = state.micCalib;
  const features = readMic();
  if (!features || !micCalibrationStep(mc, { time: now, ...features })) return;
  if (mc.phase === 'done') {
    audio?.tick();
    useMicCalibration({ ...state.cal, mic: micSettings(mc.result) });
  } else if (mc.phase === 'reject') {
    $('calib').hidden = true;
    showPanel('Ainda ouço o trombone no microfone. Baixa o volume ou usa auscultadores.', [
      ['Tentar outra vez', () => startBreathCalibration(state.cal), true],
      ['Continuar assim', () => useMicCalibration({ ...state.cal, mic: micSettings(mc.result) })],
    ]);
  } else {
    if (mc.phase === 'strong') audio?.tick();
    renderCalibrationText();
  }
}

function useMicCalibration(values) {
  finishCalibration({ ...handPart(values), mic: values.mic }, true);
  state.breath = 0;
  state.breathOn = false;
}

// Se o telemóvel rodar ou a câmara mudar, a posição da vara deixa de servir.
function checkStale() {
  if (!micMode() || !state.camera || !video.videoWidth) return;
  if (state.mode === 'calibrating') {
    if (state.calib && state.calib.wide !== videoWide()) {
      const first = state.calib.wide === undefined;
      if (!first) startCalibration();
      state.calib.wide = videoWide();
    }
    return;
  }
  if (state.mode !== 'play' || !state.cal) return;
  const why = state.cal.facing !== settings.facing ? 'Mudaste de câmara. Calibra outra vez a mão.'
    : state.cal.wide !== videoWide() ? 'O telemóvel rodou. Calibra outra vez a mão.' : '';
  if (why === state.stale) return;
  state.stale = why;
  if (why) showPanel(why, [['Recalibrar', startCalibration, true]]);
  else $('panel').hidden = true;
}

function finishCalibration(values, save) {
  state.cal = { ...values };
  if (save) store.set(micMode() ? 'calibrationMic' : 'calibration2', state.cal);
  state.calib = null;
  state.micCalib = null;
  state.pinched = false;
  state.mode = 'play';
  $('calib').hidden = true;
  $('panel').hidden = true;
  refreshButtons();
  flashHint('Pronto, toca!');
  stage.focus({ preventScroll: true });
}

// Sem medir nada: valores de um telemóvel típico (afinam-se com "Recalibrar").
const MIC_DEFAULTS = { low: { floor: -55, top: -20, weight: 1 }, valley: { floor: -80, top: -45, weight: 0 } };

function skipCalibration() {
  // Valores sensatos, medidos sobre a parte visível do vídeo.
  const r = videoRect();
  const vx = (f) => (state.W * f - r.x) / r.w;
  if (micMode()) {
    if (state.micCalib) {
      const noise = state.micCalib.noise;
      const mic = noise
        ? { low: { floor: noise.low + 10, top: noise.low + 40, weight: 1 }, valley: { floor: noise.valley + 10, top: noise.valley + 40, weight: 0 } }
        : MIC_DEFAULTS;
      useMicCalibration({ ...state.cal, mic });
    } else {
      startBreathCalibration({ ...MIC_DEFAULT_HAND, x0: vx(0.45), x1: vx(0.85) });
    }
    return;
  }
  const vy = (f) => (state.H * f - r.y) / r.h;
  finishCalibration({ ...DEFAULT_CALIBRATION, x0: vx(0.5), x1: vx(0.86), y0: vy(0.8), y1: vy(0.35) }, false);
}

// ---------- Interface ----------

let flash = { text: '', until: 0 };
function flashHint(text) {
  flash = { text, until: nowS() + 2.6 };
  $('hint').textContent = text;
}

// O que falta para soar, quando se toca com as mãos.
function updateHint(now) {
  let text = now < flash.until ? flash.text : '';
  if (!text && micMode() && handsPlaying() && !state.stale && !state.pointer && !state.keys.space) {
    if (!slideVisible(now)) text = 'Mostra a mão direita';
    else if (!state.pinched) text = 'Fecha a mão direita';
    else if (!state.breathOn) text = 'Sopra no microfone';
  } else if (!text && !micMode() && handsPlaying() && !state.pointer && !state.keys.space) {
    const slide = slideVisible(now), breath = breathVisible(now);
    if (!slide && !breath) text = 'Mostra as duas mãos';
    else if (!slide) text = 'Mostra a mão direita';
    else if (!breath) text = 'Mostra a mão esquerda';
    else if (state.pinched && !state.breathOn) text = 'Sobe a mão esquerda para soprar';
  }
  if ($('hint').textContent !== text) $('hint').textContent = text;
}

function setProgress(p) {
  $('bar').firstElementChild.style.width = `${Math.round(p * 100)}%`;
  $('bar').setAttribute('aria-valuenow', Math.round(p * 100));
}

function showPanel(text, buttons, progress) {
  $('panel').hidden = false;
  $('calib').hidden = true;
  $('panelText').textContent = text;
  $('bar').hidden = progress === undefined;
  if (progress !== undefined) setProgress(progress);
  $('panelButtons').replaceChildren(...buttons.map(([label, action, primary]) => {
    const button = document.createElement('button');
    button.textContent = label;
    if (primary) button.className = 'primary';
    button.addEventListener('click', () => { wakeAudio(); action(); });
    return button;
  }));
}

function showError(text, fromMic = false) {
  state.mode = 'error';
  const buttons = [['Tocar com o dedo', startTouch, true]];
  if (fromMic) buttons.push(['Duas mãos', () => startCamera('hands')]);
  showPanel(text, buttons);
  refreshButtons();
}

function refreshButtons() {
  $('btnCam').textContent = state.camera ? 'Parar câmara' : 'Ligar a câmara';
  $('btnCam').hidden = micMode(); // no modo microfone sai-se pelo botão "Modo"
  $('btnRecal').hidden = !(state.camera && state.mode === 'play');
  $('btnSwap').hidden = !(micMode() && state.camera && state.cameras > 1);
  $('play').classList.toggle('mic', micMode());
}

async function countCameras() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    state.cameras = devices.filter((d) => d.kind === 'videoinput').length;
  } catch { state.cameras = 0; }
  refreshButtons();
}

let swapping = false;
async function swapCamera() {
  if (swapping || !stream || !micMode()) return;
  swapping = true;
  const mine = session;
  const before = settings.facing;
  const open = async (facing) => (await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, ...VIDEO_SIZE } })).getVideoTracks()[0];
  // Há telemóveis que não deixam ter as duas câmaras abertas: fecha-se primeiro.
  stream.getVideoTracks().forEach((t) => { t.stop(); stream.removeTrack(t); });
  let facing = before === 'user' ? 'environment' : 'user';
  let track = null;
  try {
    track = await open(facing);
  } catch {
    facing = before;
    try { track = await open(facing); } catch { /* sem câmara */ }
  }
  swapping = false;
  if (mine !== session) { track?.stop(); return; }
  if (!track) { stopCamera(); showError(`A câmara não está disponível aqui. ${CAMERA_HELP}`, true); return; }
  settings.facing = facing;
  store.set('facing', facing);
  stream.addTrack(track);
  video.srcObject = new MediaStream([track]);
  video.style.transform = mirrored() ? '' : 'none';
  state.slide = null;
  state.pinched = false;
  await video.play();
  if (mine !== session) return;
  if (state.mode === 'calibrating') startCalibration();
  else if (state.mode === 'choose') offerMicCalibration();
}

// Volta ao ecrã inicial, com tudo desligado.
function backToStart() {
  stopCamera();
  releaseAll();
  state.mode = 'idle';
  state.playMode = null;
  state.t = 0;
  flash = { text: '', until: 0 };
  $('hint').textContent = '';
  $('rotate').hidden = true;
  $('play').hidden = true;
  $('start').hidden = false;
  drawHero();
}

function showPlay() {
  $('start').hidden = true;
  $('play').hidden = false;
  if (state.mode === 'idle') state.mode = 'play';
  resize();
}

function startTouch() {
  wakeAudio();
  stopCamera();
  state.playMode = 'touch';
  showPlay();
  state.mode = 'play';
  audio?.loadBank(); // até chegar, tocam os osciladores
  $('panel').hidden = true;
  refreshButtons();
  flashHint('Carrega e arrasta para tocar');
  stage.focus({ preventScroll: true });
}

$('btnCamera').addEventListener('click', () => startCamera('hands'));
$('btnMic').addEventListener('click', () => startCamera('mic'));
$('btnMode').addEventListener('click', backToStart);
$('btnSwap').addEventListener('click', swapCamera);
$('btnTouch').addEventListener('click', startTouch);
$('btnCam').addEventListener('click', () => {
  if (state.camera || state.mode === 'loading') { stopCamera(); flashHint('Câmara desligada'); } else startCamera('hands');
});
$('btnRecal').addEventListener('click', () => {
  wakeAudio();
  if (!micMode()) { startCalibration(); return; }
  const cal = state.cal;
  state.mode = 'choose';
  state.stale = '';
  refreshButtons();
  showPanel('O que queres calibrar?', [
    ['Tudo', startCalibration, true],
    ['Só o sopro', () => startBreathCalibration(cal)],
    ['Cancelar', () => { state.mode = 'play'; $('panel').hidden = true; refreshButtons(); }],
  ]);
});
$('btnSkip').addEventListener('click', () => { wakeAudio(); skipCalibration(); });

const rangeSelect = $('range');
for (const [key, r] of Object.entries(RANGES)) rangeSelect.add(new Option(r.label, key));
rangeSelect.value = settings.range;
rangeSelect.addEventListener('change', () => {
  settings.range = rangeSelect.value;
  state.keys.semi = Math.min(state.keys.semi, RANGES[settings.range].semis);
  store.set('range', settings.range);
});
$('tune').checked = settings.tune;
$('tune').addEventListener('change', (e) => { settings.tune = e.target.checked; store.set('tune', settings.tune); });

// Toque e rato.
function pointerPosition(e) {
  const box = stage.getBoundingClientRect();
  return { id: e.pointerId, x: e.clientX - box.left, y: e.clientY - box.top };
}
stage.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button, .card') || e.button > 0 || state.pointer) return;
  e.preventDefault();
  wakeAudio();
  stage.focus({ preventScroll: true });
  try { stage.setPointerCapture(e.pointerId); } catch { /* ponteiro já libertado */ }
  state.pointer = pointerPosition(e);
  updateSound(nowS());
});
stage.addEventListener('pointermove', (e) => {
  if (state.pointer?.id !== e.pointerId) return;
  state.pointer = pointerPosition(e);
  updateSound(nowS());
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  stage.addEventListener(type, (e) => {
    if (state.pointer?.id !== e.pointerId) return;
    state.pointer = null;
    updateSound(nowS());
  });
}
stage.addEventListener('contextmenu', (e) => e.preventDefault());

// Teclado.
window.addEventListener('keydown', (e) => {
  if ($('play').hidden || e.target.closest?.('button, select, input') || e.ctrlKey || e.metaKey || e.altKey) return;
  const keys = state.keys;
  const semis = RANGES[settings.range].semis;
  const { a, b } = slideEnds();
  const right = b > a ? 1 : -1;
  if (e.code === 'Space') {
    wakeAudio();
    // O espaço toca onde a vara está agora.
    if (!keys.space) keys.semi = Math.round(state.t * semis);
    keys.space = true;
  }
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    wakeAudio();
    keys.semi = clamp(Math.round(state.t * semis) + (e.key === 'ArrowRight' ? right : -right), 0, semis);
    state.t = keys.semi / semis;
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    keys.vol = clamp(keys.vol + (e.key === 'ArrowUp' ? 0.1 : -0.1));
    state.vol = keys.vol;
  } else return;
  e.preventDefault();
  updateSound(nowS());
});
window.addEventListener('keyup', (e) => {
  if (e.code !== 'Space') return;
  state.keys.space = false;
  updateSound(nowS());
});

function releaseAll() {
  state.pointer = null;
  state.keys.space = false;
  state.pinched = false;
  state.breathOn = false;
  state.breath = 0;
  audio?.stop();
}
window.addEventListener('blur', releaseAll);
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });

// ---------- Desenho ----------

function fitCanvas(c, ctx) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w, h };
}

function resize() {
  const { w, h } = fitCanvas(canvas, g);
  state.W = w;
  state.H = h;
  if (!$('start').hidden) drawHero();
}
new ResizeObserver(resize).observe(stage);
window.addEventListener('resize', resize);

// Tubo de latão: contorno escuro, latão e um reflexo.
function tube(ctx, path, width, color = BRASS) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = INK;
  ctx.lineWidth = width + 6;
  ctx.stroke(path);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke(path);
  ctx.save();
  ctx.translate(0, -width * 0.2);
  ctx.strokeStyle = CREAM;
  ctx.lineWidth = Math.max(1.5, width * 0.2);
  ctx.stroke(path);
  ctx.restore();
}

function line(x1, y1, x2, y2) {
  const p = new Path2D();
  p.moveTo(x1, y1);
  p.lineTo(x2, y2);
  return p;
}

/*
 * Trombone de perfil. closedX é a pega com a vara recolhida, hx a pega agora,
 * dir o lado para onde a vara sai, u a escala, body a distância ao bocal.
 */
function drawTrombone(ctx, { closedX, hx, y, dir, u, body, pulse, vol, time }) {
  const w = 10 * u, gap = 40 * u, lift = 48 * u;
  const mouthX = closedX - dir * body;
  const backX = mouthX - dir * 26 * u;
  const bellY = y - lift;
  const lowY = y + gap;
  const mouthOfBell = closedX + dir * 58 * u;
  const flareStart = mouthOfBell - dir * 80 * u;
  const R = 40 * u * (1 + pulse);

  // Volta de trás e tubo da campânula.
  const bow = new Path2D();
  bow.moveTo(mouthX + dir * 8 * u, lowY);
  bow.lineTo(backX, lowY);
  bow.bezierCurveTo(backX - dir * 42 * u, lowY, backX - dir * 42 * u, bellY, backX, bellY);
  bow.lineTo(flareStart, bellY);
  tube(ctx, bow, w);

  // Campânula.
  const flare = new Path2D();
  flare.moveTo(flareStart, bellY - w / 2);
  flare.quadraticCurveTo(mouthOfBell - dir * 18 * u, bellY - w / 2, mouthOfBell, bellY - R);
  flare.lineTo(mouthOfBell, bellY + R);
  flare.quadraticCurveTo(mouthOfBell - dir * 18 * u, bellY + w / 2, flareStart, bellY + w / 2);
  ctx.fillStyle = BRASS;
  ctx.strokeStyle = INK;
  ctx.lineWidth = 3.5;
  ctx.fill(flare);
  ctx.stroke(flare);
  ctx.beginPath();
  ctx.ellipse(mouthOfBell, bellY, 9 * u, R, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(mouthOfBell, bellY, 4.5 * u, R * 0.68, 0, 0, Math.PI * 2);
  ctx.fillStyle = INK;
  ctx.fill();
  ctx.strokeStyle = CREAM;
  ctx.lineWidth = 2 * u;
  ctx.beginPath();
  ctx.moveTo(flareStart + dir * 14 * u, bellY - w * 0.3);
  ctx.quadraticCurveTo(mouthOfBell - dir * 24 * u, bellY - w * 0.5, mouthOfBell - dir * 9 * u, bellY - R * 0.62);
  ctx.stroke();

  // Travessas.
  const braceX = mouthX + dir * body * 0.45;
  tube(ctx, line(braceX, bellY, braceX, y), 4 * u);
  tube(ctx, line(braceX, y, braceX, lowY), 4 * u);

  // Tubos interiores e vara exterior.
  tube(ctx, line(mouthX, y, hx, y), w * 0.62, CREAM);
  tube(ctx, line(mouthX + dir * 8 * u, lowY, hx, lowY), w * 0.62, CREAM);
  const sleeve = Math.max(34 * u, Math.min(body * 0.85, 120 * u));
  const slide = new Path2D();
  slide.moveTo(hx - dir * sleeve, y);
  slide.lineTo(hx + dir * 4 * u, y);
  slide.bezierCurveTo(hx + dir * 30 * u, y, hx + dir * 30 * u, lowY, hx + dir * 4 * u, lowY);
  slide.lineTo(hx - dir * sleeve, lowY);
  tube(ctx, slide, w);
  tube(ctx, line(hx, y, hx, lowY), 7 * u, CREAM); // a pega: é aqui que ficam os dedos

  // Bocal.
  const cup = new Path2D();
  cup.moveTo(mouthX, y - 4 * u);
  cup.lineTo(mouthX - dir * 14 * u, y - 10 * u);
  cup.lineTo(mouthX - dir * 14 * u, y + 10 * u);
  cup.lineTo(mouthX, y + 4 * u);
  cup.closePath();
  ctx.fillStyle = CREAM;
  ctx.strokeStyle = INK;
  ctx.lineWidth = 3;
  ctx.fill(cup);
  ctx.stroke(cup);

  // Arcos de som.
  if (vol > 0) {
    ctx.lineCap = 'round';
    for (let i = 0; i < 3; i++) {
      const phase = reducedMotion.matches ? i / 3 : (time * 1.8 + i / 3) % 1;
      const radius = R + (10 + phase * (30 + 55 * vol)) * u;
      const a = dir > 0 ? 0 : Math.PI;
      ctx.globalAlpha = 1 - phase * 0.85;
      ctx.beginPath();
      ctx.arc(mouthOfBell - dir * R * 0.45, bellY, radius, a - 0.6, a + 0.6);
      ctx.strokeStyle = INK;
      ctx.lineWidth = (5 + 5 * vol) * u + 3;
      ctx.stroke();
      ctx.strokeStyle = CREAM;
      ctx.lineWidth = (3 + 4 * vol) * u;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
}

function label(text, x, y, size, fill = CREAM) {
  g.font = `800 ${size}px Outfit, system-ui, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.lineJoin = 'round';
  g.lineWidth = 5;
  g.strokeStyle = INK;
  g.strokeText(text, x, y);
  g.fillStyle = fill;
  g.fillText(text, x, y);
}

// Marcas das notas por baixo da vara, com a atual em destaque.
function drawMarks(a, b, y, u) {
  const { semis, high } = RANGES[settings.range];
  const active = clamp(Math.round(high - state.midi), 0, semis);
  const spacing = Math.abs(b - a) / semis;
  const every = Math.max(1, Math.ceil(30 / spacing));
  const xAt = (n) => a + ((b - a) * n) / semis;
  for (let n = 0; n <= semis; n++) {
    const x = xAt(n);
    g.lineCap = 'round';
    g.strokeStyle = INK;
    g.lineWidth = 7;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x, y + 9 * u);
    g.stroke();
    g.strokeStyle = CREAM;
    g.lineWidth = 3;
    g.stroke();
    if (n !== active && n % every === 0 && Math.abs(x - xAt(active)) > 30) {
      label(noteName(high - n), x, y + 9 * u + 14, 13);
    }
  }
  const x = xAt(active);
  g.fillStyle = BRASS;
  g.strokeStyle = INK;
  g.lineWidth = 3;
  g.beginPath();
  g.arc(x, y + 9 * u + 20, 19, 0, Math.PI * 2);
  g.fill();
  g.stroke();
  g.fillStyle = INK;
  g.font = '800 15px Outfit, system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(noteName(high - active), x, y + 9 * u + 21);
}

// Medidor "Sopro", do lado esquerdo.
function drawMeter(sounding, bottom) {
  const x = 22, w = 14;
  const top = Math.max(74, state.H * 0.15);
  const height = Math.max(40, Math.min(state.H * 0.3, bottom - top));
  const manual = state.pointer || state.keys.space || !handsPlaying();
  const level = manual ? 0.04 + 0.96 * state.vol : state.breath;
  g.fillStyle = INK;
  g.fillRect(x - 3, top - 3, w + 6, height + 6);
  g.fillStyle = CREAM;
  g.fillRect(x, top, w, height);
  g.fillStyle = sounding ? BRASS : '#c9b793';
  g.fillRect(x, top + height * (1 - level), w, height * level);
  label('Sopro', x + w / 2 + 6, top - 15, 15);
}

function dot(x, y, r, fill) {
  g.beginPath();
  g.arc(x, y, r, 0, Math.PI * 2);
  g.fillStyle = fill;
  g.strokeStyle = INK;
  g.lineWidth = 3;
  g.fill();
  g.stroke();
}

// Palma esquerda: um círculo que cresce com o sopro e nuvenzinhas a caminho do bocal.
function drawPuff(now, mouth) {
  if (!state.camera || !breathVisible(now) || state.mode === 'calibrating') return;
  const p = toStage(state.breathHand, videoRect());
  const b = state.breath;
  const r = 14 + 26 * b;
  g.globalAlpha = state.breathOn ? 0.92 : 0.6;
  dot(p.x, p.y, r, state.breathOn ? BRASS : CREAM);
  g.globalAlpha = 1;
  dot(p.x, p.y, r * 0.45, CREAM);
  if (!state.breathOn) return;
  const dx = mouth.x - p.x, dy = mouth.y - p.y;
  const length = Math.hypot(dx, dy) || 1;
  const reach = Math.min(length * 0.7, 40 + 90 * b);
  for (let i = 0; i < 3; i++) {
    const phase = reducedMotion.matches ? (i + 1) / 4 : (now * (0.8 + b) + i / 3) % 1;
    const d = r + 6 + phase * reach;
    const side = (i - 1) * 9;
    const x = p.x + (dx * d - dy * side) / length;
    const y = p.y + (dy * d + dx * side) / length;
    g.globalAlpha = 1 - phase;
    dot(x, y, 4 + 7 * b * (0.5 + phase), CREAM);
  }
  g.globalAlpha = 1;
}

// Modo microfone: nuvenzinhas a entrar no bocal, do lado de fora do trombone.
function drawMouthPuff(now, mouthX, y, dir, u) {
  if (!state.breathOn || state.pointer || state.keys.space) return;
  const b = state.breath;
  for (let i = 0; i < 3; i++) {
    const phase = reducedMotion.matches ? (i + 1) / 4 : (now * (1 + b) + i / 3) % 1;
    const x = mouthX - dir * (18 * u + (1 - phase) * (30 + 60 * b) * u);
    g.globalAlpha = 0.25 + 0.75 * phase;
    dot(x, y + (i - 1) * 8 * u * (1 - phase), (3 + 9 * b) * u * (1.2 - 0.5 * phase), CREAM);
  }
  g.globalAlpha = 1;
}

function drawFingers(now) {
  const hand = state.slide;
  const calibrating = state.mode === 'calibrating';
  if (!state.camera || !slideVisible(now)) return;
  if (calibrating && (!state.calib || state.calib.steps[state.calib.step].hand !== 'slide')) return;
  const r = videoRect();
  if (micMode()) {
    // Um ponto na palma: cheio quando a mão está fechada.
    const p = toStage(hand, r);
    dot(p.x, p.y, state.pinched ? 16 : 13, state.pinched ? CREAM : BRASS);
    if (!state.pinched) dot(p.x, p.y, 5, CREAM);
  } else if (state.pinched) {
    const p = toStage(hand, r);
    dot(p.x, p.y, 14, CREAM);
  } else {
    for (const tip of [hand.thumb, hand.index]) {
      const p = toStage(tip, r);
      dot(p.x, p.y, 9, BRASS);
    }
  }
}

// Mão de desenho animado: polegar e indicador abertos ou juntos.
function ghostHand(x, y, s, closed) {
  const fingers = new Path2D();
  if (closed) {
    fingers.moveTo(x + 14 * s, y + 4 * s);
    fingers.quadraticCurveTo(x - 6 * s, y - 44 * s, x - 38 * s, y - 6 * s);
    fingers.moveTo(x + 10 * s, y + 40 * s);
    fingers.quadraticCurveTo(x - 30 * s, y + 38 * s, x - 38 * s, y - 6 * s);
  } else {
    fingers.moveTo(x + 14 * s, y + 6 * s);
    fingers.quadraticCurveTo(x - 6 * s, y - 34 * s, x - 36 * s, y - 52 * s);
    fingers.moveTo(x + 10 * s, y + 38 * s);
    fingers.quadraticCurveTo(x - 20 * s, y + 36 * s, x - 48 * s, y + 20 * s);
  }
  const rest = new Path2D(); // palma e os outros três dedos, dobrados
  rest.arc(x + 20 * s, y + 22 * s, 14 * s, 0, Math.PI * 2);
  for (let i = 0; i < 3; i++) {
    rest.moveTo(x + 22 * s, y + (8 + i * 14) * s);
    rest.lineTo(x + (48 - i * 4) * s, y + (6 + i * 16) * s);
  }
  rest.moveTo(x + 24 * s, y + 34 * s);
  rest.lineTo(x + 38 * s, y + 66 * s);
  // Primeiro todos os contornos, depois o enchimento, para ficar uma só silhueta.
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.strokeStyle = INK;
  g.lineWidth = 17 * s + 7;
  g.stroke(fingers);
  g.lineWidth = 22 * s + 7;
  g.stroke(rest);
  g.strokeStyle = CREAM;
  g.lineWidth = 17 * s;
  g.stroke(fingers);
  g.lineWidth = 22 * s;
  g.stroke(rest);
}

// Mão esquerda aberta, de frente para a câmara (polegar para o meio).
function ghostPalm(x, y, s) {
  const fingers = new Path2D();
  [[-24, -38, -32], [-9, -50, -11], [8, -52, 10], [23, -42, 30]].forEach(([from, up, to]) => {
    fingers.moveTo(x + from * 0.8 * s, y);
    fingers.lineTo(x + to * s, y + up * s);
  });
  fingers.moveTo(x + 10 * s, y + 22 * s);
  fingers.lineTo(x + 48 * s, y - 4 * s);
  const palm = new Path2D();
  palm.ellipse(x, y + 14 * s, 14 * s, 17 * s, 0, 0, Math.PI * 2);
  palm.moveTo(x, y + 22 * s);
  palm.lineTo(x, y + 58 * s);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.strokeStyle = INK;
  g.lineWidth = 13 * s + 7;
  g.stroke(fingers);
  g.lineWidth = 24 * s + 7;
  g.stroke(palm);
  g.strokeStyle = CREAM;
  g.lineWidth = 13 * s;
  g.stroke(fingers);
  g.lineWidth = 24 * s;
  g.stroke(palm);
}

// Punho direito fechado, como a agarrar a vara.
function ghostFist(x, y, s) {
  const shape = new Path2D();
  shape.roundRect(x - 30 * s, y - 24 * s, 60 * s, 52 * s, 20 * s);
  const wrist = new Path2D();
  wrist.moveTo(x + 6 * s, y + 24 * s);
  wrist.lineTo(x + 16 * s, y + 60 * s);
  const lines = new Path2D();
  for (let i = 0; i < 3; i++) {
    lines.moveTo(x - 29 * s, y - (10 - i * 13) * s);
    lines.lineTo(x - 2 * s, y - (10 - i * 13) * s);
  }
  const thumb = new Path2D();
  thumb.moveTo(x + 20 * s, y - 8 * s);
  thumb.quadraticCurveTo(x + 4 * s, y - 34 * s, x - 22 * s, y - 24 * s);
  g.lineCap = 'round';
  g.strokeStyle = INK;
  g.lineWidth = 26 * s + 7;
  g.stroke(wrist);
  g.lineWidth = 7;
  g.stroke(shape);
  g.strokeStyle = CREAM;
  g.lineWidth = 26 * s;
  g.stroke(wrist);
  g.fillStyle = CREAM;
  g.fill(shape);
  g.strokeStyle = INK;
  g.lineWidth = 3;
  g.stroke(lines);
  tube(g, thumb, 14 * s, CREAM);
}

// Mão direita aberta: a esquerda em espelho.
function ghostRightPalm(x, y, s) {
  g.save();
  g.translate(x, y);
  g.scale(-1, 1);
  ghostPalm(0, 0, s);
  g.restore();
}

// Passos do sopro: um anel que mostra o nível e outro que mostra o progresso.
function drawBreathCalibration(now) {
  const mc = state.micCalib;
  const { W, H } = state;
  const card = $('calib');
  const free = card.offsetTop + card.offsetHeight;
  const space = H - free - 24;
  const radius = clamp(space * 0.32, 24, 70);
  const x = W / 2, y = free + 12 + space / 2;
  const level = mc.phase === 'strong' ? mc.level : 0;
  const beat = mc.phase === 'leak' && !reducedMotion.matches ? 0.5 + 0.5 * Math.sin(now * 9) : 0;
  g.lineCap = 'round';
  dot(x, y, Math.max(6, radius * (0.25 + 0.75 * level) + beat * 6), level > 0.15 ? BRASS : CREAM);
  g.beginPath();
  g.arc(x, y, radius + 14, 0, Math.PI * 2);
  g.strokeStyle = INK;
  g.lineWidth = 14;
  g.stroke();
  g.strokeStyle = CREAM;
  g.lineWidth = 8;
  g.stroke();
  if (mc.progress > 0) {
    g.beginPath();
    g.arc(x, y, radius + 14, -Math.PI / 2, -Math.PI / 2 + mc.progress * Math.PI * 2);
    g.strokeStyle = BRASS;
    g.stroke();
  }
}

function arrow(x1, y1, x2, y2) {
  const a = Math.atan2(y2 - y1, x2 - x1);
  const p = line(x1, y1, x2, y2);
  p.moveTo(x2 - 22 * Math.cos(a - 0.6), y2 - 22 * Math.sin(a - 0.6));
  p.lineTo(x2, y2);
  p.lineTo(x2 - 22 * Math.cos(a + 0.6), y2 - 22 * Math.sin(a + 0.6));
  tube(g, p, 9, BRASS);
}

function drawCalibration(now) {
  const c = state.calib;
  const { W, H } = state;
  const s = clamp(Math.min(W, H) / 420, 0.65, 1.5);
  const card = $('calib');
  // Com a mão no alto, o cartão passa para baixo (ver renderCalibrationText).
  const lowCard = card.classList.contains('low');
  const free = lowCard ? 40 : card.offsetTop + card.offsetHeight;
  const cy = Math.max(H * 0.66, free + 80 * s);
  const r = videoRect();
  const { id, hand: role } = c.steps[c.step];
  const bob = reducedMotion.matches ? 0 : Math.sin(now * 3) * 0.5 + 0.5;

  const small = (x, y, size) => (micMode() ? ghostFist(x, y, size * 1.1) : ghostHand(x, y, size, true));
  if (micMode() && id === 'open') {
    ghostRightPalm(W * 0.66, Math.min(cy, H - 66 * s), s * 1.1);
  } else if (micMode() && id === 'closed') {
    ghostFist(W * 0.66, Math.min(cy, H - 66 * s), s * 1.2);
  } else if (id === 'open' || id === 'closed') {
    ghostHand(W * 0.62, cy, s * 1.2, id === 'closed');
  } else if (id === 'x0') {
    g.setLineDash([10, 10]);
    g.strokeStyle = CREAM;
    g.lineWidth = 6;
    g.beginPath();
    g.arc(W / 2, cy, 62 * s, 0, Math.PI * 2);
    g.stroke();
    g.setLineDash([]);
    small(W / 2, cy, s * 0.7);
  } else if (id === 'x1') {
    const x0 = r.x + c.values.x0 * r.w;
    small(x0, cy, s * 0.6);
    const reach = Math.max(70, W * 0.24) + bob * 14;
    if (x0 + 110 < W) arrow(x0 + 45 * s, cy, Math.min(W - 24, x0 + 45 * s + reach), cy);
    if (x0 - 110 > 0) arrow(x0 - 45 * s, cy, Math.max(24, x0 - 45 * s - reach), cy);
  } else {
    const up = id === 'y1';
    const x = Math.max(40, W * 0.12);
    const top = up ? H * 0.16 : Math.max(free + 30, H * 0.45);
    const bottom = lowCard ? card.offsetTop - 16 : H - 36;
    const shift = bob * 14;
    if (up) arrow(x, bottom - shift, x, top + 14 - shift);
    else arrow(x, top + shift, x, bottom - 14 + shift);
    ghostPalm(W * 0.32, up ? Math.min(top + 90 * s, bottom - 58 * s) : bottom - 62 * s, s);
  }

  // Anel de progresso, à volta da mão (ou do desenho, se não houver mão).
  const visible = role === 'slide' ? slideVisible(now) : breathVisible(now);
  if (!visible) {
    label(`Mostra-me a mão ${SIDE[role]}`, W / 2, lowCard ? card.offsetTop - 24 : Math.min(H - 16, cy + 100 * s), 20);
    return;
  }
  const at = toStage(role === 'slide' ? state.slide : state.breathHand, r);
  g.lineCap = 'round';
  g.beginPath();
  g.arc(at.x, at.y, 44 * s, 0, Math.PI * 2);
  g.strokeStyle = INK;
  g.lineWidth = 14;
  g.stroke();
  g.strokeStyle = CREAM;
  g.lineWidth = 8;
  g.stroke();
  if (c.progress > 0) {
    g.beginPath();
    g.arc(at.x, at.y, 44 * s, -Math.PI / 2, -Math.PI / 2 + c.progress * Math.PI * 2);
    g.strokeStyle = BRASS;
    g.stroke();
  }
}

let shownNote = '';
function draw(time) {
  requestAnimationFrame(draw);
  if ($('play').hidden) return;
  const now = nowS();
  // Sem fotogramas novos (câmara parada), o som não pode ficar preso.
  if (state.pinched && now - state.slideSeenAt > slideHold()) state.pinched = false;
  checkStale();
  if (state.micCalib && state.mode === 'calibrating' && !['done', 'reject'].includes(state.micCalib.phase)) {
    advanceMicCalibration(now);
  }
  updateSound(now);
  const portraitTouch = window.matchMedia('(pointer: coarse) and (orientation: portrait)').matches;
  const rotate = !(micMode() && portraitTouch);
  if ($('rotate').hidden !== rotate) $('rotate').hidden = rotate;

  const { W, H } = state;
  g.clearRect(0, 0, W, H);
  const sounding = !!audio?.sounding;
  const calibrating = state.mode === 'calibrating';

  if (calibrating && state.micCalib) {
    if (state.micCalib.phase !== 'reject') drawBreathCalibration(now);
  } else if (calibrating && !state.pointer && !state.keys.space) {
    drawCalibration(now);
  } else if (state.mode === 'play' || sounding) {
    const { a, b } = slideEnds();
    const dir = b >= a ? 1 : -1;
    // O modo microfone usa-se deitado: o trombone pode ser maior.
    const wideMic = micMode() && W > H;
    const u = wideMic ? clamp(Math.min(W / 700, H / 360), 0.62, 1.6) : clamp(Math.min(W / 420, H / 520), 0.62, 1.6);
    const y = H * (wideMic ? 0.64 : H < 420 ? 0.6 : 0.64);
    // A campânula e o bocal ficam do lado da vara recolhida, sem sair do ecrã.
    const room = (dir > 0 ? a : W - a) - 66 * u;
    const body = clamp(W * 0.17, 40, Math.max(40, Math.min(150 * u, room)));
    const pulse = sounding && !reducedMotion.matches ? 0.09 * state.vol * Math.sin(time / 22) : 0;
    const hx = a + (b - a) * state.t;
    drawMarks(a, b, y + 40 * u + 18 * u, u);
    drawTrombone(g, { closedX: a, hx, y, dir, u, body, pulse, vol: sounding ? Math.max(0.05, state.vol) : 0, time: time / 1000 });
    // Se o trombone não chega à esquerda, o medidor pode descer mais.
    const leftEdge = dir > 0 ? a - body - 60 * u : Math.min(a - 60 * u, b - 30 * u);
    drawMeter(sounding, wideMic && leftEdge > 56 ? H - 30 : y - 88 * u - 14);
    if (micMode()) drawMouthPuff(now, a - dir * body, y, dir, u);
    else drawPuff(now, { x: a - dir * (body + 14 * u), y });
  }
  drawFingers(now);
  updateHint(now);

  const note = state.mode === 'play' || (calibrating && sounding && !state.micCalib) ? noteName(state.midi) : '';
  if (note !== shownNote) { shownNote = note; $('note').textContent = note; }
  $('note').classList.toggle('on', sounding);
}

function drawHero() {
  const hero = $('hero');
  const ctx = hero.getContext('2d');
  const { w, h } = fitCanvas(hero, ctx);
  if (!w || !h) return;
  ctx.clearRect(0, 0, w, h);
  const u = Math.min(w / 370, h / 145, 1.7);
  const closedX = w / 2 - 20 * u;
  drawTrombone(ctx, { closedX, hx: closedX + 130 * u, y: h / 2 + 22 * u, dir: 1, u, body: 90 * u, pulse: 0, vol: 0, time: 0 });
}

resize();
requestAnimationFrame(draw);

// Ganchos para os testes automáticos.
window.__trombone = {
  state,
  get sounding() { return !!audio?.sounding; },
  get audioState() { return audio?.ctx.state ?? 'none'; },
  get audio() { return audio; },
  get delegate() { return delegate; },
  get tracks() { return stream ? stream.getTracks().map((t) => t.readyState) : []; },
  get trackList() { return stream ? stream.getTracks() : []; },
  get numHands() { return landmarkerHands; },
  readMic: () => meter?.read(),
  inject(fn) { injected = fn; },
  injectMic(fn) { injectedMic = fn; },
};
