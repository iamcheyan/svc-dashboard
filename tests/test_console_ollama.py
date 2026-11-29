import io
import json
import unittest
from unittest.mock import call, patch

from svcdash import console_ollama as ollama


class ConsoleOllamaTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(ollama.os.environ, {}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def test_inventory_merges_loaded_and_installed_without_forwarding_extra_fields(self):
        expires = "2026-12-01T11:00:00.123456789Z"
        with patch.object(ollama, "_request", side_effect=[
            {"models": [{"name": "b", "size": 24, "digest": "private"}, {"name": "a", "size": 12}]},
            {"models": [{"name": "b", "size": 36, "size_vram": 30, "expires_at": expires},
                        {"model": "c", "size": 42, "size_vram": True, "expires_at": "invalid"}]},
        ]) as request:
            self.assertEqual(ollama.inventory(), (200, {
                "ok": True, "canUnload": False, "models": [
                    {"name": "a", "loaded": False, "size": 12, "vram": 0, "expiresAt": None},
                    {"name": "b", "loaded": True, "size": 24, "vram": 30, "expiresAt": expires},
                    {"name": "c", "loaded": True, "size": 42, "vram": None, "expiresAt": None},
                ],
            }))
        self.assertEqual(request.call_args_list, [call(ollama._DEFAULT_URL, path) for path in ("/api/tags", "/api/ps")])

    def test_remote_is_read_only_without_exact_opt_in(self):
        for flag in ("", "true", "0", " 1"):
            with self.subTest(flag=flag), patch.dict(ollama.os.environ, {
                "SVC_CONSOLE_OLLAMA_URL": "https://ollama.invalid/",
                "SVC_CONSOLE_OLLAMA_UNLOAD": flag,
            }), patch.object(ollama, "_request") as request:
                self.assertEqual(ollama.unload({"model": "a", "confirm": True}),
                                 (403, {"ok": False, "code": "ollama_unload_disabled"}))
                request.assert_not_called()

    def test_unload_rejects_invalid_body_without_network(self):
        ollama.os.environ["SVC_CONSOLE_OLLAMA_UNLOAD"] = "1"
        for body in (None, [], {}, {"model": "a", "confirm": 1}, {"model": "a\n", "confirm": True},
                     {"model": "a", "confirm": True, "url": "https://other.invalid"}):
            with self.subTest(body=body), patch.object(ollama, "_request") as request:
                self.assertEqual(ollama.unload(body), (400, {"ok": False, "code": "invalid_request"}))
                request.assert_not_called()

    def test_unload_uses_exact_loaded_name_not_an_alias(self):
        ollama.os.environ["SVC_CONSOLE_OLLAMA_UNLOAD"] = "1"
        with patch.object(ollama, "_request", return_value={"models": [{"name": "a:latest"}]}) as request:
            self.assertEqual(ollama.unload({"model": "a", "confirm": True}),
                             (409, {"ok": False, "code": "model_not_loaded"}))
            request.assert_called_once_with(ollama._DEFAULT_URL, "/api/ps")

    def test_unload_verifies_after_non_streaming_keep_alive_request(self):
        base = "https://ollama.invalid/prefix"
        ollama.os.environ.update(SVC_CONSOLE_OLLAMA_UNLOAD="1", SVC_CONSOLE_OLLAMA_URL=base + "/")
        loaded = {"models": [{"name": "org/a:latest"}]}
        for after, expected in ((loaded, (202, "scheduled")), ({"models": []}, (200, "unloaded"))):
            with self.subTest(after=after), patch.object(ollama, "_request", side_effect=[
                loaded, {"done": True, "done_reason": "unload"}, after,
            ]) as request:
                status, result = ollama.unload({"model": "org/a:latest", "confirm": True})
                self.assertEqual((status, result["status"]), expected)
                self.assertTrue(result["ok"])
                self.assertEqual(request.call_args_list, [
                    call(base, "/api/ps"),
                    call(base, "/api/generate", {"model": "org/a:latest", "keep_alive": 0, "stream": False}),
                    call(base, "/api/ps"),
                ])

    def test_unload_does_not_treat_failed_verification_as_scheduled(self):
        ollama.os.environ["SVC_CONSOLE_OLLAMA_UNLOAD"] = "1"
        with patch.object(ollama, "_request", side_effect=[
            {"models": [{"name": "a"}]}, {"done": True}, {"models": None},
        ]):
            self.assertEqual(ollama.unload({"model": "a", "confirm": True}),
                             (502, {"ok": False, "code": "ollama_unload_unverified"}))

    def test_bad_config_is_rejected_before_network(self):
        for url in ("file:///tmp/ollama", "http://user@host", "http://host:65536", "http://host/?", ""):
            with self.subTest(url=url), patch.dict(ollama.os.environ, SVC_CONSOLE_OLLAMA_URL=url), \
                    patch.object(ollama, "_request") as request:
                self.assertEqual(ollama.inventory(), (503, {"ok": False, "code": "ollama_bad_config"}))
                request.assert_not_called()

    def test_transport_rejects_redirect_using_no_proxy(self):
        def redirect(connection):
            self.assertEqual((connection.host, connection.port), ("127.0.0.1", 11434))
            return b"HTTP/1.1 302 Found\r\nLocation: https://other.invalid/api/tags\r\nContent-Length: 0\r\n\r\n"

        self._test_wire_error(redirect)

    def test_transport_bounds_response_bytes(self):
        data = json.dumps({"models": [], "padding": "x" * ollama._MAX_BYTES}).encode()
        self._test_wire_error(lambda _: b"HTTP/1.1 200 OK\r\n\r\n" + data)

    def _test_wire_error(self, response):
        class FakeSocket:
            def makefile(self, *args):
                return self.stream

            def close(self):
                pass

        def get_response(connection):
            sock = FakeSocket()
            sock.stream = io.BytesIO(response(connection))
            result = ollama.http.client.HTTPResponse(sock)
            result.begin()
            return result

        with patch.dict(ollama.os.environ, http_proxy="http://proxy.invalid:80"), \
                patch.object(ollama.http.client.HTTPConnection, "request"), \
                patch.object(ollama.http.client.HTTPConnection, "getresponse", autospec=True, side_effect=get_response) as receive:
            self.assertEqual(ollama.inventory(), (502, {"ok": False, "code": "ollama_unavailable"}))
            receive.assert_called_once()
