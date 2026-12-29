# Trombone no ar

Toca trombone com as duas mãos em frente à câmara: https://sergioapv.github.io/trombone/

- Mão direita: junta o polegar e o indicador para agarrar a vara, e move a mão para o lado para mudar a nota.
- Mão esquerda: é o sopro. Quanto mais sobe, mais forte. Em baixo não há som.
- Soa quando a direita está junta e há sopro, por isso podes articular com qualquer uma.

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
- `samples/`: banco de ciclos do trombone (`trombone.bin` e `trombone.json`)
- `tools/build_samples.py`: constrói o banco; `tools/check_bank.py` verifica as fases
- `vendor/`: MediaPipe Tasks Vision 0.10.21 e o modelo Hand Landmarker, da Google (Apache 2.0)

## Testes

```sh
node --test test/logic.test.mjs
python3 test/ui_test.py
python3 tools/check_bank.py
```

`test/audio_test.py` compara o som gerado com as gravações originais, por isso precisa da pasta `Brass/OldTrombone/Sustain` do VSCO 2 CE: `python3 test/audio_test.py <pasta>`.

## Som

As gravações são de um trombone tenor Olds Super dos anos 50, da biblioteca [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) da Versilian Studios, em domínio público (CC0). Para refazer o banco (precisa de numpy e scipy):

```sh
python3 tools/build_samples.py <pasta OldTrombone/Sustain>
```

`test/track_test.py` precisa de uma fotografia com duas mãos em `test/hands.jpg`, que não vem no repositório.
