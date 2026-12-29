"""Gera som com OfflineAudioContext num Chrome real e compara-o com as gravações.

Uso: python3 test/audio_test.py <pasta OldTrombone/Sustain> [pasta de saída]
"""
import base64, functools, http.server, json, os, sys, threading
import numpy as np
from scipy.io import wavfile
from scipy.ndimage import median_filter, uniform_filter1d
from scipy.signal import butter, hilbert, sosfiltfilt
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOURCE = sys.argv[1]
OUT = sys.argv[2] if len(sys.argv) > 2 else '/tmp/trb'
os.makedirs(OUT, exist_ok=True)
SR = 48000
manifest = json.load(open(os.path.join(ROOT, 'samples/trombone.json')))
hz = lambda m: 440 * 2 ** ((m - 69) / 12)


class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript'}
    def log_message(self, *a): pass


server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=server.serve_forever, daemon=True).start()

# events: [[t0, t1, midi0, midi1, breath0, breath1], ...]; chama play() 60 vezes por segundo.
RENDER = """async ({events, seconds, wet, sr}) => {
  const { createTrombone } = await import('./audio.js');
  const ctx = new OfflineAudioContext(2, Math.ceil(seconds * sr), sr);
  const engine = createTrombone({ context: ctx, wet });
  if (!await engine.loadBank()) throw new Error('sem banco');
  const step = 1 / 60;
  for (let i = 1; i * step < seconds - 0.01; i++) {
    const t = i * step;
    ctx.suspend(t).then(() => {
      const e = events.find((ev) => t >= ev[0] && t < ev[1]);
      if (e) {
        const f = (t - e[0]) / (e[1] - e[0]);
        engine.play(e[2] + (e[3] - e[2]) * f, e[4] + (e[5] - e[4]) * f);
      } else engine.stop();
      ctx.resume();
    });
  }
  const buffer = await ctx.startRendering();
  const out = new Float32Array(buffer.length * 2);
  for (let c = 0; c < 2; c++) out.set(buffer.getChannelData(c), c * buffer.length);
  const bytes = new Uint8Array(out.buffer);
  let text = '';
  for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(text);
}"""


def render(page, name, events, wet=0.16):
    seconds = max(e[1] for e in events) + 0.6
    raw = base64.b64decode(page.evaluate(RENDER, {'events': events, 'seconds': seconds, 'wet': wet, 'sr': SR}))
    x = np.frombuffer(raw, '<f4').reshape(2, -1).T.astype(np.float64)
    wavfile.write(os.path.join(OUT, name + '.wav'), SR, x.astype(np.float32))
    return x


def seg(x, a, b, sr=SR):
    return x[int(a * sr):int(b * sr)]


def harmonics(x, sr, f0, count=15):
    w = np.hanning(len(x))
    n = 1 << 18
    spec = np.abs(np.fft.rfft(x * w, n)) ** 2
    step = sr / n
    return np.array([10 * np.log10(spec[int((k - 0.3) * f0 / step):int((k + 0.3) * f0 / step)].sum() + 1e-30)
                     for k in range(1, count + 1)])


def pitch(x, a, b, f0):
    """Frequência média (cents face a f0) pela fase do harmónico mais forte."""
    part = seg(x, a - 0.05, b + 0.05)
    h = 1 + int(np.argmax(harmonics(part, SR, f0, 5)))
    sos = butter(4, [(h - 0.3) * f0, (h + 0.3) * f0], 'bandpass', fs=SR, output='sos')
    phase = np.unwrap(np.angle(hilbert(sosfiltfilt(sos, part))))
    i, j = int(0.05 * SR), len(part) - int(0.05 * SR)
    slope = np.polyfit(np.arange(i, j) / SR, phase[i:j], 1)[0]
    return 1200 * np.log2(slope / (2 * np.pi * h) / f0)


def level(x, window):
    return 10 * np.log10(uniform_filter1d(x ** 2, int(window * SR))[::480] + 1e-20)  # a cada 10 ms


def clicks(x):
    """Saltos isolados: resíduo de predição linear muito acima do que há à volta."""
    worst, found, n, order = 0.0, [], 960, 40
    for start in range(order, len(x) - n, n):
        block = x[start - order:start + n]
        if np.sqrt(np.mean(block ** 2)) < 1e-4:
            continue
        a, b = max(order, start - 4 * n), min(len(x), start + 5 * n)
        past = np.stack([x[a - k:b - k] for k in range(1, order + 1)], axis=1)
        coef = np.linalg.lstsq(past, x[a:b], rcond=1e-9)[0]
        residual = np.abs(x[a:b] - past @ coef)
        inside = residual[start - a:start - a + n]
        around = np.percentile(residual, 99.5)
        ratio = inside.max() / (around + 1e-4)
        worst = max(worst, ratio)
        if ratio > 4:
            found.append(round((start + int(np.argmax(inside))) / SR, 3))
    return worst, found


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    page = browser.new_page()
    errors = []
    page.on('console', lambda m: errors.append(m.text) if m.type in ('error', 'warning') else None)
    page.goto(f'http://127.0.0.1:{server.server_port}/index.html')

    # Notas sustentadas: p, mf e f em várias alturas, incluindo entre zonas.
    pitches = [46, 48, 50, 53, 55.5, 58, 62, 64, 67, 70]
    dynamics = {'p': 0.2, 'mf': 0.6, 'f': 1.0}
    notes, events = [], []
    t = 0.3
    for m in pitches:
        for name, breath in dynamics.items():
            notes.append((t, m, name))
            events.append([t, t + 1.6, m, m, breath, breath])
            t += 2.0
    sustained = render(page, 'sustentadas', events)
    others = {
        'gliss_1oitava': [[0.3, 6.3, 58, 46, 0.6, 0.6]],
        'gliss_2oitavas': [[0.3, 8.3, 70, 46, 0.6, 0.6]],
        'crescendo': [[0.3, 6.3, 58, 58, 0.07, 1.0]],
        'ataques': [[0.3 + i * 0.4, 0.55 + i * 0.4, 53, 53, b, b] for i, b in enumerate([0.3, 0.6, 1.0] * 3)],
        'longa_grave': [[0.3, 7.3, 46, 46, 1.0, 1.0]],
        'longa_aguda': [[0.3, 7.3, 67, 67, 0.6, 0.6]],
        'vara_rapida': [[0.3 + i * 0.25, 0.55 + i * 0.25, a, b, 0.8, 0.8]
                        for i, (a, b) in enumerate([(58, 46), (46, 58)] * 6)],
    }
    wet = {k: render(page, k, v) for k, v in others.items()}
    dry = {k: render(page, k + '_seco', others[k], wet=0) for k in ('gliss_1oitava', 'gliss_2oitavas', 'crescendo')}
    browser.close()
server.shutdown()

everything = {'sustentadas': sustained, **wet}
failures = []

# 1. Picos.
peak = {k: np.abs(v).max() for k, v in everything.items()}
print('pico máximo: %.3f (%s)' % max((v, k) for k, v in peak.items()))
if max(peak.values()) >= 0.99:
    failures.append('clipping')

# 2. Afinação (antes do vibrato, e média com vibrato).
before, with_vibrato = [], []
for t0, m, name in notes:
    mono = sustained[:, 0]
    before.append(pitch(mono, t0 + 0.18, t0 + 0.58, hz(m)))
    with_vibrato.append(pitch(mono, t0 + 0.9, t0 + 1.5, hz(m)))
print('afinação (cents): sem vibrato pior %.2f, média |%.2f|; com vibrato (média da janela) pior %.2f'
      % (max(before, key=abs), np.mean(np.abs(before)), max(with_vibrato, key=abs)))
if max(map(abs, before)) > 3:
    failures.append('afinação')

# 3. Envelope de harmónicos face à gravação de origem.
slot = {'p': 'soft', 'mf': 'mid', 'f': 'loud'}
table = {}
for layer in manifest['layers']:
    sr, x = wavfile.read(os.path.join(SOURCE, layer['source']))
    x = x[:, manifest['channel']].astype(np.float64)
    source = seg(x, *layer['steady'], sr=sr)
    name = next(k for k, v in slot.items() if v == layer['dyn'])
    t0 = next(t for t, m, n in notes if m == layer['midi'] and n == name)
    a = harmonics(source, sr, layer['f0'])
    b = harmonics(seg(sustained[:, 0], t0 + 0.2, t0 + 1.55), SR, hz(layer['midi']))
    audible = a > a.max() - 40
    diff = (b - a)[audible]
    diff -= diff.mean()  # o volume geral é decidido pelo sopro
    table.setdefault(name, []).append((np.mean(np.abs(diff)), np.max(np.abs(diff)), layer['midi']))
for name, rows in table.items():
    print('harmónicos 1-15 vs gravação, %-2s: média %.2f dB, pior harmónico %.1f dB (MIDI %d)'
          % (name, np.mean([r[0] for r in rows]), max(r[1] for r in rows), max(rows, key=lambda r: r[1])[2]))

# Níveis médios por dinâmica.
for name in dynamics:
    values = [10 * np.log10(np.mean(seg(sustained[:, 0], t + 0.3, t + 1.5) ** 2)) for t, m, n in notes if n == name]
    print('nível %-2s: %.1f dBFS (de %.1f a %.1f entre alturas)' % (name, np.mean(values), min(values), max(values)))

# 4. Buracos de volume no glissando e no crescendo.
for k in ('gliss_1oitava', 'gliss_2oitavas'):
    end = others[k][0][1]
    for label, x in (('seco', dry[k]), ('com sala', wet[k])):
        env = level(seg(x[:, 0], 0.55, end - 0.05), 0.08)
        dip = (env - median_filter(env, 81, mode='reflect')).min()
        print('%s %s: maior buraco face à tendência de 0,8 s: %.2f dB' % (k, label, dip))
        if label == 'seco' and dip < -1.5:
            failures.append(k)
for label, x in (('seco', dry['crescendo']), ('com sala', wet['crescendo'])):
    env = level(seg(x[:, 0], 0.55, 6.25), 0.15)
    drop = (env - np.maximum.accumulate(env)).min()
    print('crescendo %s: maior recuo %.2f dB; vai de %.1f a %.1f dBFS' % (label, drop, env[0], env[-1]))
    if label == 'seco' and drop < -1.5:
        failures.append('crescendo')

# 5. Estalidos (incluindo nas voltas dos ciclos, a cada 2 s).
probe = sustained[:int(3 * SR), 0].copy()
probe[int(1.2 * SR)] += 0.05
assert 1.2 in [round(t, 1) for t in clicks(probe)[1]], 'o detetor não apanha um estalido de teste'
for k, v in everything.items():
    worst, found = clicks(v[:, 0])
    print('estalidos em %-15s pior razão %.1f, encontrados %d %s' % (k, worst, len(found), found[:6]))
    if found:
        failures.append('estalidos ' + k)

print('consola:', errors)
print('FALHAS:', failures or 'nenhuma')
sys.exit(1 if failures or errors else 0)
