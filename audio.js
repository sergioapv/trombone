// Trombone feito só com nós nativos da Web Audio API.
import { amplitude, midiToFreq, clamp } from './logic.js';

const MELLOW = [1, 0.6, 0.36, 0.2, 0.11, 0.06, 0.03];
const BRASSY = [0.6, 0.9, 1, 0.9, 0.78, 0.64, 0.52, 0.4, 0.26, 0.18, 0.12, 0.08, 0.05];
const ATTACK = 0.035;
const RELEASE_TC = 0.022; // ~80 ms até ficar inaudível

function wave(ctx, harmonics) {
  const real = new Float32Array(harmonics.length + 1);
  const imag = new Float32Array(harmonics.length + 1);
  harmonics.forEach((a, i) => { imag[i + 1] = a; });
  return ctx.createPeriodicWave(real, imag);
}

function noiseBuffer(ctx, seconds, decay = 0) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    data[i] = (Math.random() * 2 - 1) * (decay ? (1 - i / length) ** decay : 1);
  }
  return buffer;
}

export function createTrombone() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  const ctx = new Ctx({ latencyHint: 'interactive' });
  const gain = (value) => { const g = ctx.createGain(); g.gain.value = value; return g; };
  const filter = (type, frequency, Q, dB = 0) => {
    const f = ctx.createBiquadFilter();
    f.type = type; f.frequency.value = frequency; f.Q.value = Q; f.gain.value = dB;
    return f;
  };

  // Saturação suave.
  const shaper = ctx.createWaveShaper();
  const curve = new Float32Array(1024);
  for (let i = 0; i < curve.length; i++) {
    const x = (i / (curve.length - 1)) * 2 - 1;
    curve[i] = Math.tanh(1.8 * x) / Math.tanh(1.8);
  }
  shaper.curve = curve;

  const lowpass = filter('lowpass', 900, 0.9);
  const formant = filter('peaking', 600, 1.4, 5);
  const envelope = gain(0);
  const loudness = gain(0.1);
  const master = gain(0.55);

  const reverb = ctx.createConvolver();
  reverb.buffer = noiseBuffer(ctx, 1.1, 3);
  const wet = gain(0.16);

  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -10;
  limiter.knee.value = 6;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.12;

  const drive = gain(0.8);
  drive.connect(shaper).connect(lowpass).connect(formant).connect(envelope)
    .connect(loudness).connect(master);
  master.connect(limiter);
  master.connect(reverb).connect(wet).connect(limiter);
  limiter.connect(ctx.destination);

  // Dois timbres (suave e metálico) e um segundo oscilador ligeiramente desafinado.
  const oscillator = (periodic, detune, level) => {
    const osc = ctx.createOscillator();
    osc.setPeriodicWave(periodic);
    osc.detune.value = detune;
    const g = gain(level);
    osc.connect(g).connect(drive);
    osc.start();
    return { osc, g };
  };
  const mellowWave = wave(ctx, MELLOW);
  const brassyWave = wave(ctx, BRASSY);
  const mellow = oscillator(mellowWave, 0, 0.6);
  const brassy = oscillator(brassyWave, 0, 0.2);
  const chorus = oscillator(brassyWave, 6, 0.18);
  const oscs = [mellow.osc, brassy.osc, chorus.osc];

  const lfo = ctx.createOscillator();
  lfo.frequency.value = 5;
  const vibrato = gain(0); // em cents
  lfo.connect(vibrato);
  oscs.forEach((o) => vibrato.connect(o.detune));
  lfo.start();

  const noise = ctx.createBufferSource();
  noise.buffer = noiseBuffer(ctx, 1);
  noise.loop = true;
  const breathBand = filter('bandpass', 1800, 0.8);
  const breath = gain(0);
  noise.connect(breathBand).connect(breath).connect(loudness);
  noise.start();

  let sounding = false;
  let attackAt = 0;
  let stillSince = 0;
  let stillMidi = 0;
  let vibratoOn = false;

  const cutoff = (freq, vol) => clamp(freq * (2.2 + 9 * vol * vol) + 250, 300, 9000);

  // Fixa o valor atual antes de programar uma rampa nova, para não haver estalidos.
  function hold(param, now) {
    const v = param.value;
    param.cancelScheduledValues(now);
    param.setValueAtTime(v, now);
  }

  function timbre(vol, now) {
    mellow.g.gain.setTargetAtTime(0.75 * (1 - 0.8 * vol), now, 0.03);
    brassy.g.gain.setTargetAtTime(0.1 + 0.55 * vol, now, 0.03);
    chorus.g.gain.setTargetAtTime(0.08 + 0.2 * vol, now, 0.03);
    loudness.gain.setTargetAtTime(amplitude(vol), now, 0.02);
  }

  return {
    ctx,
    get sounding() { return sounding; },
    resume() {
      return ctx.state === 'running' ? Promise.resolve() : ctx.resume().catch(() => {});
    },
    // Começa ou continua a nota. Mexer a vara nunca volta a atacar.
    play(midi, vol) {
      const now = ctx.currentTime;
      const freq = midiToFreq(midi);
      if (!sounding) {
        sounding = true;
        attackAt = now;
        stillSince = now;
        stillMidi = midi;
        const silent = envelope.gain.value < 0.02;
        oscs.forEach((o) => {
          hold(o.frequency, now);
          if (silent) o.frequency.setValueAtTime(freq, now);
          else o.frequency.setTargetAtTime(freq, now, 0.012);
        });
        hold(envelope.gain, now);
        envelope.gain.linearRampToValueAtTime(1, now + ATTACK);
        const target = cutoff(freq, vol);
        hold(lowpass.frequency, now);
        lowpass.frequency.linearRampToValueAtTime(freq * 1.6, now + 0.008);
        lowpass.frequency.linearRampToValueAtTime(Math.min(target * 1.45, 10000), now + 0.07);
        lowpass.frequency.setTargetAtTime(target, now + 0.07, 0.08);
        hold(breath.gain, now);
        breath.gain.linearRampToValueAtTime(0.07 + 0.08 * vol, now + 0.015);
        breath.gain.setTargetAtTime(0.008, now + 0.03, 0.04);
      } else {
        oscs.forEach((o) => o.frequency.setTargetAtTime(freq, now, 0.012));
        if (now - attackAt > 0.2) lowpass.frequency.setTargetAtTime(cutoff(freq, vol), now, 0.03);
      }
      timbre(vol, now);

      // Vibrato discreto só quando a nota está parada há algum tempo.
      if (Math.abs(midi - stillMidi) > 0.2) { stillMidi = midi; stillSince = now; }
      const still = now - stillSince > 0.45;
      if (still !== vibratoOn) {
        vibratoOn = still;
        vibrato.gain.setTargetAtTime(still ? 7 : 0, now, still ? 0.25 : 0.03);
      }
    },
    stop() {
      if (!sounding) return;
      sounding = false;
      vibratoOn = false;
      const now = ctx.currentTime;
      hold(envelope.gain, now);
      envelope.gain.setTargetAtTime(0, now, RELEASE_TC);
      hold(breath.gain, now);
      breath.gain.setTargetAtTime(0, now, RELEASE_TC);
      vibrato.gain.setTargetAtTime(0, now, 0.03);
    },
    // Estalido suave quando um passo da calibração fica feito.
    tick() {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = gain(0);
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
