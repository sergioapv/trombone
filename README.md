# Trombone no ar

Toca trombone com uma mão em frente à câmara: https://sergioapv.github.io/trombone/

- Junta o polegar e o indicador para agarrar a vara e tocar. Abre os dedos para parar.
- Move a mão para o lado para mudar a nota.
- Sobe a mão para tocar mais forte, desce para tocar mais baixinho.

Também dá para tocar com o dedo, o rato ou o teclado (espaço e setas). A imagem da câmara é processada no próprio browser e não é enviada para lado nenhum.

## Correr localmente

```sh
python3 -m http.server 8000
```

Abre http://localhost:8000. A câmara só funciona em `localhost` ou em HTTPS.

## Ficheiros

- `index.html`: página e estilos
- `app.js`: câmara, deteção da mão, interface e desenho
- `logic.js`: notas, filtros e calibração, sem DOM
- `audio.js`: som, com a Web Audio API
- `vendor/`: MediaPipe Tasks Vision 0.10.21 e o modelo Hand Landmarker, da Google (Apache 2.0)

## Testes

```sh
node --test test/logic.test.mjs
python3 test/ui_test.py
```

`test/track_test.py` precisa de uma fotografia de uma mão em `test/hands.jpg`, que não vem no repositório.
