// Som do trombone com a Web Audio API.
// Voz principal: banco de ciclos gravados (samples/). Reserva: osciladores.
import { midiToFreq, clamp, breathDb, dbToGain, dynamicWeights, neighbourWeights, DYNAMIC_SLOTS } from './logic.js';

const DYNAMICS = ['soft', 'mid', 'loud'];

const makeGain = (ctx, value) => { const g = ctx.createGain(); g.gain.value = value; return g; };
const makeFilter = (ctx, type, frequency, Q, dB = 0) => {
  const f = ctx.createBiquadFilter();
  f.type = type; f.frequency.value = frequency; f.Q.value = Q; f.gain.value = dB;
  return f;
};

// Fixa o valor atual antes de programar uma rampa nova, para não haver estalidos.
// A rampa seguinte parte deste ponto (e não do último evento, que pode ser antigo).
function hold(param, now) {
  const v = param.value;
  param.cancelScheduledValues(now);
  param.setValueAtTime(v, now);
}

// Sala pequena em estéreo: primeiras reflexões e uma cauda de ~1,4 s que vai escurecendo.
function hallImpulse(ctx) {
  const sr = ctx.sampleRate;
  const buffer = ctx.createBuffer(2, Math.floor(sr * 1.6), sr);
  const early = [[0.011, 0.019, 0.029, 0.041, 0.053], [0.014, 0.023, 0.033, 0.046, 0.061]];
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    let low = 0;
    for (let i = Math.floor(sr * 0.018); i < data.length; i++) {
      const t = i / sr;
      const cutoff = 1200 + 7000 * Math.exp(-t / 0.35);
      low += (1 - Math.exp((-2 * Math.PI * cutoff) / sr)) * (Math.random() * 2 - 1 - low);
      data[i] = low * Math.exp((-6.9 * t) / 1.4) * Math.min(1, (t - 0.018) / 0.02) * 0.35;
    }
    early[channel].forEach((time, i) => { data[Math.floor(sr * time)] += (i % 2 ? -1 : 1) * 0.5 * 0.82 ** i; });
    const energy = Math.sqrt(data.reduce((sum, v) => sum + v * v, 0));
    for (let i = 0; i < data.length; i++) data[i] /= energy;
  }
  return buffer;
}

// Valores aleatórios suaves que dão a volta, para a pequena instabilidade do músico.
function driftBuffer(ctx) {
  const sr = ctx.sampleRate;
  const buffer = ctx.createBuffer(1, sr * 8, sr);
  const data = buffer.getChannelData(0);
  const points = Array.from({ length: 20 }, () => Math.random() * 2 - 1);
  const mean = points.reduce((a, b) => a + b) / points.length;
  for (let i = 0; i < data.length; i++) {
    const u = (i / data.length) * points.length;
    const n = Math.floor(u);
    const f = 0.5 - 0.5 * Math.cos(Math.PI * (u - n));
    data[i] = (points[n] * (1 - f) + points[(n + 1) % points.length] * f - mean) / 2;
  }
  return buffer;
}

// ---------- Banco de ciclos ----------

export async function fetchBank(onProgress = () => {}) {
  const manifestResponse = await fetch(new URL('./samples/trombone.json', import.meta.url));
  if (!manifestResponse.ok) throw new Error('banco ' + manifestResponse.status);
  const manifest = await manifestResponse.json();
  const response = await fetch(new URL('./samples/trombone.bin', import.meta.url));
  if (!response.ok) throw new Error('banco ' + response.status);
  const bytes = new Uint8Array(manifest.bytes);
  const reader = response.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes.set(value, size); // rebenta se o ficheiro for maior do que o esperado
    size += value.length;
    onProgress(size / bytes.length);
  }
  if (size !== bytes.length) throw new Error('banco incompleto');
  return { manifest, samples: new Int16Array(bytes.buffer) };
}

// Quanto cada camada de uma zona entra em cada intensidade (há zonas sem a média).
function slotMix(layers) {
  const positions = layers.map((l) => DYNAMIC_SLOTS[DYNAMICS.indexOf(l.dyn)]);
  const weights = DYNAMIC_SLOTS.map((slot) => neighbourWeights(slot, positions));
  return layers.map((_, i) => weights.map((w) => w[i]));
}

/*
 * Todos os ciclos começam ao mesmo tempo, nunca param e têm a mesma velocidade,
 * por isso mantêm-se em fase e podem misturar-se sem batimentos.
 */
function createBankVoice(ctx, out, { manifest, samples }) {
  const sr = ctx.sampleRate;
  const spp = manifest.samplesPerPeriod;
  const rateFor = (midi) => (midiToFreq(midi) * spp) / sr;

  const rate = ctx.createConstantSource(); // velocidade comum
  rate.offset.value = rateFor(58);
  const cents = makeGain(ctx, 1);          // desafinação comum: ataque, deriva e vibrato
  const bend = ctx.createConstantSource();
  bend.offset.value = 0;
  bend.connect(cents);

  const buses = DYNAMICS.map((_, i) => makeGain(ctx, i === 0 ? 1 : 0));
  const tone = makeFilter(ctx, 'lowpass', 18000, -3);
  const envelope = makeGain(ctx, 0);
  const loudness = makeGain(ctx, 0.1);
  const dip = makeGain(ctx, 1);
  const tremolo = makeGain(ctx, 1);
  buses.forEach((bus) => bus.connect(tone));
  tone.connect(envelope).connect(loudness).connect(dip).connect(tremolo).connect(out);

  const lfo = ctx.createOscillator();
  lfo.frequency.value = 5.1;
  const vibrato = makeGain(ctx, 0);
  const swell = makeGain(ctx, 0);
  lfo.connect(vibrato).connect(cents);
  lfo.connect(swell).connect(tremolo.gain);

  const buffer = driftBuffer(ctx);
  const drifts = [[2, cents], [0.025, tremolo.gain]].map(([amount, target]) => {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(makeGain(ctx, amount)).connect(target);
    return source;
  });

  const zones = [...new Set(manifest.layers.map((l) => l.midi))].sort((a, b) => a - b);
  const sources = [];
  const zoneLayers = zones.map((midi) => {
    const layers = manifest.layers.filter((l) => l.midi === midi);
    const mix = slotMix(layers);
    return layers.map((layer, i) => {
      const data = ctx.createBuffer(1, layer.length, sr);
      const channel = data.getChannelData(0);
      for (let n = 0; n < layer.length; n++) channel[n] = samples[layer.offset + n] / 32767;
      const source = ctx.createBufferSource();
      source.buffer = data;
      source.loop = true;
      source.playbackRate.value = 0;
      rate.connect(source.playbackRate);
      cents.connect(source.detune);
      const zoneGain = makeGain(ctx, 0);
      source.connect(zoneGain);
      mix[i].forEach((w, slot) => { if (w > 0) zoneGain.connect(makeGain(ctx, w)).connect(buses[slot]); });
      sources.push(source);
      return zoneGain;
    });
  });

  const start = ctx.currentTime + 0.02;
  [...sources, rate, bend, lfo].forEach((node) => node.start(start));
  drifts[0].start(start, 0);
  drifts[1].start(start, 3.7);

  let sounding = false;
  let stoppedAt = -10;
  let attackEnd = 0;
  let stillSince = 0;
  let stillMidi = 0;
  let vibratoOn = false;
  let lastMidi = 0;
  let lastTime = 0;
  let speed = 0; // meios-tons por segundo

  function setVibrato(on, now) {
    if (on === vibratoOn) return;
    vibratoOn = on;
    vibrato.gain.setTargetAtTime(on ? 8 : 0, now, on ? 0.3 : 0.03);
    swell.gain.setTargetAtTime(on ? 0.05 : 0, now, on ? 0.3 : 0.03);
  }

  return {
    get sounding() { return sounding; },
    play(midi, breath) {
      const now = ctx.currentTime;
      const attack = !sounding;
      const silent = attack && now - stoppedAt > 0.15;
      const set = (param, value, tc) => (silent ? param.setValueAtTime(value, now) : param.setTargetAtTime(value, now, tc));

      set(rate.offset, rateFor(midi), 0.008);
      const weights = neighbourWeights(midi, zones);
      zoneLayers.forEach((layers, z) => layers.forEach((g) => set(g.gain, weights[z], 0.018)));
      set(loudness.gain, dbToGain(breathDb(breath)), 0.022);

      if (attack) {
        sounding = true;
        stillSince = lastTime = now;
        stillMidi = lastMidi = midi;
        speed = 0;
        // Golpe de língua curto: começa na camada suave e um pouco abaixo da
        // nota, e abre em 40 a 70 ms (mais depressa com mais sopro).
        const bloom = 0.068 - 0.026 * breath;
        attackEnd = now + bloom;
        hold(bend.offset, now);
        if (silent) bend.offset.setValueAtTime(-25 - 10 * Math.random(), now);
        bend.offset.linearRampToValueAtTime(0, attackEnd);
        const peak = dynamicWeights(Math.min(1, breath * 1.1 + 0.04));
        const target = dynamicWeights(breath);
        buses.forEach((bus, i) => {
          hold(bus.gain, now);
          if (silent) bus.gain.setValueAtTime(i === 0 ? 1 : 0, now);
          bus.gain.linearRampToValueAtTime(peak[i], attackEnd);
          bus.gain.setTargetAtTime(target[i], attackEnd, 0.05);
        });
        hold(tone.frequency, now);
        tone.frequency.setTargetAtTime(18000, now, 0.005);
        hold(envelope.gain, now);
        envelope.gain.linearRampToValueAtTime(0.9, now + 0.016);
        envelope.gain.linearRampToValueAtTime(1.14, attackEnd);
        envelope.gain.setTargetAtTime(1, attackEnd, 0.06);
      } else if (now >= attackEnd) {
        dynamicWeights(breath).forEach((w, i) => buses[i].gain.setTargetAtTime(w, now, 0.022));
      }

      // Vara depressa: o volume baixa um pouco (até 1,8 dB).
      if (now - lastTime >= 0.01) {
        const dt = now - lastTime;
        speed += (Math.abs(midi - lastMidi) / dt - speed) * Math.min(1, dt / 0.08);
        lastMidi = midi;
        lastTime = now;
        dip.gain.setTargetAtTime(dbToGain(-1.8 * clamp((speed - 5) / 15)), now, 0.04);
      }

      // Vibrato só depois de a nota ficar parada.
      if (Math.abs(midi - stillMidi) > 0.2) { stillMidi = midi; stillSince = now; }
      setVibrato(now - stillSince > 0.6, now);
    },
    stop() {
      if (!sounding) return;
      sounding = false;
      const now = ctx.currentTime;
      stoppedAt = now;
      setVibrato(false, now);
      // Primeiro perde o brilho, depois o volume (~90 ms no total).
      hold(tone.frequency, now);
      tone.frequency.setTargetAtTime(midiToFreq(lastMidi) * 2.5, now, 0.016);
      buses.forEach((bus, i) => {
        hold(bus.gain, now);
        bus.gain.setTargetAtTime(i === 0 ? 1 : 0, now, 0.022);
      });
      hold(envelope.gain, now);
      envelope.gain.setTargetAtTime(0, now + 0.018, 0.018);
    },
  };
}

// ---------- Voz de reserva (osciladores) ----------

const MELLOW = [1, 0.6, 0.36, 0.2, 0.11, 0.06, 0.03];
const BRASSY = [0.6, 0.9, 1, 0.9, 0.78, 0.64, 0.52, 0.4, 0.26, 0.18, 0.12, 0.08, 0.05];

function createOscVoice(ctx, out) {
  const wave = (harmonics) => {
    const real = new Float32Array(harmonics.length + 1);
    const imag = new Float32Array(harmonics.length + 1);
    harmonics.forEach((a, i) => { imag[i + 1] = a; });
    return ctx.createPeriodicWave(real, imag);
  };

  // Saturação suave.
  const shaper = ctx.createWaveShaper();
  const curve = new Float32Array(1024);
  for (let i = 0; i < curve.length; i++) {
    const x = (i / (curve.length - 1)) * 2 - 1;
    curve[i] = Math.tanh(1.8 * x) / Math.tanh(1.8);
  }
  shaper.curve = curve;

  const lowpass = makeFilter(ctx, 'lowpass', 900, 0.9);
  const formant = makeFilter(ctx, 'peaking', 600, 1.4, 5);
  const envelope = makeGain(ctx, 0);
  const loudness = makeGain(ctx, 0.1);
  const drive = makeGain(ctx, 0.8);
  drive.connect(shaper).connect(lowpass).connect(formant).connect(envelope)
    .connect(loudness).connect(makeGain(ctx, 0.3)).connect(out);

  const oscillator = (harmonics, detune) => {
    const osc = ctx.createOscillator();
    osc.setPeriodicWave(wave(harmonics));
    osc.detune.value = detune;
    const g = makeGain(ctx, 0.2);
    osc.connect(g).connect(drive);
    osc.start();
    return { osc, g };
  };
  const mellow = oscillator(MELLOW, 0);
  const brassy = oscillator(BRASSY, 0);
  const chorus = oscillator(BRASSY, 6);
  const oscs = [mellow.osc, brassy.osc, chorus.osc];

  let sounding = false;
  const cutoff = (freq, vol) => clamp(freq * (2.2 + 9 * vol * vol) + 250, 300, 9000);

  return {
    get sounding() { return sounding; },
    play(midi, vol) {
      const now = ctx.currentTime;
      const freq = midiToFreq(midi);
      if (!sounding) {
        sounding = true;
        oscs.forEach((o) => { hold(o.frequency, now); o.frequency.setTargetAtTime(freq, now, 0.003); });
        hold(envelope.gain, now);
        envelope.gain.linearRampToValueAtTime(1, now + 0.035);
      } else {
        oscs.forEach((o) => o.frequency.setTargetAtTime(freq, now, 0.012));
      }
      lowpass.frequency.setTargetAtTime(cutoff(freq, vol), now, 0.04);
      mellow.g.gain.setTargetAtTime(0.75 * (1 - 0.8 * vol), now, 0.03);
      brassy.g.gain.setTargetAtTime(0.1 + 0.55 * vol, now, 0.03);
      chorus.g.gain.setTargetAtTime(0.08 + 0.2 * vol, now, 0.03);
      loudness.gain.setTargetAtTime(dbToGain(breathDb(vol)), now, 0.022);
    },
    stop() {
      if (!sounding) return;
      sounding = false;
      const now = ctx.currentTime;
      hold(envelope.gain, now);
      envelope.gain.setTargetAtTime(0, now, 0.022);
    },
  };
}

// ---------- Motor ----------

// context e wet (quantidade de sala): para os testes com OfflineAudioContext.
export function createTrombone({ context, wet = 0.16 } = {}) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!context && !Ctx) return null;
  const ctx = context || new Ctx({ latencyHint: 'interactive' });

  const bus = makeGain(ctx, 1.25);
  const reverb = ctx.createConvolver();
  reverb.normalize = false;
  reverb.buffer = hallImpulse(ctx);
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -5;
  limiter.knee.value = 3;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.15;
  bus.connect(limiter);
  bus.connect(reverb).connect(makeGain(ctx, wet)).connect(limiter);
  limiter.connect(ctx.destination);

  const fallback = createOscVoice(ctx, bus);
  let sampled = null;
  let loading = null;
  let voice = fallback;

  return {
    ctx,
    get sounding() { return voice.sounding; },
    get voiceName() { return voice === sampled ? 'banco' : 'osciladores'; },
    get bankReady() { return !!sampled; },
    resume() {
      return ctx.state === 'running' ? Promise.resolve() : ctx.resume().catch(() => {});
    },
    // Carrega o banco uma vez. Devolve false se falhar (fica a voz de reserva).
    loadBank(onProgress) {
      if (sampled) { onProgress?.(1); return Promise.resolve(true); }
      loading ||= fetchBank((p) => loading?.listener?.(p))
        .then((bank) => { sampled = createBankVoice(ctx, bus, bank); return true; })
        .catch((error) => { console.warn('Sem banco de sons, a usar osciladores', error); loading = null; return false; });
      if (onProgress) loading.listener = onProgress;
      return loading;
    },
    // Começa ou continua a nota. Mexer a vara nunca volta a atacar.
    play(midi, breath) {
      // Só muda para o banco entre notas.
      if (!voice.sounding) voice = sampled || fallback;
      voice.play(midi, breath);
    },
    stop() { voice.stop(); },
    // Estalido suave quando um passo da calibração fica feito.
    tick() {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = makeGain(ctx, 0);
      osc.frequency.value = 880;
      g.gain.setValueAtTime(0, now);
      g.gain.linearRampToValueAtTime(0.14, now + 0.008);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      osc.connect(g).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.16);
    },
  };
}
