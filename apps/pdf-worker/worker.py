"""
Sandboxed Python PDF Processing Worker (Railway Production Pipeline)

Consumes jobs from Railway Managed Redis (`BRPOP foliosync:pdf:ingest`):
1. Downloads raw uploaded PDF from Railway Storage Bucket (native SigV4, zero AWS SDK)
2. Strips embedded JavaScript/launch actions (pikepdf) & linearizes for Fast Web View (qpdf)
3. Extracts accurate per-page dimensions & text geometry (PyMuPDF / fitz)
4. Uploads sanitized linearized PDF back to Railway Storage Bucket
5. Marks `document_revisions` row `READY` (or `FAILED`) in Railway Managed PostgreSQL
"""

from __future__ import annotations

import datetime
import hashlib
import hmac
import json
import os
import signal
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

import pymupdf as fitz
import pikepdf  # type: ignore[import-not-found]

QUEUE_KEY = "foliosync:pdf:ingest"
EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"


def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _bucket_request(method: str, storage_key: str, body: bytes | None = None) -> bytes:
    """Native SigV4 request against Railway Storage Bucket (zero boto3/AWS SDK)."""
    bucket = (
        os.environ.get("RAILWAY_BUCKET_NAME")
        or os.environ.get("BUCKET")
        or os.environ.get("AWS_S3_BUCKET_NAME")
        or ""
    )
    endpoint = (
        os.environ.get("RAILWAY_BUCKET_ENDPOINT")
        or os.environ.get("ENDPOINT")
        or os.environ.get("AWS_ENDPOINT_URL")
        or ""
    )
    region = (
        os.environ.get("RAILWAY_BUCKET_REGION")
        or os.environ.get("REGION")
        or os.environ.get("AWS_DEFAULT_REGION")
        or "auto"
    )
    access_key = (
        os.environ.get("RAILWAY_BUCKET_ACCESS_KEY_ID")
        or os.environ.get("ACCESS_KEY_ID")
        or os.environ.get("AWS_ACCESS_KEY_ID")
        or ""
    )
    secret_key = (
        os.environ.get("RAILWAY_BUCKET_SECRET_ACCESS_KEY")
        or os.environ.get("SECRET_ACCESS_KEY")
        or os.environ.get("AWS_SECRET_ACCESS_KEY")
        or ""
    )
    prefix = (os.environ.get("RAILWAY_BUCKET_PREFIX") or "pdfs").strip("/")
    url_style = (os.environ.get("RAILWAY_BUCKET_URL_STYLE") or "virtual-hosted").lower()

    if not (bucket and endpoint and access_key and secret_key):
        raise RuntimeError("Railway Storage Bucket credentials are not configured on pdf-worker")

    parsed = urllib.parse.urlparse(endpoint)
    safe_key = f"{prefix}/{storage_key}" if prefix else storage_key
    encoded_key = "/".join(urllib.parse.quote(seg, safe="") for seg in safe_key.split("/"))

    if url_style == "path":
        host = parsed.netloc
        canonical_uri = f"/{urllib.parse.quote(bucket, safe='')}/{encoded_key}"
    else:
        hostname = parsed.hostname or ""
        if not hostname.startswith(f"{bucket}."):
            hostname = f"{bucket}.{hostname}"
        host = f"{hostname}:{parsed.port}" if parsed.port else hostname
        canonical_uri = f"/{encoded_key}"

    url = f"{parsed.scheme}://{host}{canonical_uri}"
    now = datetime.datetime.now(datetime.timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body).hexdigest() if body is not None else EMPTY_SHA256

    canonical_headers = (
        f"host:{host}\n"
        f"x-amz-content-sha256:{payload_hash}\n"
        f"x-amz-date:{amz_date}\n"
    )
    signed_headers = "host;x-amz-content-sha256;x-amz-date"
    canonical_request = "\n".join(
        [method, canonical_uri, "", canonical_headers, signed_headers, payload_hash]
    )
    credential_scope = f"{date_stamp}/{region}/s3/aws4_request"
    string_to_sign = "\n".join(
        [
            "AWS4-HMAC-SHA256",
            amz_date,
            credential_scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ]
    )

    k_date = _hmac_sha256(f"AWS4{secret_key}".encode("utf-8"), date_stamp)
    k_region = _hmac_sha256(k_date, region)
    k_service = _hmac_sha256(k_region, "s3")
    k_signing = _hmac_sha256(k_service, "aws4_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    headers = {
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
        "Authorization": (
            f"AWS4-HMAC-SHA256 Credential={access_key}/{credential_scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
    }
    if body is not None:
        headers["Content-Type"] = "application/pdf"

    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=120) as resp:
        return resp.read()


def sanitize_and_linearize_pdf(input_path: Path, output_path: Path) -> dict[str, Any]:
    """Strips embedded PDF JavaScript/launch actions and linearizes via qpdf."""
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
        cleaned_path = Path(tmp.name)

    try:
        with pikepdf.open(input_path) as pdf:
            if "/OpenAction" in pdf.Root:
                del pdf.Root["/OpenAction"]
            if "/AA" in pdf.Root:
                del pdf.Root["/AA"]
            if "/Names" in pdf.Root and "/JavaScript" in pdf.Root["/Names"]:
                del pdf.Root["/Names"]["/JavaScript"]
            for page in pdf.pages:
                if "/AA" in page:
                    del page["/AA"]
            pdf.save(cleaned_path, linearize=True)

        try:
            subprocess.run(
                ["qpdf", "--linearize", str(cleaned_path), str(output_path)],
                check=True,
                capture_output=True,
                timeout=120,
            )
        except (FileNotFoundError, subprocess.TimeoutExpired, subprocess.CalledProcessError):
            # pikepdf already saved a linearized, JS-stripped PDF
            output_path.write_bytes(cleaned_path.read_bytes())

        raw_bytes = output_path.read_bytes()
        sha256 = hashlib.sha256(raw_bytes).hexdigest()
        page_index = extract_page_geometry_and_text(output_path)

        return {
            "sha256": sha256,
            "byte_size": len(raw_bytes),
            "page_count": len(page_index),
            "page_dimensions": [
                {"width": p["width"], "height": p["height"]} for p in page_index
            ],
            "page_hashes": [p["pageHash"] for p in page_index],
            "pages": page_index,
        }
    finally:
        cleaned_path.unlink(missing_ok=True)


def extract_page_geometry_and_text(pdf_path: Path) -> list[dict[str, Any]]:
    """Extracts page CropBox dimensions, word counts, and perceptual+text SHA-256 hashes."""
    pages_meta: list[dict[str, Any]] = []
    with fitz.open(pdf_path) as doc:
        for idx, page_obj in enumerate(doc):
            page: Any = page_obj
            rect = page.rect
            words = page.get_text("words")
            # Visual thumbnail + extracted text fingerprint accurately detects both text
            # and diagram/image edits without false positives from PDF object renumbering.
            pix = page.get_pixmap(dpi=36, colorspace=fitz.csGRAY, alpha=False)
            h = hashlib.sha256()
            h.update(f"{round(rect.width)}x{round(rect.height)}:{page.rotation}:".encode("utf-8"))
            h.update(str(page.get_text("text")).encode("utf-8"))
            h.update(bytes(pix.samples))
            pages_meta.append(
                {
                    "pageIndex": idx,
                    "width": float(rect.width),
                    "height": float(rect.height),
                    "rotation": int(page.rotation),
                    "wordCount": len(words),
                    "pageHash": h.hexdigest(),
                }
            )
    return pages_meta


def _read_blob(storage_key: str, volume_mount: str | None) -> bytes:
    if volume_mount:
        blob_path = Path(volume_mount) / "blobs" / storage_key
        if not blob_path.exists():
            blob_path = Path(volume_mount) / storage_key
        return blob_path.read_bytes()
    return _bucket_request("GET", storage_key)


def process_ingest_job(job: dict[str, Any], pg_conn: Any) -> None:
    revision_id = job["revisionId"]
    storage_key = job["storageKey"]
    previous_revision_id = job.get("previousRevisionId")
    explicit_changed_pages = job.get("explicitChangedPages")
    volume_mount = os.environ.get("RAILWAY_VOLUME_MOUNT_PATH") or os.environ.get("STORAGE_DIR")

    with tempfile.TemporaryDirectory() as tmpdir:
        raw_path = Path(tmpdir) / "raw.pdf"
        clean_path = Path(tmpdir) / "clean.pdf"

        raw_path.write_bytes(_read_blob(storage_key, volume_mount))

        meta = sanitize_and_linearize_pdf(raw_path, clean_path)
        sanitized_bytes = clean_path.read_bytes()
        sanitized_key = f"{meta['sha256']}.pdf"

        if volume_mount:
            target_dir = Path(volume_mount) / "blobs"
            target_dir.mkdir(parents=True, exist_ok=True)
            (target_dir / sanitized_key).write_bytes(sanitized_bytes)
        else:
            _bucket_request("PUT", sanitized_key, sanitized_bytes)

        # Compute changed pages relative to the previous revision (for per-page version carousel)
        changed_pages: list[int] = []
        if isinstance(explicit_changed_pages, list):
            changed_pages = sorted({int(p) for p in explicit_changed_pages if int(p) >= 0})
        elif previous_revision_id:
            prev_hashes: list[str] = []
            prev_storage_key: str | None = None
            with pg_conn.cursor() as cur:
                cur.execute(
                    "SELECT storage_key, page_hashes FROM document_revisions WHERE id = %s LIMIT 1",
                    (previous_revision_id,),
                )
                prev_row = cur.fetchone()
                if prev_row:
                    prev_storage_key = prev_row[0]
                    if isinstance(prev_row[1], list) and len(prev_row[1]) > 0:
                        prev_hashes = [str(x) for x in prev_row[1]]

            # Backfill hashes on-the-fly for older Rev 1 uploads that predated migration 0005
            if not prev_hashes and prev_storage_key:
                prev_path = Path(tmpdir) / "prev.pdf"
                prev_path.write_bytes(_read_blob(prev_storage_key, volume_mount))
                prev_meta = extract_page_geometry_and_text(prev_path)
                prev_hashes = [p["pageHash"] for p in prev_meta]
                with pg_conn.cursor() as cur:
                    cur.execute(
                        "UPDATE document_revisions SET page_hashes = %s::jsonb WHERE id = %s",
                        (json.dumps(prev_hashes), previous_revision_id),
                    )

            new_hashes = meta["page_hashes"]
            changed_pages = [
                idx
                for idx, h_val in enumerate(new_hashes)
                if idx >= len(prev_hashes) or prev_hashes[idx] != h_val
            ]

        with pg_conn.cursor() as cur:
            cur.execute(
                """
                UPDATE document_revisions
                   SET sha256_hash = %s,
                       storage_key = %s,
                       byte_size = %s,
                       page_count = %s,
                       page_dimensions = %s::jsonb,
                       page_hashes = %s::jsonb,
                       changed_pages = %s::jsonb,
                       status = 'READY'
                 WHERE id = %s
                """,
                (
                    meta["sha256"],
                    sanitized_key,
                    meta["byte_size"],
                    meta["page_count"],
                    json.dumps(meta["page_dimensions"]),
                    json.dumps(meta["page_hashes"]),
                    json.dumps(changed_pages),
                    revision_id,
                ),
            )
        pg_conn.commit()
        print(
            f"[pdf-worker] Sanitized & linearized revision={revision_id} pages={meta['page_count']} changed={len(changed_pages)}",
            flush=True,
        )


def run_worker_daemon() -> None:
    import time
    import psycopg
    import redis
    from redis.exceptions import (
        ConnectionError as RedisConnectionError,
        TimeoutError as RedisTimeoutError,
    )

    redis_url = os.environ["REDIS_URL"]
    database_url = os.environ["DATABASE_URL"]

    # socket_timeout (15s) must exceed brpop timeout (5s); health_check_interval keeps
    # Railway private-network TCP sockets healthy across idle periods.
    r: Any = redis.from_url(
        redis_url,
        decode_responses=True,
        socket_connect_timeout=10,
        socket_timeout=15,
        retry_on_timeout=True,
        health_check_interval=30,
    )
    running = True

    def handle_sig(_signum: int, _frame: Any) -> None:
        nonlocal running
        running = False
        print("[pdf-worker] Shutting down gracefully...", flush=True)

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)

    print(f"[pdf-worker] Listening on Railway Redis queue '{QUEUE_KEY}'...", flush=True)
    while running:
        try:
            item: Any = r.brpop([QUEUE_KEY], timeout=5)
        except (RedisTimeoutError, RedisConnectionError) as net_err:
            print(f"[pdf-worker] Redis poll transient error ({net_err}); retrying in 2s...", flush=True)
            time.sleep(2)
            continue
        if not item:
            continue
        _, payload_str = item
        job = json.loads(payload_str)
        try:
            with psycopg.connect(database_url) as pg_conn:
                process_ingest_job(job, pg_conn)
        except Exception as exc:
            print(f"[pdf-worker] Job failed for revision={job.get('revisionId')}: {exc}", file=sys.stderr, flush=True)
            try:
                with psycopg.connect(database_url) as pg_conn:
                    with pg_conn.cursor() as cur:
                        cur.execute(
                            "UPDATE document_revisions SET status = 'FAILED' WHERE id = %s",
                            (job.get("revisionId"),),
                        )
                    pg_conn.commit()
            except Exception:
                pass


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[1] == "sanitize":
        meta = sanitize_and_linearize_pdf(Path(sys.argv[2]), Path(sys.argv[3]))
        print(json.dumps(meta, indent=2))
    else:
        run_worker_daemon()
