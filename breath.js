// Microfone -> medidas de sopro (Web Audio). As contas estão em logic.js.
// O microfone liga só a um analisador, nunca à saída.
import { MIC_WINDOW, breathFeatures } from './logic.js';

export const MIC_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false, // apagava o sopro
  autoGainControl: false,
};

export function createBreathMeter(ctx, stream) {
  const source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
  const analyser = ctx.createAnalyser();
  analyser.fftSize = MIC_WINDOW;
  source.connect(analyser);
  const samples = new Float32Array(MIC_WINDOW);
  return {
    read() {
      analyser.getFloatTimeDomainData(samples);
      return breathFeatures(samples, ctx.sampleRate);
    },
    stop() { source.disconnect(); },
  };
}

// No iOS, deixa tocar pelo altifalante enquanto se ouve o microfone.
// Devolve a função que repõe o que estava.
export function playAndRecord() {
  const session = navigator.audioSession;
  if (!session) return () => {};
  const before = session.type;
  try { session.type = 'play-and-record'; } catch { /* não suportado */ }
  return () => { try { session.type = before; } catch { /* idem */ } };
}
