"""
Entry point FastAPI di Barbacane.
Serve sia il backend (API/WebSocket) che i file statici del frontend.
"""

import asyncio
import hashlib
import logging
import os
import re
from urllib.parse import parse_qs
from fastapi import FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from server.storage import init_db, cleanup_games
from server.campaign_routes import router as campaign_router
from server.routes import router

logger = logging.getLogger("barbacane")

app = FastAPI(
    title="Barbacane",
    description="Gioco di carte fantasy multiplayer online",
    version="0.1.0",
)

# Comprime al volo le risposte di testo (HTML, JS, CSS, JSON): la banda in uscita
# di Render è limitata. Immagini e audio sono già compressi e non ci guadagnano.
app.add_middleware(GZipMiddleware, minimum_size=1000)

# Il sito risponde sia sul dominio sia sull'indirizzo di Render: le pagine
# aperte da onrender.com vengono rimandate a barbacane.quest, così Google
# indicizza un solo indirizzo. Vale solo per il servizio di produzione: un deploy
# di prova ha un altro nome su onrender.com e deve restare raggiungibile.
# /health risponde ovunque (lo chiamano il cron-job esterno che tiene sveglio
# Render e i client).
_CANONICAL_HOST = "barbacane.quest"
_PRODUCTION_RENDER_HOST = "barbacane-online.onrender.com"


@app.middleware("http")
async def _redirect_to_canonical_host(request: Request, call_next):
    host = request.headers.get("host", "").split(":")[0]
    if (host == _PRODUCTION_RENDER_HOST and request.method in ("GET", "HEAD")
            and request.url.path != "/health"):
        url = request.url.replace(scheme="https", hostname=_CANONICAL_HOST, port=None)
        return RedirectResponse(str(url), status_code=301)
    return await call_next(request)


_CLEANUP_INTERVAL_SECONDS = 5 * 60


async def _cleanup_loop():
    """Elimina periodicamente le partite ferme da giorni (vedi cleanup_games)."""
    while True:
        try:
            deleted = await asyncio.to_thread(cleanup_games)
            if deleted:
                logger.info("[cleanup] Eliminate %d partite finite/abbandonate", deleted)
        except Exception as e:
            logger.error("[cleanup] Errore: %s", e)
        await asyncio.sleep(_CLEANUP_INTERVAL_SECONDS)


# Inizializza il database al primo avvio
@app.on_event("startup")
async def startup():
    from server.storage import IS_POSTGRES

    # Riusa l'handler/formatter di Uvicorn per allineare lo stile dei nostri
    # log ("INFO:     msg") a quello delle righe stampate da Uvicorn stesso,
    # invece del formato di default di basicConfig ("INFO:barbacane:msg").
    # Configurato sul root logger cosi' ne beneficiano anche i logger creati
    # con getLogger(__name__) altrove nel progetto (es. server/routes.py).
    uvicorn_logger = logging.getLogger("uvicorn")
    root_logger = logging.getLogger()
    if uvicorn_logger.handlers:
        root_logger.handlers = uvicorn_logger.handlers
    root_logger.setLevel(logging.INFO)

    logger.info("[storage] Backend attivo: %s", "POSTGRES (Neon)" if IS_POSTGRES else "SQLITE (locale/effimero)")
    init_db()
    asyncio.create_task(_cleanup_loop())


# Keep-alive: il client lo chiama periodicamente via HTTP per evitare che
# Render consideri inattivo il servizio (il traffico WebSocket non conta).
@app.get("/health")
async def health():
    return {"status": "ok"}


# Endpoint API e WebSocket
app.include_router(router, prefix="")
app.include_router(campaign_router)


# Percorsi
_FRONTEND_DIR = os.path.join(os.path.dirname(__file__), "frontend")
_ASSETS_DIR       = os.path.join(os.path.dirname(__file__), "assets")
_CARD_IMAGES_DIR  = os.path.join(os.path.dirname(__file__), "card_factory", "output")

# --- Cache busting -----------------------------------------------------------
# Senza questi accorgimenti il browser continua a mostrare CSS, immagini e carte
# della visita precedente finche' non gli si svuota la cache a mano: banale da
# fare su desktop (Ctrl+F5), scomodo su mobile e impossibile da chiedere a chi
# gioca. CSS e JS vengono quindi serviti con un ?v=<impronta di frontend/> che
# cambia da solo a ogni modifica. Le immagini delle carte, numerose e riscaricate
# a ogni visita, hanno a loro volta un ?v=<impronta di card_factory/output/>:
# negli HTML e nei CSS lo aggiunge il server, nel JS CardArt.imageUrl (che legge
# la versione dal <meta name="card-images-version"> messo qui negli HTML).
# Audio, dati e immagini senza ?v= hanno un Cache-Control che impone la
# rivalidazione (ETag -> 304 quando il file non e' cambiato).

_VERSIONED_REF = re.compile(r'\b(href|src)="(?!https?:|//|data:)([^"?#]+\.(?:css|js))"')
_CARD_IMAGE_REF = re.compile(r"""(?<=["'(])(/card_images/[^"'()?#]+\.webp)(?=["')])""")
_LONG_CACHE = "public, max-age=31536000, immutable"

# L'impronta delle carte e' sul contenuto, non sulle date: a ogni deploy Render
# riclona il repository e le date cambiano tutte, mentre cosi' chi torna dopo un
# deploy che non tocca le carte le ritrova in cache. Il contenuto si rilegge solo
# quando nome, data o dimensione di un file cambiano.
_card_version = {"stat": None, "hash": ""}


def _card_images_version() -> str:
    stats = []
    for root, _dirs, files in os.walk(_CARD_IMAGES_DIR):
        for name in files:
            if name.endswith(".webp"):
                path = os.path.join(root, name)
                st = os.stat(path)
                stats.append((path, st.st_mtime_ns, st.st_size))
    stats.sort()
    if stats != _card_version["stat"]:
        h = hashlib.md5()
        for path, _mtime, _size in stats:
            h.update(os.path.relpath(path, _CARD_IMAGES_DIR).replace(os.sep, "/").encode())
            with open(path, "rb") as f:
                h.update(f.read())
        _card_version.update(stat=stats, hash=h.hexdigest()[:10] if stats else "")
    return _card_version["hash"]


def _version_card_images(text: str) -> str:
    """Aggiunge ?v= agli indirizzi delle immagini delle carte in un HTML o un CSS."""
    v = _card_images_version()
    return _CARD_IMAGE_REF.sub(rf"\1?v={v}", text) if v else text


def _asset_version() -> str:
    """Impronta di frontend/ (nome + mtime + dimensione di ogni file) e delle carte.

    Le carte ci entrano perche' i CSS, tenuti in cache a lungo, contengono
    indirizzi di carte con la loro versione: se cambiano le carte, cambia il CSS.
    """
    h = hashlib.md5(_card_images_version().encode())
    for root, _dirs, files in os.walk(_FRONTEND_DIR):
        for name in sorted(files):
            try:
                st = os.stat(os.path.join(root, name))
            except OSError:
                continue
            h.update(f"{name}:{st.st_mtime_ns}:{st.st_size};".encode())
    return h.hexdigest()[:10]


def _serve_html(path: str, status_code: int = 200) -> HTMLResponse:
    """Serve un index.html marcando CSS e JS con la versione corrente.

    L'HTML stesso non va mai cacheato senza rivalidare, altrimenti il browser
    non vedrebbe mai i ?v= aggiornati e il meccanismo si morderebbe la coda.
    """
    with open(path, encoding="utf-8") as f:
        html = f.read()
    html = _VERSIONED_REF.sub(rf'\1="\2?v={_asset_version()}"', html)
    html = _version_card_images(html)
    meta = f'  <meta name="card-images-version" content="{_card_images_version()}" />\n</head>'
    html = html.replace("</head>", meta, 1)
    return HTMLResponse(html, status_code=status_code, headers={"Cache-Control": "no-cache"})


class _RevalidatingStatic(StaticFiles):
    """StaticFiles che chiede al browser di rivalidare prima di riusare la copia in cache.

    Una richiesta con ?v= (le immagini delle carte) indica gia' la versione del
    file: quella resta in cache a lungo.
    """

    def file_response(self, full_path, stat_result, scope, status_code=200):
        response = super().file_response(full_path, stat_result, scope, status_code)
        versioned = "v" in parse_qs(scope.get("query_string", b"").decode("latin-1"))
        response.headers["Cache-Control"] = _LONG_CACHE if versioned else "no-cache"
        return response


# Espone /assets/ al frontend (data/cards.json, images/, sounds/, rules/)
app.mount("/assets", _RevalidatingStatic(directory=_ASSETS_DIR), name="assets")

# Espone le immagini delle carte (card_factory/output/) se disponibili
if os.path.isdir(_CARD_IMAGES_DIR):
    app.mount("/card_images", _RevalidatingStatic(directory=_CARD_IMAGES_DIR), name="card_images")

# Icone che browser e crawler cercano da soli nella radice del sito. L'icona iOS
# non è dichiarata nelle pagine (vedi il commento in index.html) e Safari la trova qui.
_ROOT_ICONS = {
    "favicon.ico":          os.path.join(_ASSETS_DIR, "images", "logos", "favicon.ico"),
    "apple-touch-icon.png": os.path.join(_ASSETS_DIR, "images", "logos", "logo_app.png"),
}


# SPA catch-all: serve file statici se esistono (desktop/, mobile/, shared/,
# manifest/robots/sitemap), altrimenti frontend/desktop/index.html.
# Anche HEAD: alcuni crawler e strumenti controllano le pagine così.
@app.api_route("/", methods=["GET", "HEAD"])
@app.api_route("/{full_path:path}", methods=["GET", "HEAD"])
async def serve_spa(request: Request, full_path: str = ""):
    # Frontend mobile: /m (o /mobile) → frontend/mobile/index.html
    if full_path in ("m", "m/", "mobile", "mobile/"):
        return _serve_html(os.path.join(_FRONTEND_DIR, "mobile", "index.html"))
    if full_path in _ROOT_ICONS:
        return FileResponse(_ROOT_ICONS[full_path], headers={"Cache-Control": "no-cache"})
    # Se è un file che esiste nel frontend dir, servilo direttamente
    candidate = os.path.join(_FRONTEND_DIR, full_path)
    if full_path and os.path.isfile(candidate):
        if full_path.endswith(".html"):
            return _serve_html(candidate)
        # Un ?v= nell'URL identifica gia' questa versione del file: puo' restare
        # in cache a lungo, e una modifica arriva con un ?v= diverso. Senza ?v=
        # (richiesta diretta, link vecchio) si ricade sulla rivalidazione.
        cache = _LONG_CACHE if request.query_params.get("v") else "no-cache"
        if full_path.endswith(".css"):
            with open(candidate, encoding="utf-8") as f:
                css = _version_card_images(f.read())
            return Response(css, media_type="text/css", headers={"Cache-Control": cache})
        return FileResponse(candidate, headers={"Cache-Control": cache})
    # Altrimenti il client desktop. Un indirizzo inesistente mostra comunque il gioco,
    # ma con 404: con 200 Google lo prenderebbe per una copia della home, e chi cerca
    # un file (es. /apple-touch-icon-precomposed.png) riceverebbe HTML.
    desktop = os.path.join(_FRONTEND_DIR, "desktop", "index.html")
    return _serve_html(desktop, status_code=200 if not full_path else 404)


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", 8000))
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=True)
