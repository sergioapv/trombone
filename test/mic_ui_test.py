"""Modo "Soprar no microfone" num Chrome real, com mãos e medidas sintéticas."""
import functools, http.server, json, os, sys, tempfile, threading, wave
import numpy as np
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.environ.get('SHOTS', '/tmp/trb')
os.makedirs(SHOTS, exist_ok=True)

# Microfone falso: ruído grave, para passar pelo analisador verdadeiro.
noise = np.cumsum(np.random.default_rng(1).standard_normal(48000 * 3))
noise -= np.convolve(noise, np.ones(960) / 960, 'same')
audio_file = os.path.join(tempfile.mkdtemp(), 'sopro.wav')
with wave.open(audio_file, 'wb') as f:
    f.setnchannels(1); f.setsampwidth(2); f.setframerate(48000)
    f.writeframes((noise / np.abs(noise).max() * 20000).astype('<i2').tobytes())


class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm'}
    def log_message(self, *a): pass


server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=ROOT))
threading.Thread(target=server.serve_forever, daemon=True).start()
URL = f'http://127.0.0.1:{server.server_port}/index.html'

# Uma mão: x = posição no ecrã (espelhado), d = abertura (distância das pontas ao pulso).
FAKES = """window.H = {x:0.55, y:0.55, d:1.9, on:true, raw:false};
window.M = {blow:0};
__trombone.inject(() => {
  const h = window.H; if (!h.on) return {landmarks: [], worldLandmarks: [], handedness: []};
  const lm = Array.from({length:21}, () => ({x: h.raw ? h.x : 1-h.x, y:h.y, z:0}));
  const w = lm.map(() => ({x:0, y:0, z:0}));
  w[9] = {x:0, y:0.1, z:0};
  for (const i of [8,12,16,20]) w[i] = {x:0, y:h.d*0.1, z:0};
  return {landmarks:[lm], worldLandmarks:[w], handedness:[[{categoryName:'Left'}]]};
});
__trombone.injectMic(() => {
  const mc = __trombone.state.micCalib;
  if (mc) return mc.phase === 'strong' && window.M.blow ? {low:-15, valley:-55}
    : mc.phase === 'leak' ? {low:window.M.leak ?? -52, valley:-60} : {low:-68, valley:-88};
  return window.M.blow ? {low: window.M.low ?? -18, valley:-55} : {low:-66, valley:-86};
});"""

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=[
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        f'--use-file-for-fake-audio-capture={audio_file}', '--autoplay-policy=user-gesture-required'])
    errors = []

    def open_page(w, h, **kw):
        context = browser.new_context(viewport={'width': w, 'height': h}, permissions=['camera', 'microphone'], **kw)
        page = context.new_page()
        page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(URL, wait_until='networkidle')
        return page

    ev = lambda page, js: page.evaluate(js)
    st = lambda page: ev(page, '(() => { const s = __trombone.state; return {s:__trombone.sounding, t:s.t, vol:s.vol, breath:s.breath, closed:s.pinched, mode:s.mode, play:s.playMode, hint:document.getElementById("hint").textContent}; })()')
    hand = lambda page, **v: ev(page, f'Object.assign(window.H, {json.dumps(v)})')
    mic = lambda page, **v: ev(page, f'Object.assign(window.M, {json.dumps(v)})')
    wait = lambda page, js: page.wait_for_function(js, timeout=60000)

    def fits(page):
        assert ev(page, 'document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll("main:not([hidden])")].every(m => m.scrollHeight <= m.clientHeight + 1)'), 'há scroll'

    # Ecrã inicial sem scroll.
    for w, h, tag in [(360, 640, 'small'), (667, 375, 'se-land'), (844, 390, 'land'), (390, 844, 'mobile'), (1280, 800, 'desktop')]:
        page = open_page(w, h)
        page.screenshot(path=f'{SHOTS}/{tag}-start.png')
        fits(page)
        inside = ev(page, '[...document.querySelectorAll("#start h1, #start p, #start button")].every(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && r.height >= 24; })')
        assert inside, f'cortado em {tag}'
        page.context.close()
    print('ecrã inicial ok')

    def calibrate(page, tag, start=0.55, far=0.82, shots=True):
        def step(index, name=None, **values):
            hand(page, **values)
            if name and shots:
                page.wait_for_timeout(700)
                page.screenshot(path=f'{SHOTS}/{tag}-{name}.png')
            wait(page, f'(__trombone.state.calib?.step ?? 4) >= {index}')

        step(1, 'mic1', x=start, d=1.9)
        step(2, 'mic2', d=0.9)
        step(3, 'mic3')
        step(4, 'mic4', x=far)
        wait(page, '__trombone.state.micCalib?.phase === "noise"')
        if shots:
            page.wait_for_timeout(500); page.screenshot(path=f'{SHOTS}/{tag}-mic5.png')
        wait(page, '__trombone.state.micCalib?.phase === "leak"')
        page.wait_for_timeout(600)
        assert st(page)['s'], 'o glissando da calibração tem de soar'
        if shots:
            page.screenshot(path=f'{SHOTS}/{tag}-mic6.png')
        wait(page, '__trombone.state.micCalib?.phase === "strong"')
        page.wait_for_timeout(900)
        assert not st(page)['s']
        mic(page, blow=1)
        page.wait_for_timeout(600)
        if shots:
            page.screenshot(path=f'{SHOTS}/{tag}-mic7.png')

    for w, h, tag in [(844, 390, 'land'), (667, 375, 'se-land'), (390, 844, 'mobile'), (1280, 800, 'desktop')]:
        touch = {'has_touch': True, 'is_mobile': True} if tag != 'desktop' else {}
        page = open_page(w, h, **touch)
        ev(page, FAKES)
        page.click('#btnMic')
        wait(page, '__trombone.state.mode === "calibrating"')
        assert page.inner_text('#live').strip() == 'Câmara e microfone ligados'
        assert ev(page, '__trombone.numHands') == 1
        kinds = ev(page, '__trombone.trackList.map(t => t.kind).sort()')
        assert kinds == ['audio', 'video'], kinds
        settings = ev(page, '__trombone.trackList.find(t => t.kind === "audio").getSettings()')
        assert not settings['echoCancellation'] and not settings['noiseSuppression'] and not settings['autoGainControl'], settings
        real = ev(page, '__trombone.readMic()')  # analisador verdadeiro, microfone falso
        assert real['low'] > -60, real
        assert page.is_visible('#rotate') == (tag == 'mobile')
        assert page.is_hidden('#btnCam') and page.is_hidden('#btnSwap'), 'uma só câmara'
        calibrate(page, tag, far=0.82 if tag != 'mobile' else 0.68)
        wait(page, '__trombone.state.mode === "play"')
        cal = ev(page, 'JSON.parse(localStorage.getItem("trombone.calibrationMic"))')
        assert cal['facing'] == 'user' and cal['wide'] is True and cal['mic']['low']['weight'] > 0.4, cal
        far = 0.82 if tag != 'mobile' else 0.68

        mic(page, blow=0); hand(page, x=(0.55 + far) / 2, d=0.9)
        page.wait_for_function('document.getElementById("hint").textContent === "Sopra no microfone"', timeout=8000)
        assert not st(page)['s']
        mic(page, blow=1); page.wait_for_timeout(500)
        s = st(page); assert s['s'] and 0.4 < s['t'] < 0.6 and s['breath'] > 0.8, s
        page.screenshot(path=f'{SHOTS}/{tag}-micplay.png')
        mic(page, low=-30); page.wait_for_timeout(300)
        soft = st(page); assert soft['s'] and 0.1 < soft['breath'] < s['breath'] - 0.2, soft
        mic(page, low=-18)
        hand(page, d=1.9); page.wait_for_timeout(300)
        assert not st(page)['s'] and st(page)['hint'] == 'Fecha a mão direita', st(page)
        hand(page, d=0.9); page.wait_for_timeout(300); assert st(page)['s']
        # mão perdida: aguenta 250 ms e mantém a posição
        before = st(page)['t']
        ev(page, 'window.H.on = false'); page.wait_for_timeout(120); assert st(page)['s'], 'largou cedo'
        page.wait_for_timeout(600)
        lost = st(page); assert not lost['s'] and abs(lost['t'] - before) < 0.02 and lost['hint'] == 'Mostra a mão direita', lost
        hand(page, on=True); page.wait_for_timeout(300); assert st(page)['s']
        mic(page, blow=0); page.wait_for_timeout(500); assert not st(page)['s']
        fits(page)
        sizes = ev(page, '[...document.querySelectorAll("#controls button:not([hidden]), #controls select, .toggle")].map(e => e.getBoundingClientRect().height)')
        assert min(sizes) >= 44, sizes
        rows = ev(page, 'document.getElementById("controls").getBoundingClientRect().height')
        assert tag == 'mobile' or rows < 70, f'controlos em duas linhas: {rows}'

        # Recalibrar: as duas partes ou só o sopro.
        page.click('#btnRecal'); page.screenshot(path=f'{SHOTS}/{tag}-recal.png')
        page.click('text=Só o sopro')
        wait(page, '__trombone.state.micCalib?.phase === "noise"')
        # fuga mais forte do que o sopro: rejeita e propõe repetir
        mic(page, leak=-14)
        wait(page, '__trombone.state.micCalib?.phase === "strong"'); mic(page, blow=1)
        wait(page, '__trombone.state.micCalib?.phase === "reject"')
        assert 'Ainda ouço o trombone' in page.inner_text('#panel')
        page.screenshot(path=f'{SHOTS}/{tag}-rejeitado.png')
        mic(page, blow=0, leak=-52)
        page.click('text=Tentar outra vez'); wait(page, '__trombone.state.micCalib?.phase === "noise"')
        mic(page, leak=-14); wait(page, '__trombone.state.micCalib?.phase === "strong"'); mic(page, blow=1)
        wait(page, '__trombone.state.micCalib?.phase === "reject"')
        page.click('text=Continuar assim')
        assert st(page)['mode'] == 'play'

        # Rodar o telemóvel troca o formato do vídeo: pede nova calibração.
        ev(page, 'const v = document.getElementById("video"); Object.defineProperty(v, "videoWidth", {value: 480, configurable: true}); Object.defineProperty(v, "videoHeight", {value: 640, configurable: true})')
        page.wait_for_timeout(400)
        assert 'rodou' in page.inner_text('#panel') and not st(page)['s']
        ev(page, 'const v = document.getElementById("video"); delete v.videoWidth; delete v.videoHeight')
        page.wait_for_timeout(300); assert page.is_hidden('#panel')

        ev(page, 'window.kept = __trombone.trackList')
        page.click('#btnMode'); page.wait_for_timeout(200)
        assert page.is_visible('#start') and page.is_hidden('#play')
        assert ev(page, 'window.kept.every(t => t.readyState === "ended")'), 'ficaram pistas abertas'
        # voltar: oferece a calibração guardada
        page.click('#btnMic'); wait(page, '__trombone.state.mode === "choose"')
        page.screenshot(path=f'{SHOTS}/{tag}-escolher.png')
        page.click('text=Usar a última calibração'); assert st(page)['mode'] == 'play'
        # outros modos a seguir: duas mãos voltam a ter 2, sem microfone
        page.click('#btnMode'); page.click('#btnCamera')
        wait(page, '["calibrating", "choose"].includes(__trombone.state.mode)')
        assert ev(page, '__trombone.numHands') == 2
        assert ev(page, '__trombone.trackList.map(t => t.kind)') == ['video']
        assert page.inner_text('#live').strip() == 'Câmara ligada' and page.is_visible('#btnCam')
        page.context.close()
        print('microfone ok', tag)

    # Trocar de câmara: a de trás não se espelha.
    page = open_page(844, 390, has_touch=True, is_mobile=True)
    ev(page, "() => { navigator.mediaDevices.enumerateDevices = async () => [{kind:'videoinput'}, {kind:'videoinput'}]; }")
    ev(page, FAKES)
    page.click('#btnMic'); wait(page, '__trombone.state.mode === "calibrating"')
    page.click('#btnSkip'); page.click('#btnSkip'); assert st(page)['mode'] == 'play'
    assert page.is_visible('#btnSwap')
    transform = lambda: ev(page, 'getComputedStyle(document.getElementById("video")).transform')
    assert transform().startswith('matrix(-1')
    hand(page, x=0.7); page.wait_for_timeout(600)
    assert abs(ev(page, '__trombone.state.slide.x') - 0.7) < 0.02
    page.click('#btnSwap')
    wait(page, 'getComputedStyle(document.getElementById("video")).transform === "none"')
    page.wait_for_timeout(500)
    assert 'Mudaste de câmara' in page.inner_text('#panel')
    assert ev(page, 'localStorage.getItem("trombone.facing")') == '"environment"'
    # o mesmo ponto da imagem (0,3) passa a ficar em 0,3 e não em 0,7
    assert abs(ev(page, '__trombone.state.slide.x') - 0.3) < 0.02
    assert ev(page, '__trombone.trackList.map(t => t.kind + t.readyState).sort()') == ['audiolive', 'videolive']
    page.screenshot(path=f'{SHOTS}/land-trocada.png')
    page.click('#btnSwap'); wait(page, 'getComputedStyle(document.getElementById("video")).transform !== "none"')
    page.wait_for_timeout(400); assert page.is_hidden('#panel')
    page.context.close()
    print('troca de câmara ok')

    # Microfone recusado (a câmara funciona).
    page = open_page(667, 375)
    ev(page, """() => { const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (c) => c.audio ? Promise.reject(new DOMException('no', 'NotAllowedError')) : real(c); }""")
    page.click('#btnMic'); page.wait_for_timeout(800)
    text = page.inner_text('#panel'); assert 'microfone' in text and 'câmara está bem' in text, text
    page.screenshot(path=f'{SHOTS}/se-land-recusado.png')
    page.click('#panel >> text=Tocar com o dedo'); assert st(page)['play'] == 'touch'
    page.context.close()
    # Tudo recusado.
    page = open_page(360, 640)
    ev(page, "() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError')); }")
    page.click('#btnMic'); page.wait_for_timeout(500)
    assert 'Chrome ou Safari' in page.inner_text('#panel')
    page.context.close()
    print('recusas ok')
    browser.close()

server.shutdown()
print('erros de consola:', errors)
sys.exit(1 if errors else 0)
