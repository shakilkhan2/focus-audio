import asyncio
import base64
import logging
import mimetypes
import os
import shutil
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Dict, Optional
from urllib.parse import urlparse

import httpx
import yt_dlp
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("focusaudio")

CACHE_TTL_SECONDS = int(os.getenv("STREAM_CACHE_TTL", "900"))
MAX_CACHE_ENTRIES = int(os.getenv("MAX_CACHE_ENTRIES", "100"))
CHUNK_SIZE = 65536

EXT_MIME_MAP = {
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "mp3": "audio/mpeg",
    "mpeg": "audio/mpeg",
    "webm": "audio/webm",
    "ogg": "audio/ogg",
    "oga": "audio/ogg",
    "opus": "audio/ogg",
    "wav": "audio/wav",
    "aac": "audio/aac",
    "flac": "audio/flac",
}

FORMAT_SELECTOR = (
    "bestaudio[ext=m4a][protocol^=http]/"
    "bestaudio[acodec^=mp4a][protocol^=http]/"
    "bestaudio[ext=mp3][protocol^=http]/"
    "bestaudio[protocol^=http]/"
    "bestaudio/best"
)

CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Content-Type, Accept, Origin",
    "Access-Control-Expose-Headers": (
        "Content-Length, Content-Range, Accept-Ranges, Content-Type, "
        "X-Audio-Title, X-Audio-Author, X-Audio-Duration"
    ),
}


@dataclass
class ExtractedTrack:
    source_url: str
    stream_url: str
    title: str
    author: str
    duration: Optional[float]
    thumbnail: Optional[str]
    source_domain: str
    ext: str
    content_type: str
    protocol: str
    is_live: bool
    http_headers: Dict[str, str]
    extracted_at: float


class TrackCache:
    def __init__(self, ttl_seconds: int, max_entries: int) -> None:
        self.ttl_seconds = ttl_seconds
        self.max_entries = max_entries
        self._items: OrderedDict[str, ExtractedTrack] = OrderedDict()
        self._locks: Dict[str, asyncio.Lock] = {}
        self._global_lock = asyncio.Lock()

    async def get_lock(self, key: str) -> asyncio.Lock:
        async with self._global_lock:
            lock = self._locks.get(key)
            if lock is None:
                lock = asyncio.Lock()
                self._locks[key] = lock
            return lock

    def get(self, key: str) -> Optional[ExtractedTrack]:
        item = self._items.get(key)
        if item is None:
            return None
        if time.time() - item.extracted_at > self.ttl_seconds:
            self._items.pop(key, None)
            return None
        self._items.move_to_end(key)
        return item

    def set(self, key: str, track: ExtractedTrack) -> None:
        self._items[key] = track
        self._items.move_to_end(key)
        while len(self._items) > self.max_entries:
            self._items.popitem(last=False)

    def invalidate(self, key: str) -> None:
        self._items.pop(key, None)


track_cache = TrackCache(ttl_seconds=CACHE_TTL_SECONDS, max_entries=MAX_CACHE_ENTRIES)

app = FastAPI(
    title="FocusAudio Backend",
    description="Lightweight audio extraction and range-proxying server for FocusAudio.",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "HEAD", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=[
        "Content-Length",
        "Content-Range",
        "Accept-Ranges",
        "Content-Type",
        "X-Audio-Title",
        "X-Audio-Author",
        "X-Audio-Duration",
    ],
)


@app.exception_handler(HTTPException)
async def http_exception_handler(_request: Request, exc: HTTPException) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail},
        headers=CORS_HEADERS,
    )


def _resolve_cookiefile() -> Optional[str]:
    """Return a writable cookiefile path if user cookies are configured on Render."""
    writable_path = "/tmp/focusaudio-cookies.txt"

    b64_cookies = os.getenv("YTDLP_COOKIES_B64", "").strip()
    if b64_cookies:
        try:
            decoded = base64.b64decode(b64_cookies).decode("utf-8")
            with open(writable_path, "w", encoding="utf-8") as fh:
                fh.write(decoded)
            return writable_path
        except Exception as exc:
            logger.warning("Failed to decode YTDLP_COOKIES_B64: %s", exc)

    raw_cookies = os.getenv("YTDLP_COOKIES", "").strip()
    if raw_cookies:
        with open(writable_path, "w", encoding="utf-8") as fh:
            fh.write(raw_cookies)
        return writable_path

    for candidate in (os.getenv("YTDLP_COOKIES_PATH", "").strip(), "/etc/secrets/cookies.txt"):
        if candidate and os.path.isfile(candidate):
            try:
                shutil.copyfile(candidate, writable_path)
                return writable_path
            except OSError as exc:
                logger.warning("Failed to copy cookiefile %s: %s", candidate, exc)
                return candidate

    return None


def validate_url(raw_url: str) -> str:
    url = raw_url.strip()
    if not url:
        raise HTTPException(status_code=400, detail="Missing 'url' query parameter.")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise HTTPException(
            status_code=400,
            detail="Invalid URL. Only http:// and https:// URLs are supported.",
        )
    return url


def resolve_mime_type(ext: str, upstream_type: Optional[str] = None) -> str:
    clean_ext = (ext or "").lower().lstrip(".")
    if upstream_type:
        base_type = upstream_type.split(";")[0].strip().lower()
        if base_type.startswith("audio/") or base_type == "application/ogg":
            return base_type
    if clean_ext in EXT_MIME_MAP:
        return EXT_MIME_MAP[clean_ext]
    guessed, _ = mimetypes.guess_type(f"audio.{clean_ext}")
    if guessed and guessed.startswith("audio/"):
        return guessed
    return "audio/mp4"


def _run_ytdlp_extract(url: str) -> Dict[str, Any]:
    ydl_opts: Dict[str, Any] = {
        "format": FORMAT_SELECTOR,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "extract_flat": False,
        "skip_download": True,
        "geo_bypass": True,
        "nocheckcertificate": False,
        "socket_timeout": 20,
    }
    cookiefile = _resolve_cookiefile()
    if cookiefile:
        ydl_opts["cookiefile"] = cookiefile

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=False)
        if not info:
            raise ValueError("yt-dlp returned empty metadata.")
        if "entries" in info and info["entries"]:
            entries = [entry for entry in info["entries"] if entry]
            if not entries:
                raise ValueError("Playlist contained no playable entries.")
            info = entries[0]
        return info


async def _probe_direct_audio(url: str) -> Optional[ExtractedTrack]:
    headers = {"User-Agent": "Mozilla/5.0 (compatible; FocusAudio/1.0)"}
    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=15.0) as client:
            async with client.stream("GET", url, headers=headers) as resp:
                if resp.status_code >= 400:
                    return None
                ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                if not (ctype.startswith("audio/") or ctype == "application/ogg"):
                    return None
                parsed = urlparse(str(resp.url))
                filename = os.path.basename(parsed.path) or parsed.netloc
                ext = os.path.splitext(filename)[1].lstrip(".").lower() or "mp3"
                is_live = "content-length" not in resp.headers
                return ExtractedTrack(
                    source_url=url,
                    stream_url=str(resp.url),
                    title=filename,
                    author=parsed.netloc,
                    duration=None,
                    thumbnail=None,
                    source_domain=parsed.netloc.removeprefix("www."),
                    ext=ext,
                    content_type=ctype,
                    protocol="https",
                    is_live=is_live,
                    http_headers=headers,
                    extracted_at=time.time(),
                )
    except httpx.HTTPError:
        return None


async def extract_track(url: str, force_refresh: bool = False) -> ExtractedTrack:
    if not force_refresh:
        cached = track_cache.get(url)
        if cached is not None:
            return cached

    lock = await track_cache.get_lock(url)
    async with lock:
        if not force_refresh:
            cached = track_cache.get(url)
            if cached is not None:
                return cached

        try:
            info = await asyncio.to_thread(_run_ytdlp_extract, url)
        except yt_dlp.utils.DownloadError as exc:
            direct = await _probe_direct_audio(url)
            if direct is not None:
                track_cache.set(url, direct)
                return direct
            logger.warning("yt-dlp failed for %s: %s", url, exc)
            err_text = str(exc)
            if "not a bot" in err_text.lower() or "sign in to confirm" in err_text.lower():
                raise HTTPException(
                    status_code=422,
                    detail=(
                        "YouTube blocked this cloud server IP with a sign-in/bot check. "
                        "Add your Netscape cookies.txt as a Render Secret File (/etc/secrets/cookies.txt) "
                        "or YTDLP_COOKIES_B64 env var to authenticate requests."
                    ),
                ) from exc
            raise HTTPException(
                status_code=422,
                detail=f"Could not extract an audio stream from this URL: {exc}",
            ) from exc
        except Exception as exc:
            logger.exception("Unexpected extraction error for %s", url)
            raise HTTPException(
                status_code=500,
                detail=f"Extraction failed: {exc}",
            ) from exc

        stream_url = info.get("url")
        if not stream_url:
            formats = info.get("formats") or []
            audio_formats = [
                f for f in formats if f.get("url") and f.get("acodec") not in (None, "none")
            ]
            if audio_formats:
                chosen = audio_formats[-1]
                stream_url = chosen["url"]
                info.setdefault("ext", chosen.get("ext", "m4a"))
                info.setdefault("protocol", chosen.get("protocol", "https"))
                info.setdefault("http_headers", chosen.get("http_headers", {}))

        if not stream_url:
            raise HTTPException(
                status_code=422,
                detail="No playable audio stream URL was found for this link.",
            )

        parsed_source = urlparse(url)
        ext = (info.get("ext") or "m4a").lower()
        protocol = (info.get("protocol") or "https").lower()
        is_live = bool(info.get("is_live"))
        duration = info.get("duration")
        if duration is not None:
            try:
                duration = float(duration)
            except (TypeError, ValueError):
                duration = None

        raw_headers = info.get("http_headers") or {}
        safe_headers = {str(k): str(v) for k, v in raw_headers.items()}
        safe_headers.setdefault(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        )

        track = ExtractedTrack(
            source_url=url,
            stream_url=stream_url,
            title=str(info.get("title") or info.get("id") or parsed_source.netloc),
            author=str(
                info.get("uploader")
                or info.get("channel")
                or info.get("artist")
                or parsed_source.netloc.removeprefix("www.")
            ),
            duration=duration,
            thumbnail=info.get("thumbnail"),
            source_domain=parsed_source.netloc.removeprefix("www."),
            ext=ext,
            content_type=resolve_mime_type(ext),
            protocol=protocol,
            is_live=is_live,
            http_headers=safe_headers,
            extracted_at=time.time(),
        )
        track_cache.set(url, track)
        return track


def _is_hls_stream(track: ExtractedTrack) -> bool:
    return "m3u8" in track.protocol or track.stream_url.split("?")[0].lower().endswith(".m3u8")


async def _stream_via_ffmpeg(track: ExtractedTrack) -> StreamingResponse:
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error"]
    if track.http_headers:
        header_lines = "".join(f"{k}: {v}\r\n" for k, v in track.http_headers.items())
        cmd.extend(["-headers", header_lines])
    cmd.extend(
        [
            "-i",
            track.stream_url,
            "-vn",
            "-acodec",
            "libmp3lame",
            "-b:a",
            "192k",
            "-f",
            "mp3",
            "pipe:1",
        ]
    )

    process = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )

    async def iter_ffmpeg():
        try:
            assert process.stdout is not None
            while True:
                chunk = await process.stdout.read(CHUNK_SIZE)
                if not chunk:
                    break
                yield chunk
        finally:
            if process.returncode is None:
                process.kill()
            await process.wait()

    headers = {
        **CORS_HEADERS,
        "Cache-Control": "no-store",
        "Content-Type": "audio/mpeg",
    }
    return StreamingResponse(iter_ffmpeg(), status_code=200, media_type="audio/mpeg", headers=headers)


@app.get("/")
@app.get("/health")
async def health() -> JSONResponse:
    return JSONResponse(
        content={"status": "ok", "service": "FocusAudio Backend"},
        headers=CORS_HEADERS,
    )


@app.get("/api/info")
async def get_info(url: str = Query(..., description="Media or webpage URL")) -> JSONResponse:
    clean_url = validate_url(url)
    track = await extract_track(clean_url)
    return JSONResponse(
        content={
            "title": track.title,
            "author": track.author,
            "duration": track.duration,
            "thumbnail": track.thumbnail,
            "source": track.source_domain,
            "content_type": "audio/mpeg" if _is_hls_stream(track) else track.content_type,
            "ext": "mp3" if _is_hls_stream(track) else track.ext,
            "is_live": track.is_live,
        },
        headers=CORS_HEADERS,
    )


@app.api_route("/api/stream", methods=["GET", "HEAD", "OPTIONS"])
async def stream_audio(
    request: Request,
    url: str = Query(..., description="Media or webpage URL to extract and stream"),
):
    if request.method == "OPTIONS":
        return Response(status_code=204, headers=CORS_HEADERS)

    clean_url = validate_url(url)
    track = await extract_track(clean_url)

    if _is_hls_stream(track):
        if request.method == "HEAD":
            return Response(
                status_code=200,
                headers={**CORS_HEADERS, "Content-Type": "audio/mpeg"},
            )
        return await _stream_via_ffmpeg(track)

    range_header = request.headers.get("range")
    timeout = httpx.Timeout(connect=15.0, read=60.0, write=30.0, pool=15.0)

    for attempt in range(2):
        upstream_headers = dict(track.http_headers)
        if range_header:
            upstream_headers["Range"] = range_header

        client = httpx.AsyncClient(follow_redirects=True, timeout=timeout)
        stream_ctx = client.stream(request.method, track.stream_url, headers=upstream_headers)
        try:
            upstream_resp = await stream_ctx.__aenter__()
        except httpx.HTTPError as exc:
            await client.aclose()
            if attempt == 0:
                track_cache.invalidate(clean_url)
                track = await extract_track(clean_url, force_refresh=True)
                continue
            raise HTTPException(
                status_code=502,
                detail=f"Failed to connect to upstream audio stream: {exc}",
            ) from exc

        if upstream_resp.status_code in (403, 410) and attempt == 0:
            await stream_ctx.__aexit__(None, None, None)
            await client.aclose()
            track_cache.invalidate(clean_url)
            track = await extract_track(clean_url, force_refresh=True)
            continue

        if upstream_resp.status_code >= 400:
            status = upstream_resp.status_code
            await stream_ctx.__aexit__(None, None, None)
            await client.aclose()
            raise HTTPException(
                status_code=502 if status >= 500 else status,
                detail=f"Upstream audio host returned HTTP {status}.",
            )

        content_type = resolve_mime_type(track.ext, upstream_resp.headers.get("content-type"))
        response_headers: Dict[str, str] = {
            **CORS_HEADERS,
            "Content-Type": content_type,
            "Accept-Ranges": upstream_resp.headers.get("accept-ranges", "bytes"),
            "Cache-Control": "no-cache",
        }
        if "content-length" in upstream_resp.headers:
            response_headers["Content-Length"] = upstream_resp.headers["content-length"]
        if "content-range" in upstream_resp.headers:
            response_headers["Content-Range"] = upstream_resp.headers["content-range"]

        if request.method == "HEAD":
            status_code = upstream_resp.status_code
            await stream_ctx.__aexit__(None, None, None)
            await client.aclose()
            return Response(status_code=status_code, headers=response_headers)

        async def iter_upstream():
            try:
                async for chunk in upstream_resp.aiter_bytes(chunk_size=CHUNK_SIZE):
                    if chunk:
                        yield chunk
            except httpx.HTTPError as err:
                logger.debug("Upstream stream interrupted: %s", err)
            finally:
                await stream_ctx.__aexit__(None, None, None)
                await client.aclose()

        return StreamingResponse(
            iter_upstream(),
            status_code=upstream_resp.status_code,
            media_type=content_type,
            headers=response_headers,
        )

    raise HTTPException(status_code=502, detail="Unable to stream audio after retry.")
