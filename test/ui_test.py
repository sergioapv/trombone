"""Modo de toque e calibração com pontos sintéticos, num Chrome real."""
import functools, http.server, json, os, sys, threading
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.environ.get('SHOTS', '/tmp/trb')

class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm'}
    def log_message(self, *a): pass

server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=server.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{server.server_port}/index.html'
os.makedirs(SHOTS, exist_ok=True)

# Mão sintética: x/y em coordenadas já espelhadas, ratio = abertura dos dedos.
HAND = """window.hand = {x:0.5, y:0.5, r:1.0, on:true};
__trombone.inject(() => {
  const h = window.hand; if (!h.on) return {landmarks: [], worldLandmarks: []};
  const lm = Array.from({length:21}, () => ({x:1-h.x, y:h.y, z:0}));
  const w = lm.map(() => ({x:0, y:0, z:0}));
  w[9] = {x:0, y:0.1, z:0}; w[8] = {x:h.r*0.1, y:0, z:0};
  return {landmarks:[lm], worldLandmarks:[w]};
});"""

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=[
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=user-gesture-required'])
    errors = []

    def open_page(w, h, **kw):
        page = browser.new_page(viewport={'width': w, 'height': h}, **kw)
        page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(URL, wait_until='networkidle')
        return page

    ev = lambda page, js: page.evaluate(js)
    st = lambda page: page.evaluate('({s:__trombone.sounding, midi:__trombone.state.midi, vol:__trombone.state.vol, t:__trombone.state.t, a:__trombone.audioState, mode:__trombone.state.mode, note:document.getElementById("note").textContent})')

    for w, h, tag in [(390, 844, 'mobile'), (1280, 800, 'desktop'), (360, 640, 'small'), (844, 390, 'land')]:
        page = open_page(w, h)
        page.screenshot(path=f'{SHOTS}/{tag}-start.png')
        page.click('#btnTouch')
        page.wait_for_timeout(300)
        sh = page.evaluate('__trombone.state.H')
        page.mouse.move(w * 0.34, sh * 0.2); page.mouse.down(); page.wait_for_timeout(200)
        a = st(page); assert a['s'] and a['a'] == 'running', a
        assert a['note'] == 'Si♭' and abs(a['midi'] - 58) < 0.3, a
        page.mouse.move(w * 0.61, sh * 0.3, steps=10); page.wait_for_timeout(500)
        b = st(page); assert b['s'] and 50 < b['midi'] < 54, b
        page.screenshot(path=f'{SHOTS}/{tag}-play.png')
        page.mouse.move(w * 0.95, sh * 0.85, steps=10); page.wait_for_timeout(300)
        c = st(page); assert abs(c['midi'] - 46) < 0.3 and c['vol'] < 0.05, c
        page.mouse.up(); page.wait_for_timeout(200)
        assert not st(page)['s']
        assert ev(page, 'document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth')
        sizes = ev(page, '[...document.querySelectorAll("#controls button:not([hidden]), #controls select, .toggle")].map(e=>e.getBoundingClientRect().height)')
        assert min(sizes) >= 44, sizes
        if tag == 'desktop':
            page.keyboard.down('Space'); page.wait_for_timeout(300); k0 = st(page); assert k0['s']
            page.keyboard.press('ArrowLeft' if k0['t'] > 0.5 else 'ArrowRight'); page.wait_for_timeout(300); k1 = st(page)
            assert round(abs(k1['midi'] - k0['midi'])) == 1, (k0, k1)
            page.keyboard.press('ArrowDown'); page.wait_for_timeout(100); assert st(page)['vol'] < k1['vol']
            page.keyboard.up('Space'); page.wait_for_timeout(100); assert not st(page)['s']
        page.close()
        print('toque ok', tag, sizes)

    for w, h, tag, direction in [(1280, 800, 'desktop', 1), (390, 844, 'mobile', -1)]:
        page = open_page(w, h, permissions=['camera'])
        ev(page, HAND)
        page.click('#btnCamera')
        page.wait_for_function('__trombone.state.mode === "calibrating"', timeout=60000)

        def step(n, shot=None, **hand):
            ev(page, f'Object.assign(window.hand, {json.dumps(hand)})')
            if shot:
                page.wait_for_timeout(1600)
                page.screenshot(path=f'{SHOTS}/{tag}-cal{shot}.png')
            page.wait_for_function(f'(__trombone.state.calib?.step ?? 6) >= {n}', timeout=15000)

        far = 0.5 + direction * (0.3 if tag == 'desktop' else 0.13)
        step(1, 1, x=0.5, y=0.5, r=1.0)
        step(2, 2, r=0.2)
        step(3, 3)
        step(4, 4, x=far)
        step(5, 5, x=0.5, y=0.75)
        step(6, 6, y=0.3)
        page.wait_for_function('__trombone.state.mode === "play"')
        cal = ev(page, '__trombone.state.cal'); assert abs(cal['x1'] - far) < 0.02, cal
        ev(page, f'Object.assign(window.hand, {{x:{(0.5 + far) / 2}, y:0.4, r:0.2}})'); page.wait_for_timeout(600)
        s = st(page); assert s['s'] and 0.4 < s['t'] < 0.6, s
        page.screenshot(path=f'{SHOTS}/{tag}-camplay.png')
        ev(page, 'window.hand.r = 1.0'); page.wait_for_timeout(300); assert not st(page)['s']
        ev(page, 'window.hand.r = 0.2'); page.wait_for_timeout(300); assert st(page)['s']
        ev(page, 'window.hand.on = false'); page.wait_for_timeout(400); assert not st(page)['s']
        ev(page, 'window.tracks = __trombone.tracks')
        page.click('#btnCam'); page.wait_for_timeout(200)
        assert ev(page, '__trombone.tracks.length === 0 && document.getElementById("live").hidden')
        page.click('#btnCam')
        page.wait_for_function('__trombone.state.mode === "choose"', timeout=60000)
        page.screenshot(path=f'{SHOTS}/{tag}-choose.png')
        page.click('text=Calibrar de novo'); page.click('#btnSkip')
        assert st(page)['mode'] == 'play'
        print('calibração ok', tag, cal)
        page.close()

    page = open_page(390, 844)
    ev(page, "() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError')); }")
    page.click('#btnCamera'); page.wait_for_timeout(300)
    assert 'Chrome ou Safari' in page.inner_text('#panel')
    page.screenshot(path=f'{SHOTS}/mobile-denied.png')
    page.click('#panel >> text=Tocar com o dedo'); assert st(page)['mode'] == 'play'
    browser.close()

server.shutdown()
print('erros de consola:', errors)
sys.exit(1 if errors else 0)
