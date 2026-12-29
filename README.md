# Trombone no ar

Toca trombone no ar: https://sergioapv.github.io/trombone/

Há três modos.

**Soprar no microfone** (pensado para o telemóvel deitado)

- Sopra para o microfone do telemóvel: quanto mais força, mais alto e mais brilhante.
- A mão direita, fechada como a agarrar a vara, muda a nota quando se move para o lado. Aberta, não há som.
- A calibração mede a mão, o silêncio, o que o microfone ouve do próprio trombone e um sopro forte. Se o trombone se ouvir demasiado, baixa o volume ou usa auscultadores.
- "Trocar câmara" aparece quando há mais do que uma.

**Duas mãos**

- Mão direita: junta o polegar e o indicador para agarrar a vara, e move a mão para o lado para mudar a nota.
- Mão esquerda: é o sopro. Quanto mais sobe, mais forte. Em baixo não há som.
- Soa quando a direita está junta e há sopro, por isso podes articular com qualquer uma.

**Tocar com o dedo**

- Carrega e arrasta (ou usa o rato, ou o teclado: espaço e setas).

A imagem da câmara e o som do microfone são processados no próprio browser, não são gravados e não são enviados para lado nenhum.

## Correr localmente

```sh
python3 -m http.server 8000
```

Abre http://localhost:8000. A câmara e o microfone só funcionam em `localhost` ou em HTTPS.

## Ficheiros

- `index.html`: página e estilos
- `app.js`: câmara, deteção da mão, interface e desenho
- `breath.js`: microfone (a parte da Web Audio)
- `logic.js`: notas, filtros e calibração, sem DOM
- `audio.js`: som, com a Web Audio API
- `samples/`: banco de ciclos do trombone (`trombone.bin` e `trombone.json`)
- `tools/build_samples.py`: constrói o banco; `tools/check_bank.py` verifica as fases
- `vendor/`: MediaPipe Tasks Vision 0.10.21 e o modelo Hand Landmarker, da Google (Apache 2.0)

## Testes

```sh
node --test test/logic.test.mjs
node --test test/mic_sim.test.mjs
python3 test/ui_test.py
python3 test/mic_ui_test.py
python3 tools/check_bank.py
```

`test/audio_test.py` compara o som gerado com as gravações originais, por isso precisa da pasta `Brass/OldTrombone/Sustain` do VSCO 2 CE: `python3 test/audio_test.py <pasta>`.

## Som

As gravações são de um trombone tenor Olds Super dos anos 50, da biblioteca [VSCO 2 Community Edition](https://github.com/sgossner/VSCO-2-CE) da Versilian Studios, em domínio público (CC0). Para refazer o banco (precisa de numpy e scipy):

```sh
python3 tools/build_samples.py <pasta OldTrombone/Sustain>
```

`test/track_test.py` precisa de uma fotografia com duas mãos em `test/hands.jpg`, que não vem no repositório.
