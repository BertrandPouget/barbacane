/**
 * audio.js — Musica di sottofondo di Barbacane.
 *
 * La musica è spenta di default e parte solo da un gesto del giocatore: il file
 * pesa ~6 MB e, con preload="none" negli index.html, lo scarica solo chi la
 * accende. L'accensione vale per la sessione; il volume resta salvato nel browser.
 *
 * Sul mobile il pulsante #btn-music-toggle accende e spegne la musica; sul
 * desktop è l'ingranaggio delle impostazioni (init({ toggle: false })), che la
 * comanda con setOn/setVolume.
 */

const BgMusic = (() => {

  // Il cursore va da 0 a 100 a scatti di STEP (lo stesso step del cursore negli
  // index.html); il volume vero cresce col quadrato (l'orecchio sente in modo
  // logaritmico) fino a MAX_VOLUME. 50 = il vecchio volume fisso 0,05.
  const MAX_VOLUME = 0.2;
  const STEP = 10;
  const DEFAULT_LEVEL = 50;
  const STORAGE_KEY = 'barbacane-volume';

  let audioEl = null;
  let btn = null;
  let wanted = false;
  let level = DEFAULT_LEVEL;
  const listeners = [];

  function init(opts = {}) {
    audioEl = document.getElementById('bgm-audio');
    if (!audioEl) return;

    try {
      const saved = parseInt(localStorage.getItem(STORAGE_KEY), 10);
      if (!isNaN(saved)) level = Math.max(0, Math.min(100, Math.round(saved / STEP) * STEP));
    } catch (e) {}
    applyVolume();
    audioEl.muted = false;

    audioEl.addEventListener('error', () => report('caricamento fallito', audioEl.error));

    if (opts.toggle !== false) {
      btn = document.getElementById('btn-music-toggle');
      if (btn) {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          setOn(!wanted);
        });
        updateButton();
      }
    }
  }

  function applyVolume() {
    audioEl.volume = MAX_VOLUME * (level / 100) ** 2;
  }

  function attemptPlay(origin) {
    audioEl.muted = false;
    const promise = audioEl.play();
    if (promise && promise.catch) promise.catch(err => report('play() rifiutato — ' + origin, err));
  }

  function setOn(on) {
    if (!audioEl) return;
    wanted = on;
    if (on) {
      attemptPlay('pulsante musica');
    } else {
      audioEl.pause();
    }
    updateButton();
    notify();
  }

  /** Livello del cursore, 0–100. */
  function setVolume(value) {
    if (!audioEl) return;
    level = Math.max(0, Math.min(100, Math.round(value / STEP) * STEP));
    applyVolume();
    try { localStorage.setItem(STORAGE_KEY, String(level)); } catch (e) {}
    notify();
  }

  function isOn() { return wanted; }
  function getVolume() { return level; }
  function onChange(fn) { listeners.push(fn); }
  function notify() { listeners.forEach(fn => fn()); }

  function updateButton() {
    if (!btn) return;
    // Simbolo piatto (nessuna emoji): acceso/spento si legge dal colore, non dal glifo.
    btn.textContent = '♪';
    btn.classList.toggle('muted', !wanted);
  }

  // Se l'audio non parte, il motivo va detto invece di essere ingoiato in silenzio.
  function report(what, err) {
    console.warn('[Barbacane musica]', what, err ? (err.name || 'codice ' + err.code) : '',
      err && err.message ? err.message : '', {
        muted: audioEl.muted,
        volume: audioEl.volume,
        paused: audioEl.paused,
        readyState: audioEl.readyState,
        networkState: audioEl.networkState,
        src: audioEl.currentSrc,
        supportoOgg: audioEl.canPlayType('audio/ogg; codecs="vorbis"') || '(nessuno)',
      });
  }

  return { init, setOn, isOn, setVolume, getVolume, onChange };
})();
