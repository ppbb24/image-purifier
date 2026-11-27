#!/usr/bin/env python3
"""
Local Web Server for AI Watermark Remover & Live Photo Converter.
Zero external dependencies — uses Python 3 standard library + native macOS Swift engine.
"""

import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
ENGINE_BIN = BASE_DIR / "bin" / "media_engine"
WORK_DIR = BASE_DIR / ".workspace"
UPLOAD_DIR = WORK_DIR / "uploads"
OUTPUT_DIR = WORK_DIR / "outputs"

MAX_UPLOAD_BYTES = 20 * 1024 * 1024  # 20 MB per image
FILE_TTL_SECONDS = 30 * 60           # Auto-clean temp files older than 30 min

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

# In-memory registry of uploaded files and completed jobs
UPLOADS = {}
JOBS = {}


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def cleanup_expired_files():
    while True:
        time.sleep(300)
        cutoff = time.time() - FILE_TTL_SECONDS
        for base in (UPLOAD_DIR, OUTPUT_DIR):
            try:
                for p in base.iterdir():
                    if p.stat().st_mtime < cutoff:
                        if p.is_dir():
                            shutil.rmtree(p, ignore_errors=True)
                        else:
                            p.unlink(missing_ok=True)
            except Exception:
                pass


def sanitize_stem(filename: str) -> str:
    stem = Path(filename).stem
    stem = re.sub(r"[^\w\u4e00-\u9fff\-]+", "_", stem).strip("_")
    return stem[:48] or "image"


def run_engine(args):
    if not ENGINE_BIN.exists():
        raise RuntimeError(f"找不到原生处理引擎: {ENGINE_BIN}")
    proc = subprocess.run(
        [str(ENGINE_BIN)] + args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if proc.returncode != 0:
        err_msg = proc.stderr.strip() or proc.stdout.strip() or "处理引擎执行失败"
        try:
            err_obj = json.loads(err_msg)
            err_msg = err_obj.get("error", err_msg)
        except Exception:
            pass
        raise RuntimeError(err_msg)
    return json.loads(proc.stdout)


class AppHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        sys.stderr.write(f"[Server] {self.address_string()} - {format % args}\n")

    def send_json(self, obj, status=HTTPStatus.OK):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, path: Path, download: bool = False):
        if not path.exists() or not path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return
        ctype, _ = mimetypes.guess_type(str(path))
        if path.suffix.lower() == ".mov":
            ctype = "video/quicktime"
        elif not ctype:
            ctype = "application/octet-stream"

        file_size = path.stat().st_size
        range_header = self.headers.get("Range")

        if range_header and not download:
            m = re.match(r"bytes=(\d+)-(\d*)", range_header)
            if m:
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else file_size - 1
                end = min(end, file_size - 1)
                if start <= end < file_size:
                    length = end - start + 1
                    self.send_response(HTTPStatus.PARTIAL_CONTENT)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Length", str(length))
                    self.end_headers()
                    with open(path, "rb") as f:
                        f.seek(start)
                        self.wfile.write(f.read(length))
                    return

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(file_size))
        self.send_header("Accept-Ranges", "bytes")
        if download:
            quoted = urllib.parse.quote(path.name)
            self.send_header(
                "Content-Disposition",
                f"attachment; filename=\"{quoted}\"; filename*=UTF-8''{quoted}",
            )
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        with open(path, "rb") as f:
            shutil.copyfileobj(f, self.wfile)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/" or path == "/index.html":
            self.send_file(WEB_DIR / "index.html")
            return

        if path in ("/style.css", "/app.js", "/engine-browser.js", "/qrcode.js"):
            self.send_file(WEB_DIR / path.lstrip("/"))
            return

        if path.startswith("/static/"):
            rel = path[len("/static/"):]
            target = (WEB_DIR / rel).resolve()
            if str(target).startswith(str(WEB_DIR.resolve())):
                self.send_file(target)
                return
            self.send_error(HTTPStatus.FORBIDDEN)
            return

        if path == "/api/health":
            self.send_json({
                "ok": True,
                "engine": ENGINE_BIN.exists(),
                "isLocal": True,
                "lanIp": get_lan_ip(),
                "port": int(os.environ.get("PORT", "8789")),
            })
            return

        if path.startswith("/api/preview/"):
            uid = path[len("/api/preview/"):]
            rec = UPLOADS.get(uid)
            if not rec:
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            self.send_file(Path(rec["path"]))
            return

        if path.startswith("/api/output/"):
            parts = path[len("/api/output/"):].split("/", 1)
            if len(parts) != 2:
                self.send_error(HTTPStatus.BAD_REQUEST)
                return
            job_id, raw_name = parts
            filename = urllib.parse.unquote(raw_name)
            job_dir = (OUTPUT_DIR / job_id).resolve()
            target = (job_dir / filename).resolve()
            if not str(target).startswith(str(OUTPUT_DIR.resolve())):
                self.send_error(HTTPStatus.FORBIDDEN)
                return
            download = query.get("download", ["0"])[0] == "1"
            self.send_file(target, download=download)
            return

        self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > MAX_UPLOAD_BYTES:
                self.send_json(
                    {"success": False, "error": f"文件过大，单张图片限制 {MAX_UPLOAD_BYTES // (1024 * 1024)} MB 以内"},
                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                )
                return
            body = self.rfile.read(length) if length > 0 else b""

            if path == "/api/upload":
                orig_name = urllib.parse.unquote(query.get("filename", ["image.png"])[0])
                ext = Path(orig_name).suffix.lower()
                if ext not in [".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".bmp", ".tiff", ".tif"]:
                    ext = ".png"
                uid = uuid.uuid4().hex[:12]
                safe_name = f"{uid}_{sanitize_stem(orig_name)}{ext}"
                dest = UPLOAD_DIR / safe_name
                dest.write_bytes(body)

                inspect = run_engine(["inspect", str(dest)])
                UPLOADS[uid] = {
                    "id": uid,
                    "filename": orig_name,
                    "stem": sanitize_stem(orig_name),
                    "path": str(dest),
                    "inspect": inspect,
                }
                self.send_json({
                    "id": uid,
                    "filename": orig_name,
                    "previewUrl": f"/api/preview/{uid}",
                    "inspect": inspect,
                })
                return

            if path == "/api/process":
                payload = json.loads(body.decode("utf-8"))
                uid = payload.get("id")
                rec = UPLOADS.get(uid)
                if not rec:
                    self.send_json({"success": False, "error": "图片不存在或已过期，请重新上传"}, HTTPStatus.NOT_FOUND)
                    return

                mode = payload.get("mode", "clean_and_live")
                clean_opts = payload.get("cleanOptions", {})
                live_opts = payload.get("liveOptions", {})

                job_id = uuid.uuid4().hex[:12]
                job_dir = OUTPUT_DIR / job_id
                job_dir.mkdir(parents=True, exist_ok=True)
                stem = rec["stem"]

                if mode == "clean_only":
                    out_jpg = job_dir / f"{stem}_clean.jpg"
                    res = run_engine([
                        "clean",
                        rec["path"],
                        str(out_jpg),
                        json.dumps(clean_opts, ensure_ascii=False),
                    ])
                else:
                    merged_live = {
                        "cleanFirst": mode == "clean_and_live",
                        "cleanOptions": clean_opts,
                        "format": live_opts.get("format", "apple"),
                        "motion": live_opts.get("motion", "subtle_breath"),
                        "duration": float(live_opts.get("duration", 2.5)),
                        "fps": int(live_opts.get("fps", 30)),
                    }
                    res = run_engine([
                        "live",
                        rec["path"],
                        str(job_dir),
                        stem,
                        json.dumps(merged_live, ensure_ascii=False),
                    ])

                # Inspect the generated primary JPG to report after-clean risk score
                after_inspect = None
                for f in res.get("files", []):
                    if f["kind"] in ("clean_jpg", "live_jpg", "motion_jpg"):
                        after_inspect = run_engine(["inspect", f["path"]])
                        break

                # Build URLs for each file
                out_files = []
                for f in res.get("files", []):
                    fname = f["filename"]
                    qname = urllib.parse.quote(fname)
                    out_files.append({
                        "kind": f["kind"],
                        "filename": fname,
                        "size": f["size"],
                        "url": f"/api/output/{job_id}/{qname}",
                        "downloadUrl": f"/api/output/{job_id}/{qname}?download=1",
                    })

                # If multiple files, also create a ZIP archive for 1-click download
                zip_url = None
                if len(out_files) > 1:
                    zip_name = f"{stem}_LivePhoto.zip"
                    zip_path = job_dir / zip_name
                    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_STORED) as zf:
                        for f in res.get("files", []):
                            zf.write(f["path"], arcname=f["filename"])
                    zip_url = f"/api/output/{job_id}/{urllib.parse.quote(zip_name)}?download=1"

                JOBS[job_id] = {
                    "jobId": job_id,
                    "dir": str(job_dir),
                    "files": res.get("files", []),
                }

                self.send_json({
                    "success": True,
                    "jobId": job_id,
                    "mode": mode,
                    "width": res.get("width"),
                    "height": res.get("height"),
                    "contentIdentifier": res.get("contentIdentifier"),
                    "cleanedSummary": res.get("cleanedSummary", []),
                    "afterInspect": after_inspect,
                    "files": out_files,
                    "zipUrl": zip_url,
                })
                return

            if path == "/api/batch_zip":
                payload = json.loads(body.decode("utf-8"))
                job_ids = payload.get("jobIds", [])
                bundle_id = "batch_" + uuid.uuid4().hex[:10]
                bundle_dir = OUTPUT_DIR / bundle_id
                bundle_dir.mkdir(parents=True, exist_ok=True)
                zip_name = "去水印_Live图批量导出.zip"
                zip_path = bundle_dir / zip_name
                used_names = set()
                with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_STORED) as zf:
                    for jid in job_ids:
                        job = JOBS.get(jid)
                        if not job:
                            continue
                        for f in job["files"]:
                            fp = Path(f["path"])
                            if not fp.exists():
                                continue
                            arc = f["filename"]
                            if arc in used_names:
                                arc = f"{jid}_{arc}"
                            used_names.add(arc)
                            zf.write(fp, arcname=arc)
                self.send_json({
                    "success": True,
                    "downloadUrl": f"/api/output/{bundle_id}/{urllib.parse.quote(zip_name)}?download=1",
                })
                return

            if path == "/api/reveal":
                payload = json.loads(body.decode("utf-8"))
                job_id = payload.get("jobId")
                job = JOBS.get(job_id)
                if not job:
                    self.send_json({"success": False, "error": "找不到输出目录"}, HTTPStatus.NOT_FOUND)
                    return
                subprocess.Popen(["open", job["dir"]])
                self.send_json({"success": True})
                return

            self.send_error(HTTPStatus.NOT_FOUND)

        except Exception as e:
            self.send_json({"success": False, "error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)


def main():
    port = int(os.environ.get("PORT", "8789"))
    host = os.environ.get("HOST", "0.0.0.0")
    threading.Thread(target=cleanup_expired_files, daemon=True).start()
    server = ThreadingHTTPServer((host, port), AppHandler)
    lan_ip = get_lan_ip()
    print(f"========================================")
    print(f"  图片净化 · AI 去暗水印 & Live 实况图工作台已启动")
    print(f"  本机访问: http://127.0.0.1:{port}")
    print(f"  局域网/手机扫码: http://{lan_ip}:{port}")
    print(f"========================================", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭服务...")
        server.server_close()


if __name__ == "__main__":
    main()
