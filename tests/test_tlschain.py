"""Certificate recovery tests use ephemeral keys, never real account data."""
import os
from pathlib import Path
import ssl
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import AuthorityInformationAccessOID, ExtendedKeyUsageOID, NameOID

from backend import tlschain as tc


def issue(name, key, signer_key, issuer=None, ca=False, expired=False, aia=None):
    now = datetime.now(timezone.utc)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    builder = (x509.CertificateBuilder().subject_name(subject)
               .issuer_name(issuer.subject if issuer else subject)
               .public_key(key.public_key()).serial_number(x509.random_serial_number())
               .not_valid_before(now - timedelta(days=2))
               .not_valid_after(now + timedelta(days=-1 if expired else 30))
               .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
               .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), False)
               .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(signer_key.public_key()), False)
               .add_extension(x509.KeyUsage(True, False, not ca, False, False, ca, ca, False, False), True))
    if not ca:
        builder = builder.add_extension(x509.SubjectAlternativeName([x509.DNSName(name)]), False)
        builder = builder.add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
    if aia:
        builder = builder.add_extension(x509.AuthorityInformationAccess([
            x509.AccessDescription(AuthorityInformationAccessOID.CA_ISSUERS, x509.UniformResourceIdentifier(aia))]), False)
    return builder.sign(signer_key, hashes.SHA256())


def pem(cert):
    return cert.public_bytes(serialization.Encoding.PEM)


def der(cert):
    return cert.public_bytes(serialization.Encoding.DER)


def missing(code=20):
    err = ssl.SSLCertVerificationError(1, "CERTIFICATE_VERIFY_FAILED")
    err.verify_code = code
    return err


def tls_handshake(client_context, server_context, hostname):
    """Exercise OpenSSL verification in memory, without sockets or internet."""
    client_in, client_out, server_in, server_out = [ssl.MemoryBIO() for _ in range(4)]
    client = client_context.wrap_bio(client_in, client_out, server_hostname=hostname)
    server = server_context.wrap_bio(server_in, server_out, server_side=True)
    complete = [False, False]
    for _ in range(30):
        for i, connection in enumerate((client, server)):
            try:
                connection.do_handshake()
                complete[i] = True
            except ssl.SSLWantReadError:
                pass
        if all(complete): return
        if client_out.pending: server_in.write(client_out.read())
        if server_out.pending: client_in.write(server_out.read())
    raise AssertionError("TLS handshake did not complete")


class ChainTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root_key, cls.ca_key, cls.leaf_key = [ec.generate_private_key(ec.SECP256R1()) for _ in range(3)]
        cls.root = issue("Test root", cls.root_key, cls.root_key, ca=True)
        cls.ca = issue("Test intermediate", cls.ca_key, cls.root_key, cls.root, ca=True,
                       aia="http://cacerts.digicert.cn/Root.crt")
        cls.leaf = issue(tc.HOST, cls.leaf_key, cls.ca_key, cls.ca,
                         aia="http://cacerts.digicert.cn/Issuer.crt")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cache_dir = Path(self.tmp.name)

    def test_only_official_certificate_urls_are_allowed(self):
        self.assertEqual(tc.issuer_url(self.leaf), "https://cacerts.digicert.com/Issuer.crt")
        for url in ("http://127.0.0.1/x.crt", "https://cacerts.digicert.com.evil/x.crt",
                    "https://user@cacerts.digicert.com/x.crt", "https://cacerts.digicert.com:444/x.crt",
                    "https://cacerts.digicert.com/../x.crt", "https://cacerts.digicert.com/x.crt?token=x"):
            with self.subTest(url=url):
                leaf = issue(tc.HOST, self.leaf_key, self.ca_key, self.ca, aia=url)
                with self.assertRaises(tc.ChainRecoveryError): tc.issuer_url(leaf)

    def test_expired_non_ca_root_and_wrong_signer_are_rejected(self):
        expired = issue("Test intermediate", self.ca_key, self.root_key, self.root, ca=True, expired=True)
        wrong_key = ec.generate_private_key(ec.SECP256R1())
        wrong = issue("Test intermediate", wrong_key, self.root_key, self.root, ca=True)
        for candidate in (expired, self.leaf, self.root, wrong):
            with self.subTest(candidate=candidate.subject):
                with self.assertRaises(tc.ChainRecoveryError): tc.check_issuer(self.leaf, candidate)

    def test_real_tls_needs_trusted_root_and_matching_hostname(self):
        cert_path, key_path = self.cache_dir / "leaf.crt", self.cache_dir / "key.pem"
        cert_path.write_bytes(pem(self.leaf))
        key_path.write_bytes(self.leaf_key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server.load_cert_chain(cert_path, key_path)
        # Merely downloading an intermediate cannot establish trust in its root.
        with self.assertRaises(ssl.SSLCertVerificationError):
            tls_handshake(tc.verified_context([self.ca]), server, tc.HOST)
        context = tc.verified_context([])
        context.load_verify_locations(cadata=pem(self.root).decode())
        with self.assertRaises(ssl.SSLCertVerificationError):
            tls_handshake(context, server, tc.HOST)  # trusted root, missing issuer
        context = tc.verified_context([self.ca])
        context.load_verify_locations(cadata=pem(self.root).decode())
        tls_handshake(context, server, tc.HOST)
        with self.assertRaises(ssl.SSLCertVerificationError):
            tls_handshake(context, server, "wrong.example")

    def test_custom_ca_bundle_replaces_instead_of_expanding_trust(self):
        bundle = self.cache_dir / "restricted.crt"
        bundle.write_bytes(pem(self.root))
        with mock.patch.dict(os.environ, {"WEBSOCKET_CLIENT_CA_BUNDLE": str(bundle)}):
            context = tc.verified_context([])
        self.assertEqual(context.get_ca_certs(binary_form=True), [der(self.root)])

    def test_total_recovery_deadline_releases_caller_without_late_cache(self):
        release = threading.Event()
        def stalled_probe(context):
            release.wait(0.5)
            return der(self.leaf)
        with mock.patch.object(tc, "RECOVERY_TIMEOUT", 0.02, create=True), \
                mock.patch.object(tc, "peer_certificate", side_effect=stalled_probe), \
                mock.patch.object(tc, "download_issuer", return_value=self.ca):
            start = time.monotonic()
            try:
                with self.assertRaises(tc.ChainRecoveryError): tc.recover(self.cache_dir)
                self.assertLess(time.monotonic() - start, 0.3)
            finally:
                release.set()
                lock = getattr(tc, "_RECOVERY_LOCK", None)
                if lock is not None:
                    self.assertTrue(lock.acquire(timeout=1))
                    lock.release()
        self.assertEqual(list(self.cache_dir.iterdir()), [])

    def test_recover_caches_only_after_full_verified_tls_probe(self):
        observations = []
        def probe(context):
            observations.append((context.verify_mode, context.check_hostname))
            return der(self.leaf)
        with mock.patch.object(tc, "peer_certificate", side_effect=probe), \
                mock.patch.object(tc, "download_issuer", return_value=self.ca) as download:
            context = tc.recover(self.cache_dir)
        self.assertEqual(observations, [(ssl.CERT_NONE, False), (ssl.CERT_REQUIRED, True)])
        self.assertFalse(context.verify_flags & getattr(ssl, "VERIFY_X509_PARTIAL_CHAIN", 0))
        self.assertEqual(tc.load_cache(self.cache_dir), [self.ca])
        download.assert_called_once_with("https://cacerts.digicert.com/Issuer.crt")

    def test_failed_final_validation_never_writes_cache(self):
        with mock.patch.object(tc, "peer_certificate", side_effect=[der(self.leaf), missing(10)]), \
                mock.patch.object(tc, "download_issuer", return_value=self.ca):
            with self.assertRaises(ssl.SSLCertVerificationError): tc.recover(self.cache_dir)
        self.assertEqual(list(self.cache_dir.iterdir()), [])

    def test_unknown_root_is_not_automatically_trusted(self):
        with mock.patch.object(tc, "peer_certificate", side_effect=[der(self.leaf), missing()]), \
                mock.patch.object(tc, "download_issuer", side_effect=[self.ca, self.root]):
            with self.assertRaises(tc.ChainRecoveryError): tc.recover(self.cache_dir)
        self.assertEqual(list(self.cache_dir.iterdir()), [])

    def test_corrupt_or_root_cache_is_ignored(self):
        cache = self.cache_dir / tc.CACHE_NAME
        cache.write_text("broken")
        self.assertEqual(tc.load_cache(self.cache_dir), [])
        tc.save_cache(self.cache_dir, [self.root])
        self.assertEqual(tc.load_cache(self.cache_dir), [])

    def test_expired_cache_is_ignored_and_atomic_failure_preserves_old_cache(self):
        expired = issue("Test intermediate", self.ca_key, self.root_key, self.root, ca=True, expired=True)
        tc.save_cache(self.cache_dir, [expired])
        self.assertEqual(tc.load_cache(self.cache_dir), [])
        tc.save_cache(self.cache_dir, [self.ca])
        original = (self.cache_dir / tc.CACHE_NAME).read_bytes()
        with mock.patch.object(tc.os, "replace", side_effect=OSError("simulated")):
            with self.assertRaises(OSError): tc.save_cache(self.cache_dir, [expired])
        self.assertEqual((self.cache_dir / tc.CACHE_NAME).read_bytes(), original)
        self.assertEqual(list(self.cache_dir.glob("*.tmp")), [])

    def test_verified_recovery_survives_cache_write_failure(self):
        with mock.patch.object(tc, "peer_certificate", return_value=der(self.leaf)), \
                mock.patch.object(tc, "download_issuer", return_value=self.ca), \
                mock.patch.object(tc, "save_cache", side_effect=OSError("simulated")):
            self.assertEqual(tc.recover(self.cache_dir).verify_mode, ssl.CERT_REQUIRED)

    def test_download_has_no_credentials_and_limits_redirects_and_size(self):
        response = mock.MagicMock()
        response.status_code = 200
        response.iter_content.return_value = [der(self.ca)]
        session = mock.MagicMock()
        session.get.return_value = response
        with mock.patch.object(tc.requests, "Session", return_value=session):
            self.assertEqual(tc.download_issuer("https://cacerts.digicert.com/Issuer.crt"), self.ca)
        self.assertIs(session.trust_env, False)
        kwargs = session.get.call_args.kwargs
        self.assertFalse(kwargs["allow_redirects"])
        self.assertIsNot(kwargs["verify"], False)
        self.assertNotIn("Cookie", kwargs.get("headers", {}))
        for status, body in ((302, b""), (200, b"x" * (tc.MAX_CERT_BYTES + 1))):
            response.status_code = status
            response.iter_content.return_value = [body]
            with mock.patch.object(tc.requests, "Session", return_value=session):
                with self.assertRaises(tc.ChainRecoveryError):
                    tc.download_issuer("https://cacerts.digicert.com/Issuer.crt")

    def test_slow_download_is_rejected(self):
        response = mock.MagicMock()
        response.status_code = 200
        response.iter_content.return_value = [der(self.ca)]
        session = mock.MagicMock()
        session.get.return_value = response
        with mock.patch.object(tc.requests, "Session", return_value=session), \
                mock.patch.object(tc.time, "monotonic", side_effect=[0, 100]):
            with self.assertRaises(tc.ChainRecoveryError):
                tc.download_issuer("https://cacerts.digicert.com/Issuer.crt")

    def test_peer_inspection_sends_no_http_request_to_target(self):
        connection = mock.MagicMock()
        connection.sock.getpeercert.return_value = der(self.leaf)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        with mock.patch.object(tc, "get_proxy_info", return_value=(None, 0, None)), \
                mock.patch.object(tc.http.client, "HTTPSConnection", return_value=connection):
            self.assertEqual(tc.peer_certificate(context), der(self.leaf))
        connection.connect.assert_called_once()
        connection.request.assert_not_called()
        connection.close.assert_called_once()

    def test_proxy_probe_uses_connect_without_weibo_cookie(self):
        connection = mock.MagicMock()
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        with mock.patch.object(tc, "get_proxy_info", return_value=("proxy.test", 8080, None)), \
                mock.patch.dict(os.environ, {"https_proxy": "http://proxy.test:8080"}), \
                mock.patch.object(tc.http.client, "HTTPSConnection", return_value=connection) as factory:
            tc.peer_certificate(context)
        self.assertEqual(factory.call_args.args, ("proxy.test", 8080))
        connection.set_tunnel.assert_called_once_with(tc.HOST, 443, headers={})
        connection.request.assert_not_called()

    def test_all_proxy_does_not_change_websocket_probe_route(self):
        connection = mock.MagicMock()
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        with mock.patch.dict(os.environ, {"ALL_PROXY": "http://proxy.test:8080", "all_proxy": "http://proxy.test:8080",
                                          "HTTPS_PROXY": "", "https_proxy": "", "NO_PROXY": "", "no_proxy": ""}), \
                mock.patch.object(tc.http.client, "HTTPSConnection", return_value=connection) as factory:
            tc.peer_certificate(context)
        self.assertEqual(factory.call_args.args, (tc.HOST, 443))

    def test_normal_connection_never_reads_cache_or_downloads(self):
        with mock.patch.object(tc.websocket, "create_connection", return_value="ok"), \
                mock.patch.object(tc, "load_cache") as load, mock.patch.object(tc, "recover") as recover:
            self.assertEqual(tc.connect_websocket(self.cache_dir, header={"Cookie": "fake"}), "ok")
        load.assert_not_called(); recover.assert_not_called()

    def test_wrong_hostname_never_triggers_recovery(self):
        for code in (9, 10, 62):  # not yet valid, expired, wrong hostname
            with self.subTest(code=code), \
                    mock.patch.object(tc.websocket, "create_connection", side_effect=missing(code)), \
                    mock.patch.object(tc, "recover") as recover:
                with self.assertRaises(ssl.SSLCertVerificationError): tc.connect_websocket(self.cache_dir)
            recover.assert_not_called()

    def test_explicit_proxy_route_is_not_silently_changed(self):
        with mock.patch.object(tc.websocket, "create_connection", side_effect=missing()), \
                mock.patch.object(tc, "recover") as recover:
            with self.assertRaises(tc.ChainRecoveryError):
                tc.connect_websocket(self.cache_dir, http_proxy_host="explicit.proxy")
        recover.assert_not_called()

    def test_warm_cache_avoids_download(self):
        tc.save_cache(self.cache_dir, [self.ca])
        with mock.patch.object(tc.websocket, "create_connection", side_effect=[missing(), "ok"]) as connect, \
                mock.patch.object(tc, "recover") as recover:
            self.assertEqual(tc.connect_websocket(self.cache_dir), "ok")
        self.assertEqual(connect.call_args.kwargs["sslopt"]["context"].verify_mode, ssl.CERT_REQUIRED)
        recover.assert_not_called()

    def test_changed_issuer_triggers_refresh_then_verified_connection(self):
        tc.save_cache(self.cache_dir, [self.ca])
        context = ssl.create_default_context()
        with mock.patch.object(tc.websocket, "create_connection", side_effect=[missing(), missing(), "ok"]) as connect, \
                mock.patch.object(tc, "recover", return_value=context) as recover:
            self.assertEqual(tc.connect_websocket(self.cache_dir), "ok")
        recover.assert_called_once_with(self.cache_dir)
        self.assertIs(connect.call_args.kwargs["sslopt"]["context"], context)


if __name__ == "__main__": unittest.main()
