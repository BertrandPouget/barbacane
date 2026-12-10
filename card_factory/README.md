# Card Factory

Mini-progetto autonomo all'interno di Barbacane: produce le immagini delle carte usate dal gioco e il PDF per stamparle. I testi e i valori delle carte vengono da `../assets/data/cards.json`, la stessa fonte usata dal motore di gioco. La grafica è disegnata da una pagina HTML.

```
input/          ← PDF delle illustrazioni (solo in locale, non versionata)
images/         ← illustrazioni pronte, una per carta: images/<id>.png (solo in locale, non versionata)
output/         ← ciò che usa il gioco, servito su /card_images/ (versionata)
  full/         ← carte intere, 744×1040 px (~300 DPI), WebP (~200 KB): viste ingrandite
  preview/      ← carte intere rimpicciolite a 360 px, WebP (~30 KB): Catalogo e anteprima al passaggio del mouse
  mini/         ← immagini delle minicarte: illustrazioni ridotte, pergamena e dorso
lib/            ← la logica: cards_data.py, image_ops.py, render.py, preview.py, mini.py
assets/
  card.html     ← il disegno delle carte: unica fonte della loro grafica
  sfondo.png, esagono*.png, stella*.png, spade.png, logo.png  ← texture e icone usate da card.html
  fonts/        ← contiene solo un README: come generare senza rete con il font Caudex
```

Gli script numerati sono comandi sottili sopra `lib/` e si possono lanciare da qualunque cartella (per esempio `python card_factory/2_generate_cards.py faust` dalla radice del progetto).

Le illustrazioni originali (`input/` e `images/`) esistono solo sul computer di chi genera le carte; nel repository finiscono soltanto le immagini prodotte in `output/`.

---

## Setup

Con l'ambiente conda attivo:

```bash
pip install -r requirements.txt
playwright install chromium     # una volta sola: lo Step 2 usa un browser headless
```

Dipendenze: `PyMuPDF`, `numpy`, `Pillow`, `scipy`, `playwright`.

---

## Pipeline

### Step 1 — Prepara le illustrazioni

```bash
python 1_prepare_images.py deck_color     # legge input/deck_color.pdf
python 1_prepare_images.py                # tutti i PDF in input/
```

Ogni pagina del PDF è un'illustrazione. Lo script porta ogni pagina al formato carta (63×88 mm, ritagliando i margini bianchi) e **sovrascrive il PDF** con la versione normalizzata; rilanciarlo sullo stesso file non cambia nulla. Poi ritaglia da ogni pagina la finestra dell'illustrazione, che è più alta per gli Eroi (lo script riconosce il tipo da solo), e rende trasparente lo sfondo bianco, ripulendo il contorno dagli aloni di anti-aliasing e dai puntini isolati. Salva un PNG per pagina, `images/<nome>_pageNN.png`: va rinominato a mano con l'id della carta (per esempio `images/patrizio.png`) prima dello [Step 2](#step-2--genera-le-carte).

**Illustrazione già pronta:** se `images/<id>.png` esiste e non c'è un PDF con quel nome, `python 1_prepare_images.py <id>` ne pulisce lo sfondo (se è già trasparente non cambia nulla) e la adatta alle dimensioni standard, senza deformarla. Il PNG viene sovrascritto.

**Manutenzione:** `python 1_prepare_images.py --clean [id...]` ripete solo la pulizia dello sfondo sui PNG già presenti in `images/`, per esempio dopo una correzione all'algoritmo. Con `--out-dir <cartella>` scrive lì invece di sovrascrivere, per confrontare prima il risultato.

---

### Step 2 — Genera le carte

```bash
python 2_generate_cards.py                  # tutte le carte
python 2_generate_cards.py faust joseph     # solo quelle indicate
python 2_generate_cards.py --scale 2        # risoluzione doppia (default 1: 744×1040 px, ~300 DPI)
```

Apre `assets/card.html` in un browser headless (Playwright). Per ogni carta passa i dati di `cards.json` e l'illustrazione `images/<id>.png` alla pagina, che impagina da sola nome, tipo, costo, Caratteristiche, effetti ed effetto Orda, restringendo i testi lunghi finché entrano. Poi salva l'immagine della carta in `output/full/<id>.webp`. Per cambiare la grafica basta modificare `card.html`: rigenerando, tutte le carte si aggiornano insieme. Con `--debug-borders` la pagina disegna i bordi dei suoi riquadri, per controllare allineamenti e spaziature.

Una carta senza illustrazione in `images/` viene generata lo stesso, con l'illustrazione di Patrizio come segnaposto.

Oltre alle carte di `cards.json` lo script genera due immagini che non sono carte da gioco, e quindi non stanno nel JSON (le aggiunge `lib/cards_data.py`):

- `retro`, il dorso delle carte;
- `obelisco_completo`, l'Obelisco con un'illustrazione alternativa (`images/obelisco_completo.png`), che il gioco mostra quando un Obelisco viene completato.

Le carte sono salvate in WebP a qualità 90: a vista non si distinguono dal PNG, ma pesano circa 200 KB invece di 1,2 MB. Conviene restare alla scala 1, perché i file di `output/full/` sono versionati e scaricati dai giocatori; per la stampa c'è lo [Step 3](#step-3--pdf-di-stampa).

Alla fine lo script aggiorna anche le anteprime ([Step 4](#step-4--anteprime)) e le immagini delle minicarte delle carte che ha generato.

**Minicarte.** Le carte piccole del gioco, in mano e in campo, non sono immagini: le disegna il client in HTML/CSS (`frontend/shared/cardart.js`), così i testi restano nitidi a ogni dimensione. Lo Step 2 prepara solo le immagini che servono, in `output/mini/`:

- `<id>.webp`: l'illustrazione della carta ridotta a 320 px, con lo sfondo trasparente (anche qui Patrizio fa da segnaposto);
- `sfondo.webp`: la pergamena;
- `retro.webp`: il dorso con la cornice delle minicarte, per i mazzi coperti (Muri, Vite, Carte Attive). Si ricava da `output/full/retro.webp`, che quindi deve essere già stato generato.

Per rifare solo queste immagini, senza toccare le carte intere:

```bash
python 2_generate_cards.py --mini-only           # tutte
python 2_generate_cards.py --mini-only faust     # solo quelle indicate
```

---

### Step 3 — PDF di stampa

```bash
python 3_make_print_pdf.py              # scala 4, ~1200 DPI
python 3_make_print_pdf.py --scale 6    # ancora più definito
```

Rigenera tutte le carte alla risoluzione di stampa, in PNG senza perdite e in una cartella temporanea, senza toccare `output/full/`. Per ogni carta crea due pagine, prima il dorso e poi la carta, con un bordo di 3 mm su ogni lato dello stesso colore del bordo della carta, che fa da margine di taglio. Il risultato è `output/cards_to_print.pdf`, che non è versionato.

---

### Step 4 — Anteprime

```bash
python 4_make_previews.py                # tutte le carte di output/full/
python 4_make_previews.py faust joseph   # solo quelle indicate
python 4_make_previews.py --force        # anche quelle già aggiornate
```

Da ogni `output/full/<id>.webp` ricava una versione larga 360 px (WebP a qualità 82, circa 30 KB) in `output/preview/<id>.webp`. Il gioco la usa dove la carta intera si vede piccola: nella griglia del Catalogo e nell'anteprima al passaggio del mouse. Lo script rifà solo le anteprime mancanti o più vecchie della loro carta, quindi si può rilanciare in qualunque momento. Di solito non serve, perché lo [Step 2](#step-2--genera-le-carte) aggiorna già le anteprime delle carte che genera.

---

## Output

Il gioco legge direttamente da `output/`: dopo aver rigenerato le carte non c'è altro da modificare. Il sito pubblicato le mostra solo dopo il commit e il push dei nuovi file in `output/`.
