# Bot Factory

Mini-progetto autonomo all'interno di Barbacane: serve ad addestrare i Bot e a misurarne la forza. Il codice che gira durante le partite (il turno del Bot, la valutazione degli stati di gioco, i pesi appresi) sta in `engine/bot/`; questa cartella contiene solo ciò che produce quei pesi e li mette alla prova. Il server non importa nulla da qui.

```
engine/bot/
  play.py           ← il turno del Bot: mosse candidate, ricerca, Schieramento, Battaglia, i tre livelli (PROFILES)
  eval.py           ← caratteristiche dello stato di gioco e i due modelli di valutazione (lineare e rete)
  weights.json, weights_personal.json  ← i pesi appresi (~65 KB l'uno), per il mazzo comune e per i mazzi personali: gli unici prodotti di questa cartella che servono al gioco
bot_factory/
  train.py          ← CLI: selfplay, fit, mix, arena, prior
  decks.py          ← CLI dei mazzi personali: arena, random, campaign, check
  requirements.txt  ← numpy, scipy (solo in locale: il server valuta in Python puro)
  lab/              ← dati (.npz) e pesi intermedi dell'addestramento, non versionata
```

---

## Come ragiona il Bot

Tutte le scelte del Bot ruotano intorno a una domanda: *se il mio turno finisse adesso, con quale probabilità vincerei la partita?* La risposta la dà una **funzione di valore** appresa giocando contro sé stesso (descritta in [Quanto vale uno stato](#quanto-vale-uno-stato)). Il resto è ricerca: il Bot prova le mosse possibili su copie dello stato di gioco, chiede alla funzione di valore quanto vale ciascuno stato che ne esce e gioca la mossa che porta al valore più alto.

Per **stato** si intende la situazione completa della partita in un dato momento: carte in campo e in mano, Muri, Vite, Mana, fase del turno. Nel codice è un `GameState`.

### Il turno, passo per passo

Il turno è giocato da `run_bot_turn` in `engine/bot/play.py`.

1. **Prima delle Azioni** il Bot chiude le scelte in sospeso che lo riguardano e usa gli effetti Orda a pulsante, che vanno attivati prima delle Azioni (prendere i Fossati con Decimo, cercare nel mazzo con Giulio).
2. **Azioni.** Il Bot sceglie una mossa alla volta (`_choose_step`), la gioca sullo stato vero e ricomincia da capo, finché nessuna mossa fa salire il valore dello stato. Ogni scelta si svolge così:
   1. Prende una copia dello stato in cui il mazzo e le mani avversarie sono rimescolati tra loro, così da non sfruttare carte che non può vedere.
   2. Valuta questa copia così com'è. È il **valore del fermarsi**: quanto varrebbe chiudere il turno senza fare altro.
   3. Elenca le mosse candidate (`_candidates`): ogni carta giocabile dalla mano, le Costruzioni da completare, le Magie con al più sei combinazioni di bersagli ciascuna, alcuni modi di aggiungere Muri con le carte che conviene meno tenere, l'Arena.
   4. Applica ogni candidata a una copia separata e valuta lo stato che ne risulta.
   5. Ordina le candidate per valore. Per le prime della lista (8 al livello Difficile, 3 al Normale) prova anche le mosse che si potrebbero giocare subito dopo (fino a 8, o fino a 4); se una di queste coppie arriva più in alto, il valore della prima mossa sale al valore della coppia. In questo modo una mossa che da sola vale poco ma prepara la successiva non viene scartata. Come seconde mosse il Bot prova per prime quelle che la prima ha reso possibili, poi le altre in ordine di valore.
   6. Gioca la candidata col valore più alto (ai livelli Facile e Normale il valore è sporcato da un po' di rumore), ma solo se supera il valore del fermarsi; altrimenti chiude la fase delle Azioni. Della coppia migliore il Bot gioca solo la prima mossa: la seconda non è un impegno, perché subito dopo la ricerca ricomincia da capo sullo stato nuovo.
3. **Schieramento** (`_deploy`). Il Bot decide dove mettere ogni Guerriero e quali Orde attivare, con lo stesso procedimento che usa per valutare gli stati (vedi [Quanto vale uno stato](#quanto-vale-uno-stato)). Poi attiva anche le Orde che si fossero formate per caso: un effetto in più non costa nulla.
4. **Battaglia** (`_battle`). Se i Guerrieri in Avanscoperta possono fare Danni, il Bot attacca il Bastione che lascia gli avversari nella situazione peggiore secondo il modello lineare. Se ha l'Orda di Eracle sceglie con lo stesso criterio anche la Costruzione da distruggere.
5. **Fine del turno.**

```mermaid
flowchart TD
    A["Inizio turno"] --> B["Copia con mazzo e mani<br/>avversarie rimescolati"]
    B --> C["Valore del fermarsi"]
    C --> D["Valuta ogni mossa candidata<br/>e, per le migliori, le coppie di mosse"]
    D --> E{"La migliore supera<br/>il valore del fermarsi?"}
    E -- sì --> F["Gioca solo la prima mossa"] --> B
    E -- no --> G["Schieramento e Orde,<br/>Battaglia, fine turno"]
```

### Un esempio

Turno 7 di una partita a due, Bot al livello Difficile. Ha 4 Mana e 2 Azioni; in campo ha soltanto Patrizio a difesa del Bastione sinistro. In mano ha Reinhold (Recluta Nano, costo 2), Von Reinhold (il suo Eroe: ATT 5, DIF 5, costo 2), Decimo (Recluta Elfo, costo 2) e due carte di poco conto. Le percentuali che seguono sono inventate per l'esempio, ma il procedimento è quello del codice.

- **Valore del fermarsi:** il Bot valuta lo stato attuale come se chiudesse subito il turno. Diciamo 40%.
- **Prime mosse.** Giocare Decimo porta al 47%, Reinhold al 44%, i Muri al 43%. Von Reinhold non è tra le candidate, perché in campo non c'è ancora la sua Recluta.
- **Seconde mosse.** Dopo Decimo, la seconda mossa migliore è Reinhold: la coppia vale 50%. Dopo Reinhold invece diventa possibile l'Evoluzione, che il Bot prova per prima perché prima non c'era: Reinhold seguito da Von Reinhold vale 56%. Il valore di Reinhold sale quindi da 44% a 56% e supera quello di Decimo.
- **Il Bot gioca Reinhold**, che da solo non era la mossa migliore. Un Bot che non guarda la seconda mossa, come il Facile, avrebbe giocato Decimo.
- **Nuova ricerca** sullo stato nuovo, con un'Azione rimasta: l'Evoluzione ora è una prima mossa e vale 56%, più del fermarsi. Il Bot la gioca. Senza Azioni, e senza carte che si giochino gratis, non resta niente da provare e si passa allo Schieramento.
- **Schieramento e Battaglia.** Il modello lineare passa in rassegna le disposizioni possibili di Patrizio e Von Reinhold e propone le 12 migliori (per esempio Von Reinhold in Avanscoperta e Patrizio nel Bastione con meno Muri). La rete sceglie tra queste, e il Bot attacca se può fare Danni.

### Quanto vale uno stato

Nella fase delle Azioni il modello serve a scegliere *quale* Azione fare, non dove mettere una carta. Un Guerriero entra in campo con una regola fissa (in Avanscoperta se ATT + GIT supera la DIF, altrimenti nel Bastione con meno Guerrieri) e viene comunque spostato allo Schieramento.

Il valore di una mossa, però, si vede solo dopo Schieramento e Battaglia: un Eroe appena evoluto vale molto se in Avanscoperta può fare Danni o se copre un Bastione scoperto. Per questo ogni stato provato viene valutato (da `_leaf`) immaginando che il turno finisca lì, con il miglior Schieramento e la miglior Battaglia possibili. Questo Schieramento immaginato serve solo a dare un voto alla mossa e non viene applicato: quello vero si calcola una volta sola, a fine turno.

È la parte costosa del calcolo. Con *n* Guerrieri le disposizioni sono 3ⁿ (ognuno può stare in Avanscoperta o in uno dei due Bastioni), a cui si aggiungono le Orde da attivare e il bersaglio della Battaglia; e il conto va rifatto per ogni stato provato in una ricerca.

#### Le caratteristiche: STATIC e DYN

Ogni stato è descritto da 256 numeri, detti caratteristiche, calcolati dal punto di vista del Bot (`static_feats` e `features` in `engine/bot/eval.py`). Descrivono lo stato come sarebbe a fine turno, dopo Schieramento e Battaglia, perché è il momento in cui vengono registrati gli stati per l'addestramento (vedi [Step 1 — Self-play](#step-1--self-play)) e quindi quello che i modelli hanno imparato a giudicare. Si dividono in due gruppi a seconda che lo Schieramento e la Battaglia di questo turno possano cambiarle o no.

- **STATIC** (210 caratteristiche): quelle che lo Schieramento e la Battaglia non toccano. Per esempio le mie Vite e i miei Muri (in Battaglia attacco io, quindi non posso perderli), le carte in mano, le Costruzioni di tutti, il Mana del turno dopo, i Guerrieri in campo contati per carta e per Specie, le forze degli avversari.
- **DYN** (46 caratteristiche): quelle che dipendono da come schiero e da chi attacco. Sono di tre tipi:
  - *avversari* (8): le loro Vite e i loro Muri dopo la Battaglia;
  - *difesa* (12): quanto restano esposti i miei Bastioni all'attacco che il vicino potrà portare al suo prossimo turno, dati i Guerrieri che lascio a difenderli. Per esempio il rischio di perdere una Vita, i Muri che resterebbero al Bastione più debole, la possibilità che cadano entrambi i Bastioni;
  - *forze* (26): le mie Caratteristiche massime (cambiano con i bonus delle Orde), il bilancio dei Danni per turno (quanti posso infliggerne io contro la miglior difesa dell'avversario e quanti lui contro la mia) e un indicatore per ogni effetto Orda attivo.

#### I due modelli

Da queste caratteristiche due modelli, addestrati sugli stessi dati (vedi [Step 2 — Fit](#step-2--fit)), stimano la probabilità di vittoria: un **modello lineare** (regressione logistica) e una **rete neurale** con 256 ingressi, uno strato nascosto di 32 neuroni (ReLU) e un'uscita.

Il punteggio del modello lineare è una somma: parte STATIC più parte DYN. Per confrontare gli Schieramenti di uno stato la parte STATIC, uguale per tutti, si può ignorare; la parte DYN si scompone a sua volta nei tre tipi visti sopra, ognuno calcolato una volta e riusato. Confrontare due Schieramenti costa così qualche somma, senza copiare lo stato né chiamare il motore (Danni, Orde e Fossato sono ricalcolati in aritmetica in `eval.py`), e il lineare può passarne in rassegna molti. Il suo limite è che ogni caratteristica pesa sempre allo stesso modo, qualunque sia il resto dello stato: non vede, per esempio, che un Bastione scoperto conta di più quando restano poche Vite.

La rete vede queste interazioni perché combina tra loro le caratteristiche, STATIC e DYN insieme, e gioca meglio: nei test batteva il lineare 62 a 38 (vedi [Cosa abbiamo imparato](#cosa-abbiamo-imparato)). Per lo stesso motivo il suo valore non si scompone in pezzi separati: ogni Schieramento richiede una valutazione completa, troppo costosa da ripetere per tutti.

Da qui la divisione del lavoro, sempre in quest'ordine:

1. **Il lineare cerca.** Passa in rassegna gli Schieramenti, calcolando per ciascuno le caratteristiche DYN e il punteggio, e tiene i 3 migliori (`Ctx.layouts`).
2. **La rete giudica.** Stima la probabilità di vittoria di ciascuno dei 3; il valore dello stato è la più alta (`Ctx.judge`).

Allo Schieramento vero, a fine turno, si fa lo stesso, ma il lineare propone 12 candidati invece di 3.

```mermaid
flowchart LR
    S["Stato provato"] --> ST["210 caratteristiche STATIC<br/>uguali per ogni Schieramento"]
    S --> EN["Modello lineare, solo la parte DYN:<br/>punteggio di ogni Schieramento"]
    EN --> CA["I 3 Schieramenti migliori,<br/>ognuno con le sue 46 caratteristiche DYN"]
    ST --> NN["Rete: STATIC + DYN,<br/>una volta per ogni candidato"]
    CA --> NN
    NN --> V["Valore dello stato:<br/>il più alto dei 3"]
```

#### Come si riduce il numero di Schieramenti

Anche con il lineare 3ⁿ disposizioni sono troppe. Il numero si riduce sfruttando le regole della Battaglia, in cui contano solo i valori massimi.

- **Avanscoperta.** In attacco contano solo l'ATT e la GIT più alte, quindi bastano pochi gruppi: nessuno, un solo Guerriero (scartando quelli che un altro supera in ATT e GIT con meno DIF, e tenendo al più i 4 più forti), oppure una coppia formata da uno dei due con più ATT e uno dei due con più GIT.
- **Bastioni.** In difesa contano solo la DIF e la GIT più alte di ogni Bastione: se i Guerrieri rimasti sono più di tre, il Bot prova entrambi i lati solo per i due con più DIF e i due con più GIT. Gli altri restano dove sono (o nel Bastione sinistro, se erano in Avanscoperta).
- **Orde.** Per ogni Specie con almeno tre Guerrieri il Bot sceglie un solo effetto da attivare: il migliore secondo il peso che gli dà il modello, contando in più i punti di Caratteristica che regala. L'Orda impegna tre Guerrieri, quello con l'effetto e i due più deboli della Specie, mentre gli altri restano liberi. Il Bot prova lo Schieramento senza Orde, poi l'Orda di ogni Specie da sola in ciascuna delle tre Regioni e infine, se le Specie sono più d'una, le Orde migliori tutte insieme.
- **Disposizioni dominate.** A parità di attacco, di Orde e di forze, una disposizione che difende entrambi i Bastioni peggio di un'altra viene scartata prima del giudizio. Non è solo un risparmio: con molti Muri il modello dà alla difesa un peso quasi nullo, a volte di segno sbagliato, e senza questo filtro lascerebbe i Bastioni sguarniti per mandare in Avanscoperta Guerrieri che non aggiungono nulla all'attacco.
- **A parità di punteggio** il Bot preferisce meno Guerrieri in Avanscoperta e meno spostamenti.

Fra i candidati sopravvissuti il lineare tiene i 3 (o 12) migliori, contando una volta sola quelli con lo stesso effetto: stesso attacco, stessa difesa nei due Bastioni, stesse Orde.

#### Il calcolo della rete

La rete viene valutata in modo incrementale, sfruttando il fatto che il suo primo strato è una somma pesata delle caratteristiche. Il contributo delle STATIC a quello strato si calcola una volta per stato, aggiornando rispetto al primo stato della ricerca solo le caratteristiche cambiate. Quello delle DYN di ogni candidato si ottiene sommando i contributi dei tre tipi, che si ripetono tra i candidati e si calcolano una volta sola. Il risultato è identico a una valutazione da zero, a meno degli arrotondamenti.

L'uscita della rete è il logit della probabilità di vittoria: tutti i valori nel codice sono in logit, e una partita vinta vale 50.

### Le scelte che non passano dalla ricerca

Alcune decisioni minori non provano alternative sulle copie dello stato:

- **quali carte murare o scartare** (Biblioteca, Agilpesca): quelle a cui il modello lineare dà il peso più basso in mano;
- **il bersaglio della Battaglia e la Costruzione da distruggere con Eracle**: il modello lineare, come detto sopra;
- **lo spostamento di Cardo + Decumano**: quello di un Guerriero non in Orda che migliora di più la difesa, sempre secondo il lineare;
- **la carta da prendere con le ricerche nel mazzo** (Cercapersone, Giulio): regole scritte a mano in `_pick_search`, che preferiscono una Recluta di cui si ha in mano l'Eroe, una Maga se in mano ci sono Magie che senza Maghe non si possono giocare, una Recluta che completa un'Orda;
- **Malcomune**: il Bot sacrifica il proprio Guerriero più debole della Specie colpita;
- **Magiscudo in risposta**: il Bot lo usa se la Magia avversaria fa davvero male (non contro Ardolancio o Incendifesa diretti a un Bastione con meno di due Muri), con la probabilità del suo livello.

Durante le simulazioni anche le scelte in sospeso degli avversari vengono chiuse con queste regole, tranne Magiscudo, che nelle copie non viene mai usato. Se invece sullo stato vero una Magia del Bot aspetta la risposta di un umano (Magiscudo, Malcomune), il turno si ferma e riprende dal punto in cui era quando l'umano ha risposto.

---

## Setup

Dall'interno di `bot_factory/`, o con il tuo ambiente conda attivo:

```bash
pip install -r requirements.txt
```

Dipendenze: `numpy`, `scipy`. A differenza della Card Factory, i comandi si lanciano **dalla radice del progetto** (`python -m bot_factory.train ...`), perché importano l'engine.

---

## Pipeline

Un giro di addestramento è self-play → fit → arena. Si ripete finché i nuovi pesi smettono di battere i vecchi.

I file di pesi sono due, e il gioco sceglie da sé quale usare (`Profile.model_for`): `weights.json` nelle partite col mazzo comune, `weights_personal.json` in quelle coi mazzi personali (campagna e lobby). Sono due giochi abbastanza diversi da volere pesi diversi: quelli che miglioravano coi mazzi personali perdevano qualcosa col mazzo comune (vedi [Cosa abbiamo imparato](#cosa-abbiamo-imparato)). Le caratteristiche e il codice sono gli stessi.

### Step 1 — Self-play

```bash
python -m bot_factory.train selfplay --games 4000 --out bot_factory/lab/d1.npz
python -m bot_factory.train selfplay --games 4000 --out bot_factory/lab/d2.npz --league bot_factory/lab/w1.json
# --weights: pesi con cui gioca il Bot (default: quelli del gioco); --league: pesi di giri precedenti, usati per alcuni avversari
# --personal: quota di partite coi mazzi personali (default 0.5; 0 per weights.json, 1 per weights_personal.json)
```

Gioca partite tra Bot a 2, 3 e 4 giocatori (nel 70%, 15% e 15% dei casi) usando tutti i core tranne uno. Alla fine di ogni turno, dopo Schieramento e Battaglia e prima della pesca, registra lo stato con le sue 256 caratteristiche. A ogni stato si associa l'esito della partita: 1 se il giocatore di turno ha poi vinto, 0 altrimenti. Con `--personal` una parte delle partite si gioca coi mazzi personali: quattro su dieci pronti e gli altri casuali ma regolari, più qualche tappa della campagna a un avversario. Una partita che non finisce entro 240 turni (contando quelli di tutti i giocatori) vale 0 per tutti, così il modello non impara che conviene murarsi a oltranza.

Gli avversari non sono tutti copie identiche del Bot. Ogni posto al tavolo viene assegnato a caso:

| Quota | Chi gioca |
|---|---|
| 15% | pesi di un giro precedente, se si passa `--league` (altrimenti questa quota va agli stili) |
| 25% | i pesi attuali con uno **stile** di `STYLES` (aggressivo, difensivo, costruttore, a caccia di Orde): pesi aggiunti al giudizio del modello che lo spingono verso un certo modo di giocare |
| 45% | i pesi attuali con poco rumore sul giudizio |
| 8% | i pesi attuali con molto rumore |
| 7% | i pesi attuali, guardando una sola mossa alla volta e con molto rumore |

Tutti, tranne l'ultima quota, cercano con una profondità di due mosse, ma più stretta di quella del Difficile (4 × 5 alternative invece di 8 × 8), per risparmiare tempo. Senza questa varietà il Bot migliora contro sé stesso e si ferma lì (vedi [Cosa abbiamo imparato](#cosa-abbiamo-imparato)).

---

### Step 2 — Fit

```bash
python -m bot_factory.train fit --data bot_factory/lab/d3.npz bot_factory/lab/d2.npz bot_factory/lab/d1.npz --out bot_factory/lab/w4.json
python -m bot_factory.train fit --data bot_factory/lab/d1.npz --out bot_factory/lab/w1.json --hidden 0   # solo il lineare
python -m bot_factory.train fit --data bot_factory/lab/d5.npz --init bot_factory/lab/w4.json --out bot_factory/lab/w5.json   # ritocca w4
```

Addestra i due modelli sugli stati registrati nei file indicati, di solito quelli degli ultimi 3–4 giri:

- **regressione logistica**, ottimizzata con L-BFGS e regolarizzazione L2 = 1e-4 (`--l2`);
- **rete**, in numpy con Adam: batch da 512, L2 = 1e-3, 18 epoche (`--epochs`) con il passo dimezzato ogni 6. Alla fine si tengono i pesi dell'epoca con la log-loss migliore sugli stati di controllo.

Con `--init` la rete parte da quei pesi, con un passo più piccolo, invece che da zero: quando le caratteristiche non sono cambiate rende di più che rifarla da capo.

Gli stati di controllo (circa il 10%) non vengono estratti uno per uno ma a blocchi di 900 stati consecutivi, cioè una ventina di partite intere: perché, è spiegato in [Cosa abbiamo imparato](#cosa-abbiamo-imparato).

Il comando stampa la log-loss di controllo dei due modelli, accanto a quella di un modello che non guarda lo stato, e scrive un unico JSON. I pesi sono salvati **per nome di caratteristica**: un file di pesi resta utilizzabile anche dopo aver aggiunto carte o caratteristiche, e quelle nuove partono da zero.

---

### Step 2 bis — Media

```bash
python -m bot_factory.train mix --weights bot_factory/lab/w0.json bot_factory/lab/w3.json --out bot_factory/lab/s1.json
```

Fa la media di più file di pesi. Ha senso solo fra reti ritoccate dalla stessa partenza (`fit --init`), in cui i neuroni si corrispondono: la media attenua gli errori di ognuna e spesso gioca meglio di tutte e due.

---

### Step 3 — Arena

```bash
python -m bot_factory.train arena bot_factory/lab/w4.json engine/bot/weights.json --games 330
python -m bot_factory.train arena hard normal --games 330 --players 4      # un A contro tre B
python -m bot_factory.train arena bot_factory/lab/w5.json engine/bot/weights_personal.json --games 440 --decks personal
```

Fa giocare A contro B su tutti i core: A occupa a turno ciascun posto al tavolo, B tutti gli altri. Stampa vittorie, sconfitte e partite non concluse, e il tempo medio per turno di ciascuno. A e B possono essere:

- un file di pesi, giocato con la ricerca del Difficile (anche `pesi.json+aggressivo`: quei pesi con uno stile);
- un livello: `easy`, `normal`, `hard`;
- un livello con un rumore diverso, per esempio `normal@0.6`;
- `random`: un giocatore con un rumore così alto che, tra le mosse che il modello giudica migliori del fermarsi, sceglie praticamente a caso.

Con `--decks personal` ogni coppia di mazzi si gioca a posti invertiti, così un mazzo più forte o il cominciare per primi non favoriscono nessuno.

Con 330 partite l'errore standard è di circa 2,7 punti percentuali: differenze di uno o due punti tra un giro e l'altro sono rumore. Chi sceglie il migliore fra più candidati lo rimisuri su semi nuovi (`--seed`): il vincitore di una selezione è in parte fortunato, e di solito alla seconda misura scende.

Se i nuovi pesi battono i vecchi si fa un altro giro; quando restano intorno al 50% si copiano i migliori in `engine/bot/weights.json` o `weights_personal.json`.

---

### Step 4 — Taratura dei livelli

```bash
python -m bot_factory.train arena normal@0.6 easy --games 330
python -m bot_factory.train arena easy random --games 330
```

I tre livelli di `PROFILES` (in `engine/bot/play.py`) usano gli stessi pesi e differiscono per ampiezza della ricerca e per il rumore aggiunto al valore delle mosse (vedi [Livelli](#livelli)). Il rumore è espresso in logit del modello in uso, quindi lo stesso numero pesa diversamente con pesi diversi: dopo ogni riaddestramento i livelli vanno rimisurati con confronti come quelli qui sopra, puntando a distacchi simili a quelli della tabella in [Livelli](#livelli).

**Manutenzione:** quando cambiano le carte o le regole, i vecchi `.npz` non servono più (le colonne dipendono dalle carte), mentre i pesi sì: si riparte con `selfplay --weights` dai pesi attuali. Se cambia una regola di Battaglia, un effetto Orda o il Fossato, va cambiato anche `engine/bot/eval.py`, che ne ricalcola l'aritmetica senza passare dal motore. Il comando `prior` scrive invece pesi scelti a mano (solo per il lineare), per ripartire da zero.

---

## Livelli

| | Facile | Normale | Difficile |
|---|---|---|---|
| Ricerca | una mossa alla volta | due mosse: seguito delle 3 migliori, 4 alternative ciascuna | due mosse: seguito delle 8 migliori, 8 alternative ciascuna |
| Rumore sul valore delle mosse (logit) | 1,5 | 0,35 | 0 |
| Rumore sullo Schieramento (logit) | 0,75 | 0,175 | 0 |
| Magie | solo le 10 senza bersagli da combinare | tutte | tutte |
| Arena, spostamento di Cardo + Decumano | no | sì | sì |
| Magiscudo in risposta | 30% delle volte | 70% | sempre |

Il rumore è casuale e si aggiunge a ogni valutazione: un livello basso sbaglia in punti diversi a ogni partita, non ripete sempre lo stesso errore. Il rumore sceglie solo fra le mosse che fanno salire il valore dello stato, quindi nemmeno il Facile chiude il turno quando ha qualcosa di utile da fare.

Percentuale di vittorie di ogni livello contro quello sotto, col mazzo comune (330 partite a 2 giocatori):

```
Difficile contro Normale   ██████████████░░░░░░  68%
Normale   contro Facile    ██████████████████░░  92%
Facile    contro random    ██████████████░░░░░░  70%
```

Coi mazzi personali l'ordine resta lo stesso ma i distacchi cambiano: 60%, 86% e 81% (330 partite). Tra Difficile e Normale si accorcia anche perché ogni partita mette di fronte due mazzi diversi, e una parte dell'esito la decide il mazzo.

A 4 giocatori, col mazzo comune, un Difficile contro tre Normali vince il 58% delle partite (a parità di forza sarebbe il 25%); 2 partite su 220 non finiscono entro il limite di turni.

Tempi, misurati su un solo processo: il Difficile impiega in media 51 ms a turno a 2 giocatori (p95 128 ms) e 200 ms a 4 (p95 543 ms). Per i casi estremi c'è un tetto: dopo 3 secondi il Bot smette di guardare le seconde mosse, dopo 6 chiude la ricerca con la mossa migliore trovata fin lì. I tempi stampati da `arena` sono più alti, perché lì i processi in parallelo si contendono la CPU.

---

## Mazzi personali

`python -m bot_factory.decks` misura i mazzi pronti e le regole di `assets/data/decks.json`, sempre Bot contro Bot:

| Comando | Cosa misura |
|---|---|
| `arena` | girone tra i sei mazzi tematici, alternando chi comincia |
| `random` | mazzi casuali regolari: quanto pesa ogni carta sull'esito |
| `campaign` | quante volte un Bot Normale supera ogni tappa, col mazzo di partenza e con quelli tematici (`--stages ID…`: solo quelle) |
| `check` | se i mazzi pronti rispettano le regole |

Cosa è emerso (partite a 2 giocatori):

- **Cominciare vale molto.** Senza compensazione chi comincia vince il 72% delle partite tra Bot Normali. Con i Muri iniziali diversi (1 contro 3 per Bastione) e 1 Mana in più agli altri nei turni 3–6 scendeva al 51% quando è stata tarata; con i pesi attuali, che attaccano meglio, è al 58% (±1,4, 1256 partite) e tra i Difficili al 63% (±1,8, 718 partite). Nel mazzo comune, dove non c'è compensazione, tra Difficili è al 71%.
- **La dimensione conta poco.** Tra 30, 40, 50 e 60 carte le differenze sono piccole.
- **Nessuna carta è da vietare:** l'effetto di una copia in più sull'esito resta entro ±0,26 in log-odds.
- **I Nani da soli non reggono** (14–25% di vittorie): hanno Gittata 0 e si fermano davanti ai Fossati. Per questo il loro tema è affiancato dagli Umani.
- **I temi sono vicini ma non alla pari:** tra il 43% e il 56% con i Normali (±2,4), tra il 40% (Umani) e il 63% (Rogo) con i Difficili (±3,2). Con questi pesi la prima versione del mazzo degli Elfi, tutta Gittata, vinceva il 72%: per questo ora ha meno Eroi e qualche Orfeo.
- **Mescolare le Specie non sbilancia:** i mazzi casuali con una o due Specie vincono il 45% (±3,6) contro quelli con tre o quattro. La differenza è entro l'errore, quindi non serve un limite.
- **A secco la partita si blocca.** In tre o quattro, con 40 carte a testa, mazzo e scarti si svuotano e le carte restano sul tavolo come Muri: tra Difficili non finivano 15 partite su 100 (58 con i pesi di prima), in certe tappe una su quattro. Con `dry_walls` (chi non ha più carte da pescare scarta due Muri per Bastione) si scende allo 0–6%, come col mazzo comune.

Vittorie di un Bot Normale nelle tappe della campagna, in media fra mazzo di partenza e mazzo tematico (da 60 a 130 partite per tappa, errore di 4–7 punti; `×2` e `×3`: numero di avversari, `*`: deviazione):

```
Confini     sentinella 75   bivacco 91   locanda ×2 74   casello 88   fiera ×3* 53
Bosco       guado 82   sentiero ×2 75   radura ×3* 50   san_patrizio ×2 58
Officine    turno_di_notte 52   soci ×2 63   catena ×3* 40   von_reinhold 58
Scuole      nemoral 42   briny 56   disputa ×3 63   pyric 43   concilio ×3* 46
Barbacane   eracles ×2 52   assedio ×3 38   polemarcos 37   torneo ×3* 31
```

Queste misure dicono quanto rende un mazzo in mano a *questo* Bot: dopo un riaddestramento cambiano, anche di molto, e vanno rifatte.

---

## Cosa abbiamo imparato

Le misure di questa sezione vengono dai giri di addestramento passati e, tranne l'ultima, non sono riproducibili con i pesi attuali.

- **Un modello che prevede meglio non per forza gioca meglio.** La rete aveva una log-loss di controllo più bassa del lineare (0,45 contro 0,49 sullo stesso insieme), ma appena messa al suo posto perdeva: 35% di vittorie. Il motivo è che la ricerca sfrutta gli errori del modello: gli presenta stati diversi da quelli visti in addestramento, dove le sue stime sono meno affidabili, e sceglie proprio quelli che sopravvaluta. Si corregge con uno o due giri di self-play giocati con il modello nuovo (on-policy), così che impari anche dagli stati in cui lui stesso porta la partita: dopo, la rete batteva il lineare 62 a 38. È successo a ogni cambio di modello o di caratteristiche. Anche reti più grandi (48 e 64 neuroni) prevedevano meglio di quella da 32 ma non giocavano meglio.
- **Il controllo va fatto su partite intere.** Gli stati di una stessa partita si somigliano e hanno tutti lo stesso esito. Estraendo gli stati di controllo uno per uno, la rete imparava a memoria le partite e la log-loss di controllo scendeva lo stesso: 0,41 dichiarata, ma 0,45 su partite mai viste. Con gli stessi dati, il controllo su partite intere e una L2 più forte hanno portato i nuovi pesi dal 46% al 61% di vittorie contro quelli di partenza. Le altre log-loss citate in questa sezione sono state misurate col vecchio metodo.
- **Il self-play puro ristagna.** Il Bot migliorava contro sé stesso ma restava intorno al 60% contro il vecchio Difficile. Il salto al 70% è arrivato introducendo insieme avversari più vari (stili, versioni precedenti, meno rumore) e le caratteristiche per carta e per Specie, che permettono al modello di vedere, per esempio, che due Elfi sono a un passo da un'Orda o che una Recluta aspetta il suo Eroe. I giri successivi, senza altri cambiamenti, non hanno aggiunto nulla (49–54% contro il giro precedente).
- **Le etichette sono rumorose.** Ogni stato riceve come etichetta l'esito finale della partita (un ritorno Monte Carlo), che dipende anche da tutto ciò che succede dopo. Bastano comunque, perché le partite sono corte: a 2 giocatori durano in media una decina di turni a testa.
- **Il riaddestramento dopo Giulio, Arena e Vitalflusso**, il primo con il controllo su partite intere, ha prodotto pesi che battono i precedenti 417 a 243 a 2 giocatori e vincono il 57% delle partite da soli contro tre a 4 giocatori. Un giro in più non ha aggiunto nulla (48%).
- **Mazzo comune e mazzi personali vogliono pesi diversi.** I pesi addestrati su tutti e due i tipi di partita vincevano il 54% coi mazzi personali contro quelli di partenza, ma il 49% col mazzo comune: da qui i due file. L'ultimo giro, solo su mazzi personali, vince 354 a 289 contro i pesi di partenza; contro quelli del giro prima è alla pari (450 a 417 in due serie), segno che altri giri uguali non servono.
- **La media dei pesi aiuta, la rete rifatta da capo no.** Nessuna rete di questi giri, da sola, batteva nettamente i pesi di partenza (al massimo 51%); la media fra quella nuova e quella da cui era stata ritoccata (`fit --init`, poi `mix`) sì.
- **Chi vince una selezione è in parte fortunato.** Due volte il candidato migliore è sceso alla seconda misura, su semi nuovi: da 51% a 47% e da 54% a 48%.
- **Guardare anche le partite non finite.** Il 38% di pari in un'arena a 4 giocatori non parlava dei pesi ma di un difetto delle regole (vedi [Mazzi personali](#mazzi-personali)).
- **Dopo un cambio di carta i pesi nuovi partono indietro.** Quando l'Orda di Polemarco è passata da «per ogni tuo Umano» a «per ogni tuo Guerriero», si è ripartiti dai pesi attuali con tre giri da 4000 partite. Il secondo giro (il primo on-policy) perdeva ancora contro i pesi di partenza (46%), che con l'aritmetica di `eval.py` già aggiornata giocavano bene anche la regola nuova; solo il terzo, addestrato su tutti e tre i giri, è arrivato alla pari (52%) ed è stato adottato. Con quei pesi l'Orda di Polemarco, prima quasi mai attivata (1% delle partite a 4 giocatori), si attiva nel 33% e chi la usa vince quanto chi usa le altre Orde: un controllo che conviene ripetere ogni volta che si rinforza una carta.

**Limiti noti:** le misure sono tutte Bot contro Bot, nessuna contro giocatori umani. A 3–4 giocatori il valore è calcolato dal punto di vista di un solo giocatore e non tiene conto delle coalizioni. In partite di soli Difficili a 4 giocatori alcune non finiscono entro il limite di 240 turni (7 su 110 con i pesi attuali), perché i Bot si murano a vicenda; con un umano al tavolo non è stato misurato.

**Idee non provate:** etichette TD(λ) al posto dei ritorni Monte Carlo; mediare il valore su più rimescolamenti delle carte nascoste invece che su uno solo; una seconda uscita della rete che suggerisca quali mosse provare per prime, per allargare la ricerca a parità di tempo.
