"""Bounded WebIM intermediate recovery. Downloaded certificates are local data.

An unauthenticated TLS-only probe may inspect a public leaf certificate. No
application request or Weibo credential is sent until normal TLS verification
succeeds. Downloaded intermediates never become independent trust anchors.
"""
from __future__ import annotations

import base64
from datetime import datetime, timezone
import http.client
import json
import logging
import os
from pathlib import Path
import queue
import re
import ssl
import tempfile
import threading
import time
from urllib.parse import urlsplit, urlunsplit

from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.x509.oid import AuthorityInformationAccessOID
import requests
from requests.utils import get_environ_proxies
import websocket
from websocket._url import get_proxy_info

HOST = "web.im.weibo.com"
WS_URL = f"wss://{HOST}/im"
CACHE_NAME = "webim-chain.json"
MAX_CERT_BYTES = 64 * 1024
MAX_DEPTH = 4
DOWNLOAD_TIMEOUT = 15
RECOVERY_TIMEOUT = 45
_RECOVERY_LOCK = threading.Lock()
log = logging.getLogger("weibochatdesk.tlschain")


class ChainRecoveryError(RuntimeError):
    pass


def missing_issuer(error: BaseException) -> bool:
    return (isinstance(error, ssl.SSLCertVerificationError)
            and getattr(error, "verify_code", None) in (2, 20, 21))


def _official_url(value: str) -> str:
    try:
        parts = urlsplit(value)
        if (parts.scheme not in ("http", "https")
                or parts.hostname not in ("cacerts.digicert.com", "cacerts.digicert.cn")
                or parts.username is not None or parts.password is not None
                or parts.port not in (None, 443) or parts.query or parts.fragment
                or not re.fullmatch(r"/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,180}\.(?:crt|cer)", parts.path)):
            raise ValueError("unsupported issuer URL")
    except ValueError as e:
        raise ChainRecoveryError("中间证书来源不在已审核的 DigiCert 官方下载范围内，未自动下载。") from e
    # DigiCert's .cn download endpoint can itself omit an intermediate. The
    # official .com endpoint serves the same issuer files over verified HTTPS.
    return urlunsplit(("https", "cacerts.digicert.com", parts.path, "", ""))


def issuer_url(cert: x509.Certificate) -> str:
    try:
        aia = cert.extensions.get_extension_for_class(x509.AuthorityInformationAccess).value
        for entry in aia:
            if (entry.access_method == AuthorityInformationAccessOID.CA_ISSUERS
                    and isinstance(entry.access_location, x509.UniformResourceIdentifier)):
                return _official_url(entry.access_location.value)
    except x509.ExtensionNotFound:
        pass
    raise ChainRecoveryError("站点未提供受支持的中间证书下载地址，无法自动补链。")


def _valid_time(cert: x509.Certificate) -> None:
    now = datetime.now(timezone.utc)
    if not cert.not_valid_before_utc <= now <= cert.not_valid_after_utc:
        raise ChainRecoveryError("证书尚未生效或已经过期，未使用。")


def _valid_ca(cert: x509.Certificate) -> None:
    _valid_time(cert)
    try:
        is_ca = cert.extensions.get_extension_for_class(x509.BasicConstraints).value.ca
    except x509.ExtensionNotFound:
        is_ca = False
    if not is_ca or cert.subject == cert.issuer:
        raise ChainRecoveryError("补链只接受中间 CA 证书，不接受站点证书或新的根证书。")


def check_issuer(child: x509.Certificate, issuer: x509.Certificate) -> None:
    _valid_ca(issuer)
    try:
        child.verify_directly_issued_by(issuer)
    except Exception as e:
        raise ChainRecoveryError("下载的中间证书与待验证证书的颁发者或签名不匹配。") from e


def _parse(data: bytes) -> x509.Certificate:
    if data.startswith(b"-----BEGIN CERTIFICATE-----"):
        return x509.load_pem_x509_certificate(data)
    return x509.load_der_x509_certificate(data)


def download_issuer(url: str) -> x509.Certificate:
    url = _official_url(url)
    deadline = time.monotonic() + DOWNLOAD_TIMEOUT
    # A fresh session with trust_env=False prevents netrc authentication and
    # inherited account sessions. Pass only network proxy/CA settings explicitly.
    session = requests.Session()
    session.trust_env = False
    response = None
    try:
        response = session.get(
            url, proxies=get_environ_proxies(url),
            verify=os.environ.get("REQUESTS_CA_BUNDLE") or os.environ.get("CURL_CA_BUNDLE") or True,
            timeout=(5, 10), stream=True, allow_redirects=False)
        if response.status_code != 200:
            raise ChainRecoveryError(f"官方中间证书下载失败（HTTP {response.status_code}），未跟随重定向。")
        data = bytearray()
        # Yield each byte so a trickling response cannot indefinitely reset the
        # inactivity timeout inside a large read. Recovery also has a hard caller
        # deadline covering headers, proxy CONNECT and DNS/socket setup.
        for chunk in response.iter_content(1):
            if time.monotonic() > deadline:
                raise ChainRecoveryError("中间证书下载超过总时间限制。")
            data.extend(chunk)
            if len(data) > MAX_CERT_BYTES:
                raise ChainRecoveryError("中间证书下载超过大小限制。")
        return _parse(bytes(data))
    finally:
        if response is not None:
            response.close()
        session.close()


def verified_context(chain: list[x509.Certificate]) -> ssl.SSLContext:
    custom_ca = os.environ.get("WEBSOCKET_CLIENT_CA_BUNDLE")
    if custom_ca and (Path(custom_ca).is_file() or Path(custom_ca).is_dir()):
        # Match websocket-client: an explicit bundle replaces default roots.
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        if Path(custom_ca).is_file(): context.load_verify_locations(cafile=custom_ca)
        else: context.load_verify_locations(capath=custom_ca)
    else:
        context = ssl.create_default_context()
    for cert in chain:
        _valid_ca(cert)
    if chain:
        context.load_verify_locations(cadata=b"".join(
            cert.public_bytes(serialization.Encoding.PEM) for cert in chain).decode("ascii"))
    context.verify_flags &= ~getattr(ssl, "VERIFY_X509_PARTIAL_CHAIN", 0)
    return context


def peer_certificate(context: ssl.SSLContext) -> bytes:
    """TLS handshake only: no HTTP request, Cookie, account or message data."""
    # Use the same env/no_proxy selection as the WebSocket transport. Requests
    # also considers ALL_PROXY/system settings, which can select another route.
    proxy_host, proxy_port, proxy_auth = get_proxy_info(HOST, True)
    if proxy_host:
        proxy = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY") or ""
        if urlsplit(proxy).scheme not in ("http", ""):
            raise ChainRecoveryError("自动补链的证书探测仅支持直连或 HTTP CONNECT 代理；未绕过现有代理。")
        headers = {}
        if proxy_auth:
            auth = f"{proxy_auth[0]}:{proxy_auth[1]}"
            headers["Proxy-Authorization"] = "Basic " + base64.b64encode(auth.encode()).decode("ascii")
        connection = http.client.HTTPSConnection(proxy_host, proxy_port or 80,
                                                 context=context, timeout=10)
        connection.set_tunnel(HOST, 443, headers=headers)
    else:
        connection = http.client.HTTPSConnection(HOST, 443, context=context, timeout=10)
    try:
        connection.connect()
        return connection.sock.getpeercert(binary_form=True)
    finally:
        connection.close()


def load_cache(cache_dir: Path) -> list[x509.Certificate]:
    path = Path(cache_dir) / CACHE_NAME
    try:
        if path.stat().st_size > MAX_CERT_BYTES * MAX_DEPTH * 2:
            return []
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("version") != 1 or data.get("host") != HOST:
            return []
        values = data["certificates"]
        if not isinstance(values, list) or not 0 < len(values) <= MAX_DEPTH:
            return []
        chain = [_parse(base64.b64decode(value, validate=True)) for value in values]
        for cert in chain:
            _valid_ca(cert)
        for child, issuer in zip(chain, chain[1:]):
            check_issuer(child, issuer)
        return chain
    except (OSError, ValueError, TypeError, KeyError, AttributeError, ChainRecoveryError):
        return []


def save_cache(cache_dir: Path, chain: list[x509.Certificate]) -> None:
    cache_dir = Path(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    data = {"version": 1, "host": HOST, "certificates": [
        base64.b64encode(cert.public_bytes(serialization.Encoding.DER)).decode("ascii") for cert in chain]}
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=cache_dir,
                                         prefix=".chain-", suffix=".tmp", delete=False) as output:
            temporary = Path(output.name)
            json.dump(data, output)
        os.replace(temporary, cache_dir / CACHE_NAME)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _active(cancelled: threading.Event) -> None:
    if cancelled.is_set():
        raise ChainRecoveryError("自动补链已超时，未使用或缓存本次结果。")


def _recover(cache_dir: Path, cancelled: threading.Event) -> ssl.SSLContext:
    metadata_context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    metadata_context.check_hostname = False
    metadata_context.verify_mode = ssl.CERT_NONE
    # This context is only used for public certificate discovery, never passed
    # to WebSocket or any code that sends credentials or application requests.
    leaf = _parse(peer_certificate(metadata_context))
    _active(cancelled)
    _valid_time(leaf)
    chain = []
    child = leaf
    for _ in range(MAX_DEPTH):
        _active(cancelled)
        issuer = download_issuer(issuer_url(child))
        _active(cancelled)
        check_issuer(child, issuer)
        if issuer in chain:
            raise ChainRecoveryError("中间证书链循环，已停止补链。")
        chain.append(issuer)
        context = verified_context(chain)
        try:
            peer_certificate(context)
        except ssl.SSLCertVerificationError as error:
            if not missing_issuer(error):
                raise
            child = issuer
            continue
        # Cache only after full root, hostname and validity verification.
        _active(cancelled)
        try:
            save_cache(cache_dir, chain)
        except OSError:
            log.warning("证书链已验证，但本机缓存写入失败；本次连接使用内存中的证书链。")
        log.info("实时域名中间证书链已通过完整验证，仅缓存在本机 data/certs/。")
        return context
    raise ChainRecoveryError("缺失的中间证书链超过自动补齐上限，未建立连接。")


def recover(cache_dir: Path) -> ssl.SSLContext:
    # DNS, proxy headers or TLS setup can stall despite socket inactivity
    # timeouts. Bound the live thread's wait for the entire unauthenticated job.
    # Only one daemon worker is allowed; an overrun cannot spawn accumulating
    # workers, send credentials, or later publish a cache result.
    if not _RECOVERY_LOCK.acquire(blocking=False):
        raise ChainRecoveryError("上一次公开证书探测尚未结束，稍后重试。")
    result = queue.Queue(maxsize=1)
    cancelled = threading.Event()
    def work():
        try:
            result.put((True, _recover(cache_dir, cancelled)))
        except Exception as error:
            result.put((False, error))
        finally:
            _RECOVERY_LOCK.release()
    try:
        threading.Thread(target=work, name="webim-certificate-probe", daemon=True).start()
    except Exception:
        _RECOVERY_LOCK.release()
        raise
    try:
        success, value = result.get(timeout=RECOVERY_TIMEOUT)
    except queue.Empty:
        cancelled.set()
        raise ChainRecoveryError("自动补链超过 45 秒总时间限制，保留证书校验并等待重试。") from None
    if not success:
        raise value
    return value


def connect_websocket(cache_dir: Path, **kwargs):
    try:
        return websocket.create_connection(WS_URL, **kwargs)
    except ssl.SSLCertVerificationError as error:
        if not missing_issuer(error):
            raise
    if any(kwargs.get(key) for key in ("http_proxy_host", "http_proxy_port", "http_proxy_auth",
                                      "http_no_proxy", "proxy_type", "socket")):
        raise ChainRecoveryError("自动补链不支持此自定义连接路由，未改变代理或绕过校验。")
    # A corrected server chain always wins: only consult local data on failure.
    context = verified_context(load_cache(cache_dir))
    options = dict(kwargs)
    options["sslopt"] = dict(kwargs.get("sslopt") or {}, context=context,
                             cert_reqs=ssl.CERT_REQUIRED, check_hostname=True)
    try:
        return websocket.create_connection(WS_URL, **options)
    except ssl.SSLCertVerificationError as error:
        if not missing_issuer(error):
            raise
    log.info("实时域名缺少可用的中间证书，尝试从受限官方来源补链。")
    options["sslopt"]["context"] = recover(cache_dir)
    return websocket.create_connection(WS_URL, **options)
