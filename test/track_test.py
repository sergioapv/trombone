"""Deteção real: uma mão recortada de hands.jpg a passar em frente a uma câmara falsa."""
import functools, http.server, os, subprocess, sys, tempfile, threading
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.environ.get('SHOTS', '/tmp/trb')
os.makedirs(SHOTS, exist_ok=True)
video = os.path.join(tempfile.mkdtemp(), 'hand.y4m')
subprocess.run(['ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x1a1c18:s=640x480:r=30:d=8',
    '-loop', '1', '-i', os.path.join(ROOT, 'test/hands.jpg'), '-filter_complex',
    "[1]crop=360:230:0:570[h];[0][h]overlay=x='140+130*sin(2*PI*t/8)':y=130:shortest=1,format=yuv420p",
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
    samples = []
    for i in range(45):
        page.wait_for_timeout(200)
        samples.append(page.evaluate('(() => { const s = __trombone.state, h = s.hand; return h && {x:h.x, y:h.y, r:h.ratio, n:s.detections, t:performance.now()/1000}; })()'))
        if i == 8: page.screenshot(path=f'{SHOTS}/track.png')
    xs = [s['x'] for s in samples if s]
    rs = [s['r'] for s in samples if s]
    fps = (samples[-1]['n'] - samples[0]['n']) / (samples[-1]['t'] - samples[0]['t'])
    print('delegate:', page.evaluate('__trombone.delegate'), ' deteções/s: %.1f' % fps)
    print('x: %.2f a %.2f   ratio: %.2f a %.2f' % (min(xs), max(xs), min(rs), max(rs)))
    print('avisos:', [l[:120] for l in logs if 'GPU' in l][:3])
    print('erros de consola:', errors)
    browser.close()

server.shutdown()
os.remove(video)
assert max(xs) - min(xs) > 0.2, 'a posição não se mexeu'
sys.exit(1 if errors else 0)
