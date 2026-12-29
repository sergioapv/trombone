"""Deteção real: as duas mãos de hands.jpg, recortadas e a mexer, em frente a uma câmara falsa."""
import functools, http.server, os, subprocess, sys, tempfile, threading
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.environ.get('SHOTS', '/tmp/trb')
os.makedirs(SHOTS, exist_ok=True)
video = os.path.join(tempfile.mkdtemp(), 'hand.y4m')
subprocess.run(['ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x1a1c18:s=640x480:r=30:d=8',
    '-loop', '1', '-i', os.path.join(ROOT, 'test/hands.jpg'), '-filter_complex',
    "[1]split[p][q];[p]crop=310:200:0:585[a];[q]crop=320:200:180:285[b];"
    "[0][a]overlay=x='30+25*sin(2*PI*t/8)':y=250[c];[c][b]overlay=x='300+20*sin(2*PI*t/8)':y=30:shortest=1,format=yuv420p",
    '-t', '8', video], check=True)

class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm'}
    def log_message(self, *a): pass

server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=server.serve_forever, daemon=True).start()

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=[
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        f'--use-file-for-fake-video-capture={video}'])
    page = browser.new_page(viewport={'width': 1280, 'height': 800}, permissions=['camera'])
    errors, logs = [], []
    page.on('console', lambda m: (errors if m.type == 'error' else logs).append(m.text))
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'http://127.0.0.1:{server.server_port}/index.html')
    page.click('#btnCamera')
    page.wait_for_function('__trombone.state.detections > 3', timeout=90000)
    page.click('#btnSkip')  # fora da calibração as duas mãos têm papel
    samples = []
    for i in range(45):
        page.wait_for_timeout(200)
        samples.append(page.evaluate('(() => { const s = __trombone.state, h = s.slide; return h && {x:h.x, y:h.y, r:h.ratio, b:s.breathHand && {x:s.breathHand.x, y:s.breathHand.y, l:s.breathHand.label}, l:h.label, n:s.detections, t:performance.now()/1000}; })()'))
        if i == 8: page.screenshot(path=f'{SHOTS}/track.png')
    xs = [s['x'] for s in samples if s]
    rs = [s['r'] for s in samples if s]
    fps = (samples[-1]['n'] - samples[0]['n']) / (samples[-1]['t'] - samples[0]['t'])
    two = [s for s in samples if s and s['b']]
    print('amostras com as duas mãos: %d de %d' % (len(two), len(samples)))
    if two:
        print('vara (direita) y %.2f, sopro (esquerda) y %.2f, rótulos %s / %s'
              % (two[-1]['y'], two[-1]['b']['y'], two[-1]['l'], two[-1]['b']['l']))
    print('delegate:', page.evaluate('__trombone.delegate'), ' deteções/s: %.1f' % fps)
    print('x: %.2f a %.2f   ratio: %.2f a %.2f' % (min(xs), max(xs), min(rs), max(rs)))
    print('avisos:', [l[:120] for l in logs if 'GPU' in l][:3])
    print('erros de consola:', errors)
    browser.close()

server.shutdown()
os.remove(video)
assert max(xs) - min(xs) > 0.05, 'a posição não se mexeu'
assert two, 'nunca vi as duas mãos'
sys.exit(1 if errors else 0)
