#!/usr/bin/env python3
"""Lightweight OTA installation server for WorldCredit iOS builds.

Features:
- ThreadingHTTPServer (handles concurrent Safari + itunesstored requests)
- HTTP Range & HEAD support for reliable iOS .ipa downloads over mobile networks
- Dynamic Host-aware manifest.plist & index.html rendering (works on both
  Tailscale Funnel https://<host>:10000 and Tailnet https://<host>/install)
- Strict file allowlist (no directory listing or path traversal)
- No-cache headers on HTML & plist so iOS always installs the latest build
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape

DEFAULT_PORT = 8899
DEFAULT_BIND = "127.0.0.1"
DEFAULT_DATA_DIR = os.path.expanduser("~/Library/Application Support/worldcredit-ota")
DEFAULT_PUBLIC_BASE_URL = "https://m4-pro.tailc81e73.ts.net:10000"
CHUNK_SIZE = 256 * 1024

ALLOWED_STATIC_FILES = {
    "/WorldCredit.ipa": ("WorldCredit.ipa", "application/octet-stream", True),
    "/icon-120.png": ("icon-120.png", "image/png", False),
    "/icon-512.png": ("icon-512.png", "image/png", False),
    "/metadata.json": ("metadata.json", "application/json; charset=utf-8", False),
}

RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def load_metadata(data_dir: Path) -> dict:
    meta_path = data_dir / "metadata.json"
    if meta_path.is_file():
        try:
            return json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            pass
    ipa_path = data_dir / "WorldCredit.ipa"
    ipa_size = ipa_path.stat().st_size if ipa_path.is_file() else 0
    return {
        "app_name": "WorldCredit",
        "bundle_id": "com.chunfenshijie.worldcredit",
        "short_version": "1.0.0",
        "build_version": "1",
        "built_at": "",
        "git_branch": "main",
        "git_sha": "",
        "git_subject": "",
        "recent_commits": [],
        "ipa_size_bytes": ipa_size,
        "signing_team": "Chengdu Chunfenshijie Technology Co.,Ltd. (27LU47J28S)",
        "signing_method": "development",
        "provisioned_devices": 0,
        "profile_expires_at": "",
    }


def format_size(num_bytes: int) -> str:
    if num_bytes <= 0:
        return "未知大小"
    mb = num_bytes / (1024 * 1024)
    return f"{mb:.1f} MB"


def resolve_base_url(headers, default_public_base: str) -> str:
    host = (headers.get("X-Forwarded-Host") or headers.get("Host") or "").strip()
    if not host or host.startswith("127.0.0.1") or host.startswith("localhost"):
        return default_public_base.rstrip("/")
    # Tailnet serve mounts this service at /install on port 443 (no port in Host),
    # while Tailscale Funnel mounts it at / on port 10000 (Host ends with :10000).
    if ":" not in host and host.endswith(".ts.net"):
        return f"https://{host}/install"
    return f"https://{host}"


def render_manifest(meta: dict, base_url: str) -> bytes:
    version = str(meta.get("build_version") or "1")
    short_version = str(meta.get("short_version") or "1.0.0")
    bundle_id = str(meta.get("bundle_id") or "com.chunfenshijie.worldcredit")
    app_name = str(meta.get("app_name") or "WorldCredit")
    cache_bust = urllib.parse.quote(version, safe=".-_")

    ipa_url = xml_escape(f"{base_url}/WorldCredit.ipa?v={cache_bust}")
    icon_120_url = xml_escape(f"{base_url}/icon-120.png")
    icon_512_url = xml_escape(f"{base_url}/icon-512.png")

    plist = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>items</key>
\t<array>
\t\t<dict>
\t\t\t<key>assets</key>
\t\t\t<array>
\t\t\t\t<dict>
\t\t\t\t\t<key>kind</key>
\t\t\t\t\t<string>software-package</string>
\t\t\t\t\t<key>url</key>
\t\t\t\t\t<string>{ipa_url}</string>
\t\t\t\t</dict>
\t\t\t\t<dict>
\t\t\t\t\t<key>kind</key>
\t\t\t\t\t<string>display-image</string>
\t\t\t\t\t<key>needs-shine</key>
\t\t\t\t\t<false/>
\t\t\t\t\t<key>url</key>
\t\t\t\t\t<string>{icon_120_url}</string>
\t\t\t\t</dict>
\t\t\t\t<dict>
\t\t\t\t\t<key>kind</key>
\t\t\t\t\t<string>full-size-image</string>
\t\t\t\t\t<key>needs-shine</key>
\t\t\t\t\t<false/>
\t\t\t\t\t<key>url</key>
\t\t\t\t\t<string>{icon_512_url}</string>
\t\t\t\t</dict>
\t\t\t</array>
\t\t\t<key>metadata</key>
\t\t\t<dict>
\t\t\t\t<key>bundle-identifier</key>
\t\t\t\t<string>{xml_escape(bundle_id)}</string>
\t\t\t\t<key>bundle-version</key>
\t\t\t\t<string>{xml_escape(version)}</string>
\t\t\t\t<key>kind</key>
\t\t\t\t<string>software</string>
\t\t\t\t<key>subtitle</key>
\t\t\t\t<string>{xml_escape(f"v{short_version} ({version})")}</string>
\t\t\t\t<key>title</key>
\t\t\t\t<string>{xml_escape(app_name)}</string>
\t\t\t</dict>
\t\t</dict>
\t</array>
</dict>
</plist>
"""
    return plist.encode("utf-8")


def render_index(meta: dict, base_url: str, has_icon: bool) -> bytes:
    app_name = html.escape(str(meta.get("app_name") or "WorldCredit"))
    short_ver = html.escape(str(meta.get("short_version") or "1.0.0"))
    build_ver = html.escape(str(meta.get("build_version") or "1"))
    built_at = html.escape(str(meta.get("built_at") or "未知时间"))
    git_branch = html.escape(str(meta.get("git_branch") or "main"))
    git_sha = html.escape(str(meta.get("git_sha") or ""))
    size_str = html.escape(format_size(int(meta.get("ipa_size_bytes") or 0)))
    signing_team = html.escape(str(meta.get("signing_team") or ""))
    devices = int(meta.get("provisioned_devices") or 0)
    expires = html.escape(str(meta.get("profile_expires_at") or ""))

    manifest_url = f"{base_url}/manifest.plist"
    itms_href = (
        "itms-services://?action=download-manifest&url="
        + urllib.parse.quote(manifest_url, safe="")
    )
    ipa_href = f"{base_url}/WorldCredit.ipa?v={urllib.parse.quote(str(meta.get('build_version') or '1'), safe='.-_')}"

    commits = meta.get("recent_commits") or []
    commit_items = ""
    if commits:
        lis = "".join(f"<li>{html.escape(str(c))}</li>" for c in commits[:6])
        commit_items = f"""
  <div class="section-title">最近更新</div>
  <ul class="commits">{lis}</ul>"""

    icon_html = (
        f'<img class="icon" src="{html.escape(base_url)}/icon-120.png" alt="{app_name}" width="60" height="60">'
        if has_icon
        else '<div class="icon-placeholder">WC</div>'
    )

    device_note = f"已授权 {devices} 台测试设备" if devices > 0 else "已签名测试包"
    expiry_note = f"，有效期至 <code>{expires}</code>" if expires else ""

    page = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>{app_name} OTA 安装</title>
<style>
  :root {{ color-scheme: dark; }}
  * {{ box-sizing: border-box; }}
  body {{
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
    background: #0d1117;
    color: #e6edf3;
    margin: 0;
    padding: 28px 16px 40px;
    display: flex;
    justify-content: center;
  }}
  .card {{
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 18px;
    padding: 24px;
    max-width: 440px;
    width: 100%;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
  }}
  .header {{
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 16px;
  }}
  .icon {{
    border-radius: 14px;
    flex-shrink: 0;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  }}
  .icon-placeholder {{
    width: 60px;
    height: 60px;
    border-radius: 14px;
    background: #1f6feb;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 20px;
    flex-shrink: 0;
  }}
  h1 {{ font-size: 20px; margin: 0 0 4px; line-height: 1.2; }}
  .meta {{ font-size: 13px; color: #8b949e; line-height: 1.5; }}
  .badges {{
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 12px 0 18px;
  }}
  .badge {{
    background: #21262d;
    border: 1px solid #30363d;
    color: #c9d1d9;
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 12px;
  }}
  a.install {{
    display: block;
    text-align: center;
    background: #0a84ff;
    color: #fff;
    text-decoration: none;
    padding: 15px 16px;
    border-radius: 12px;
    font-size: 16px;
    font-weight: 600;
    margin: 0 0 10px;
  }}
  a.install:active {{ opacity: 0.85; }}
  a.secondary {{
    display: block;
    text-align: center;
    background: #21262d;
    border: 1px solid #30363d;
    color: #c9d1d9;
    text-decoration: none;
    padding: 11px 14px;
    border-radius: 10px;
    font-size: 14px;
    margin-bottom: 16px;
  }}
  .section-title {{
    font-size: 13px;
    font-weight: 600;
    color: #c9d1d9;
    margin: 16px 0 6px;
  }}
  ul.commits {{
    padding-left: 18px;
    margin: 0 0 14px;
    font-size: 13px;
    color: #8b949e;
    line-height: 1.6;
  }}
  p.note {{
    font-size: 12.5px;
    color: #8b949e;
    line-height: 1.6;
    margin: 10px 0 0;
  }}
  code {{
    background: #21262d;
    padding: 2px 5px;
    border-radius: 5px;
    font-size: 11.5px;
    color: #d2dae2;
  }}
</style>
</head>
<body>
<div class="card">
  <div class="header">
    {icon_html}
    <div>
      <h1>{app_name}</h1>
      <div class="meta">版本 <strong>{short_ver} ({build_ver})</strong></div>
      <div class="meta">构建于 {built_at}</div>
    </div>
  </div>
  <div class="badges">
    <span class="badge">分支 {git_branch}</span>
    {f'<span class="badge">提交 {git_sha}</span>' if git_sha else ''}
    <span class="badge">{size_str}</span>
  </div>
  <a class="install" href="{html.escape(itms_href)}">安装最新版 {app_name}</a>
  <a class="secondary" href="{html.escape(ipa_href)}">直接下载 IPA 文件</a>
  {commit_items}
  <p class="note">请使用 iPhone <strong>Safari</strong> 打开本页并点击「安装最新版」，弹窗确认后返回桌面查看安装进度（外网直接可用，无需开启 VPN）。</p>
  <p class="note">签名主体：<code>{signing_team}</code>（{device_note}{expiry_note}）。首次安装若提示未受信任，请在 <code>设置 → 通用 → VPN 与设备管理</code> 中信任对应开发者证书。</p>
</div>
</body>
</html>
"""
    return page.encode("utf-8")


def parse_range(range_header: str, file_size: int) -> tuple[int, int] | None:
    match = RANGE_RE.match(range_header.strip())
    if not match or file_size <= 0:
        return None
    start_s, end_s = match.groups()
    if start_s == "" and end_s == "":
        return None
    if start_s == "":
        suffix = int(end_s)
        if suffix <= 0:
            return None
        start = max(0, file_size - suffix)
        end = file_size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s else file_size - 1
    if start >= file_size or end < start:
        return None
    end = min(end, file_size - 1)
    return start, end


class OTAHandler(BaseHTTPRequestHandler):
    server_version = "WorldCreditOTA/1.0"

    @property
    def data_dir(self) -> Path:
        return self.server.data_dir  # type: ignore[attr-defined]

    @property
    def default_public_base(self) -> str:
        return self.server.default_public_base  # type: ignore[attr-defined]

    def log_message(self, format: str, *args) -> None:
        sys.stdout.write(
            f"[{self.log_date_time_string()}] {self.client_address[0]} "
            f"{self.headers.get('Host', '-')} {format % args}\n"
        )
        sys.stdout.flush()

    def do_HEAD(self) -> None:
        self._handle(head_only=True)

    def do_GET(self) -> None:
        self._handle(head_only=False)

    def _send_bytes(
        self,
        body: bytes,
        content_type: str,
        status: int = HTTPStatus.OK,
        cache_control: str = "no-store, no-cache, must-revalidate",
        head_only: bool = False,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def _serve_file(
        self,
        file_path: Path,
        content_type: str,
        as_attachment: bool,
        head_only: bool,
    ) -> None:
        if not file_path.is_file():
            self._send_bytes(b"Not Found\n", "text/plain; charset=utf-8", HTTPStatus.NOT_FOUND, head_only=head_only)
            return

        file_size = file_path.stat().st_size
        range_header = self.headers.get("Range")
        start = 0
        end = file_size - 1
        status = HTTPStatus.OK

        if range_header:
            parsed = parse_range(range_header, file_size)
            if parsed is None:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self.send_header("Content-Range", f"bytes */{file_size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            start, end = parsed
            status = HTTPStatus.PARTIAL_CONTENT

        content_length = end - start + 1 if file_size > 0 else 0
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(content_length))
        if status == HTTPStatus.PARTIAL_CONTENT:
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
        if as_attachment:
            self.send_header("Content-Disposition", f'attachment; filename="{file_path.name}"')
            self.send_header("Cache-Control", "no-cache")
        else:
            self.send_header("Cache-Control", "public, max-age=3600")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()

        if head_only or content_length == 0:
            return

        with file_path.open("rb") as fh:
            fh.seek(start)
            remaining = content_length
            while remaining > 0:
                chunk = fh.read(min(CHUNK_SIZE, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    break
                remaining -= len(chunk)

    def _handle(self, head_only: bool) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path or "/"

        if path in ("/", "/index.html"):
            meta = load_metadata(self.data_dir)
            base_url = resolve_base_url(self.headers, self.default_public_base)
            has_icon = (self.data_dir / "icon-120.png").is_file()
            body = render_index(meta, base_url, has_icon)
            self._send_bytes(body, "text/html; charset=utf-8", head_only=head_only)
            return

        if path == "/manifest.plist":
            meta = load_metadata(self.data_dir)
            base_url = resolve_base_url(self.headers, self.default_public_base)
            body = render_manifest(meta, base_url)
            self._send_bytes(body, "application/xml; charset=utf-8", head_only=head_only)
            return

        if path == "/health":
            meta = load_metadata(self.data_dir)
            ipa_exists = (self.data_dir / "WorldCredit.ipa").is_file()
            payload = json.dumps(
                {
                    "ok": ipa_exists,
                    "app_name": meta.get("app_name"),
                    "short_version": meta.get("short_version"),
                    "build_version": meta.get("build_version"),
                    "git_sha": meta.get("git_sha"),
                    "built_at": meta.get("built_at"),
                    "ipa_size_bytes": meta.get("ipa_size_bytes"),
                },
                ensure_ascii=False,
            ).encode("utf-8")
            self._send_bytes(
                payload,
                "application/json; charset=utf-8",
                status=HTTPStatus.OK if ipa_exists else HTTPStatus.SERVICE_UNAVAILABLE,
                head_only=head_only,
            )
            return

        if path in ALLOWED_STATIC_FILES:
            filename, content_type, as_attachment = ALLOWED_STATIC_FILES[path]
            self._serve_file(self.data_dir / filename, content_type, as_attachment, head_only)
            return

        self._send_bytes(b"Not Found\n", "text/plain; charset=utf-8", HTTPStatus.NOT_FOUND, head_only=head_only)


def main() -> None:
    parser = argparse.ArgumentParser(description="WorldCredit iOS OTA installation server")
    parser.add_argument("--bind", default=DEFAULT_BIND)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--directory", default=DEFAULT_DATA_DIR)
    parser.add_argument("--public-base-url", default=os.environ.get("OTA_PUBLIC_BASE_URL", DEFAULT_PUBLIC_BASE_URL))
    args = parser.parse_args()

    data_dir = Path(args.directory).expanduser().resolve()
    data_dir.mkdir(parents=True, exist_ok=True)

    server = ThreadingHTTPServer((args.bind, args.port), OTAHandler)
    server.data_dir = data_dir  # type: ignore[attr-defined]
    server.default_public_base = args.public_base_url  # type: ignore[attr-defined]

    print(
        f"WorldCredit OTA server listening on http://{args.bind}:{args.port} "
        f"(dir={data_dir}, public={args.public_base_url})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
