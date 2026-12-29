#!/usr/bin/env python3
"""Constrói o banco de ciclos do trombone a partir das gravações VSCO 2 CE (CC0).

Uso: python3 tools/build_samples.py <pasta OldTrombone/Sustain>

Escreve samples/trombone.bin (int16) e samples/trombone.json.
Cada ciclo (loop) tem um número inteiro de períodos de exatamente 256 amostras e
todos partilham as mesmas fases médias por harmónico, para se poderem misturar
sem batimentos nem cancelamentos.
"""
import glob
import json
import os
import sys

import numpy as np
from scipy.io import wavfile
from scipy.ndimage import map_coordinates, uniform_filter1d
from scipy.signal import firwin, fftconvolve, hilbert, resample_poly

SPP = 256                  # amostras por período
LOOP_SECONDS = 2.0
XFADE_SECONDS = 0.25
TARGET_RMS = 0.12
CHANNEL = 1                # um só canal: somar os dois criaria filtro em pente
TOP_HZ = 466.2             # nota mais aguda que a página toca (Si♭4)
BAND_LIMIT = 18000.0

# (nome no ficheiro, MIDI real). Os nomes do VSCO estão uma oitava abaixo.
ZONES = [('A#1', 46), ('D2', 50), ('F2', 53), ('A#2', 58), ('D3', 62), ('G3', 67)]
# intensidade do banco -> camadas de origem, por ordem de preferência (penalização)
DYNAMICS = {'soft': {'v2': 0.0, 'v3': 0.6, 'v1': 0.8}, 'mid': {'v4': 0.0}, 'loud': {'v5': 0.0}}


def midi_hz(m):
    return 440.0 * 2 ** ((m - 69) / 12)


def load(path):
    sr, x = wavfile.read(path)
    if x.dtype.kind == 'i':
        x = x.astype(np.float64) / np.iinfo(x.dtype).max
    x = x.astype(np.float64)
    return sr, (x[:, CHANNEL] if x.ndim > 1 else x)


def measure_f0(x, sr, nominal):
    """Autocorrelação à volta da nota nominal, com interpolação parabólica."""
    seg = x[:sr] - x[:sr].mean()
    spec = np.fft.rfft(seg, 4 * len(seg))
    ac = np.fft.irfft(np.abs(spec) ** 2)
    lo, hi = int(sr / (nominal * 1.06)), int(np.ceil(sr / (nominal * 0.94)))
    i = lo + int(np.argmax(ac[lo:hi + 1]))
    a, b, c = ac[i - 1], ac[i], ac[i + 1]
    return sr / (i + 0.5 * (a - c) / (a - 2 * b + c))


def steady_region(x, sr):
    """Sem o ataque nem a queda."""
    env = np.sqrt(np.maximum(uniform_filter1d(x ** 2, int(0.05 * sr)), 0))
    ref = np.percentile(env[env > env.max() * 0.1], 70)
    loud = np.where(env > 0.7 * ref)[0]
    return loud[0] + int(0.3 * sr), loud[-1] - int(0.12 * sr)


def analyse(path, nominal):
    sr, x = load(path)
    a, b = steady_region(x, sr)
    if b - a < 1.2 * sr:
        return None
    seg = x[a:b]
    f0 = measure_f0(seg, sr, nominal)
    hop = int(0.1 * sr)
    levels = [10 * np.log10(np.mean(seg[i:i + hop] ** 2) + 1e-20) for i in range(0, len(seg) - hop, hop)]
    pitches = [1200 * np.log2(measure_f0(x[a + i:a + i + 3 * hop], sr, f0) / f0)
               for i in range(0, len(seg) - 3 * hop, hop)]
    short = max(0.0, LOOP_SECONDS + XFADE_SECONDS - (b - a) / sr)
    score = np.std(np.diff(levels)) + np.std(levels) * 0.3 + np.std(pitches) / 6 + short
    return {'path': path, 'sr': sr, 'x': x, 'a': a, 'b': b, 'f0': f0, 'score': score}


def lowpass(x, sr, cutoff):
    if cutoff >= sr * 0.47:
        return x
    return fftconvolve(x, firwin(1023, cutoff, fs=sr), mode='same')


def phase_track(x, sr, f0):
    """Fase instantânea da fundamental, medida no harmónico (1 a 6) mais forte."""
    n = len(x)
    spec = np.fft.rfft(x)
    freqs = np.fft.rfftfreq(n, 1 / sr)
    energy = [np.sum(np.abs(spec[(freqs > (h - 0.2) * f0) & (freqs < (h + 0.2) * f0)]) ** 2) for h in range(1, 7)]
    h = 1 + int(np.argmax(energy))
    # passa-banda sem atraso, com flancos suaves, à volta desse harmónico
    dist = np.abs(freqs - h * f0) / f0
    window = np.where(dist < 0.2, 1.0, np.where(dist < 0.45, 0.5 + 0.5 * np.cos(np.pi * (dist - 0.2) / 0.25), 0.0))
    narrow = np.fft.irfft(spec * window, n)
    return np.unwrap(np.angle(hilbert(narrow))) / h


def make_loop(take, kmax):
    sr, x, f0 = take['sr'], take['x'], take['f0']
    pad = int(0.1 * sr)
    a, b = take['a'] - pad, take['b'] + pad
    raw = x[a:b]
    phase = phase_track(raw, sr, f0)
    filtered = lowpass(raw, sr, min(kmax * f0 * 1.02, sr * 0.45))
    over = 8
    fine = resample_poly(filtered, over, 1)

    cycles = (phase - phase[pad]) / (2 * np.pi)
    cycles = np.maximum.accumulate(cycles)
    available = int(cycles[len(raw) - pad] // 1)
    x_periods = int(round(XFADE_SECONDS * f0))
    periods = min(int(round(LOOP_SECONDS * f0)), available - x_periods)
    total = (periods + x_periods) * SPP
    times = np.interp(np.arange(total) / SPP, cycles, np.arange(len(raw)))
    seg = map_coordinates(fine, [times * over], order=3, mode='nearest')

    # Só a deriva lenta de volume (mais de 0,4 s) é aplanada.
    slow = np.sqrt(np.maximum(uniform_filter1d(seg ** 2, int(0.4 * f0) * SPP, mode="reflect"), 1e-20))
    seg *= np.mean(slow) / slow

    n, nx = periods * SPP, x_periods * SPP
    loop = seg[:n].copy()
    fade = np.linspace(0, 1, nx, endpoint=False)
    fade = fade * fade * (3 - 2 * fade)
    loop[:nx] = seg[:nx] * fade + seg[n:n + nx] * (1 - fade)
    return loop, periods


def align(loop, periods, f0, kmax, reference):
    """Põe todos os harmónicos com a mesma fase média da referência.

    Cada banda (k +- 0,5) é vista como um envelope complexo. A deriva lenta da
    fase (mais de 0,4 s) é substituída pela fase de referência; o tremor rápido
    e as variações de amplitude ficam.
    """
    spec = np.fft.rfft(loop)
    out = np.zeros_like(spec)
    half = periods // 2
    window = max(3, int(round(0.4 * f0)))
    for k in range(1, kmax + 1):
        lo, hi = k * periods - half, k * periods - half + periods
        if hi >= len(spec):
            break
        envelope = np.fft.ifft(np.fft.ifftshift(spec[lo:hi]))
        if k not in reference:
            reference[k] = np.angle(spec[k * periods])
        slow = uniform_filter1d(envelope.real, window, mode='wrap') + 1j * uniform_filter1d(envelope.imag, window, mode='wrap')
        envelope *= np.exp(1j * (reference[k] - np.angle(slow)))
        out[lo:hi] = np.fft.fftshift(np.fft.fft(envelope))
    return np.fft.irfft(out, len(loop))


def main():
    source = sys.argv[1]
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    chosen = []
    for z, (name, midi) in enumerate(ZONES):
        nominal = midi_hz(midi)
        top = midi_hz(ZONES[z + 1][1]) if z + 1 < len(ZONES) else TOP_HZ
        kmax = min(SPP // 2 - 8, int(BAND_LIMIT / top))
        for dyn, layers in DYNAMICS.items():
            takes = []
            for layer, penalty in layers.items():
                for path in sorted(glob.glob(os.path.join(source, f'Trombone_Sustain_{glob.escape(name)}_{layer}_*.wav'))):
                    take = analyse(path, nominal)
                    if take and abs(1200 * np.log2(take['f0'] / nominal)) < 80:
                        take['score'] += penalty
                        takes.append(take)
            if not takes:
                print(f'{name} {dyn}: sem gravação (a mistura das outras cobre)')
                continue
            best = min(takes, key=lambda t: t['score'])
            chosen.append((midi, dyn, kmax, best))

    # A referência de fases vem primeiro das zonas graves, que têm mais harmónicos.
    reference, layers, chunks, offset = {}, [], [], 0
    for midi, dyn, kmax, take in chosen:
        loop, periods = make_loop(take, kmax)
        loop = align(loop, periods, take['f0'], kmax, reference)
        rms = np.sqrt(np.mean(loop ** 2))
        loop *= TARGET_RMS / rms
        peak = np.max(np.abs(loop))
        assert peak < 0.99, f'pico {peak:.2f} em {take["path"]}'
        data = np.round(loop * 32767).astype('<i2')
        source_db = 10 * np.log10(np.mean(take['x'][take['a']:take['b']] ** 2))
        layers.append({
            'midi': midi, 'f0': round(take['f0'], 3), 'dyn': dyn, 'offset': offset, 'length': len(data),
            'periods': periods, 'harmonics': kmax, 'loudnessDb': round(float(source_db), 2),
            'source': os.path.basename(take['path']),
            'steady': [round(take['a'] / take['sr'], 3), round(take['b'] / take['sr'], 3)],
        })
        print(f"{midi} {dyn:4s} {os.path.basename(take['path']):34s} f0={take['f0']:7.2f} loop={periods / take['f0']:.2f}s "
              f"K={kmax} pico={peak:.2f} nota={take['score']:.2f}")
        chunks.append(data)
        offset += len(data)

    os.makedirs(os.path.join(here, 'samples'), exist_ok=True)
    np.concatenate(chunks).tofile(os.path.join(here, 'samples', 'trombone.bin'))
    manifest = {'samplesPerPeriod': SPP, 'channel': CHANNEL, 'bytes': offset * 2,
                'credit': 'VSCO 2 Community Edition, Versilian Studios, CC0', 'layers': layers}
    with open(os.path.join(here, 'samples', 'trombone.json'), 'w') as f:
        json.dump(manifest, f, indent=1)
    print(f'{len(layers)} camadas, {offset * 2 / 1e6:.2f} MB')


if __name__ == '__main__':
    main()
