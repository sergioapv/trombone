#!/usr/bin/env python3
"""Verifica o banco: alinhamento de fases, costura do ciclo e misturas entre camadas."""
import json
import os

import numpy as np

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
manifest = json.load(open(os.path.join(root, 'samples', 'trombone.json')))
data = np.fromfile(os.path.join(root, 'samples', 'trombone.bin'), '<i2') / 32767
SPP = manifest['samplesPerPeriod']


def bands(layer, kmax):
    """Por harmónico: nível da banda (RMS) e forma de onda complexa num ciclo comum de 2 s."""
    x = data[layer['offset']:layer['offset'] + layer['length']]
    spec = np.fft.rfft(x) / len(x) * 2
    m = layer['periods']
    level, centre, share = [], [], []
    for k in range(1, kmax + 1):
        band = spec[k * m - m // 2: k * m - m // 2 + m]
        power = np.sum(np.abs(band) ** 2)
        level.append(np.sqrt(power))
        centre.append(spec[k * m])
        share.append(np.abs(spec[k * m]) ** 2 / power)
    return np.array(level), np.array(centre), np.array(share)


def mix_level(a, b, k, periods=2000):
    """Nível do harmónico k na soma 50/50, repetindo os dois ciclos lado a lado."""
    out = []
    for layer in (a, b):
        x = data[layer['offset']:layer['offset'] + layer['length']]
        spec = np.fft.rfft(x)
        m = layer['periods']
        band = np.zeros_like(spec)
        band[k * m - m // 2: k * m - m // 2 + m] = spec[k * m - m // 2: k * m - m // 2 + m]
        out.append(np.resize(np.fft.irfft(band, len(x)), periods * SPP))
    rms = lambda s: np.sqrt(np.mean(s ** 2))
    return rms(out[0]), rms(out[1]), rms(0.5 * (out[0] + out[1]))


seam, errors = [], []
for layer in manifest['layers']:
    x = data[layer['offset']:layer['offset'] + layer['length']]
    steps = np.abs(np.diff(x))
    seam.append(abs(x[0] - x[-1]) / np.percentile(steps, 99.9))
    assert layer['length'] % SPP == 0 and layer['length'] == layer['periods'] * SPP
print('costura: salto no ponto de volta / maior salto normal = %.2f (pior)' % max(seam))

by = {(l['midi'], l['dyn']): l for l in manifest['layers']}
zones = sorted({l['midi'] for l in manifest['layers']})
pairs = []
for i, z in enumerate(zones):
    dyns = [d for d in ('soft', 'mid', 'loud') if (z, d) in by]
    pairs += [(by[z, a], by[z, b]) for a, b in zip(dyns, dyns[1:])]
    if i + 1 < len(zones):
        pairs += [(by[z, d], by[zones[i + 1], d]) for d in dyns if (zones[i + 1], d) in by]

worst, dips = 0, []
for a, b in pairs:
    la, lb = bands(a, 15)[0], bands(b, 15)[0]
    for k in range(1, 16):
        # harmónicos a mais de 40 dB abaixo do mais forte não se ouvem
        if max(la[k - 1] / la.max(), lb[k - 1] / lb.max()) < 0.01:
            continue
        ra, rb, mid = mix_level(a, b, k)
        ideal = 0.5 * (ra + rb)  # soma totalmente coerente
        dip = 20 * np.log10(mid / ideal)
        below = 20 * np.log10(mid / min(ra, rb))
        dips.append(dip)
        worst = min(worst, below)
print(f'{len(pairs)} pares, harmónicos audíveis (1-15) a meio da mistura:')
print('  face à soma totalmente coerente: média %.2f dB, pior %.2f dB' % (np.mean(dips), np.min(dips)))
print('  abaixo da camada mais fraca do par: pior %.2f dB' % worst)
for layer in manifest['layers']:
    _, _, share = bands(layer, 15)
    layer['share'] = np.median(share)
print('energia na fase média (mediana dos harmónicos 1-15): %.2f a %.2f'
      % (min(l['share'] for l in manifest['layers']), max(l['share'] for l in manifest['layers'])))
