import io
import json
import unittest
from unittest.mock import patch
from svcdash import magpie_update as update
from svcdash.handler import Handler


class Response(io.BytesIO):
    status = 200


class Headers:
    def __init__(self, **values):
        self.values = values

    def get_all(self, key):
        value = self.values.get(key)
        return [value] if value is not None else []

    def get(self, key, default=None):
        return self.values.get(key, default)


class UpdateTest(unittest.TestCase):
    def setUp(self):
        self.saved = update._cached, update._cached_at, update._starting
        update._cached, update._cached_at, update._starting = None, 0, False
        self.addCleanup(self.restore)

    def restore(self):
        update._cached, update._cached_at, update._starting = self.saved

    def test_projection_is_closed_and_rejects_private_strings(self):
        row = update.project({'state': 'downloading', 'current': '0.1.1', 'latest': '0.1.2',
            'done': 5, 'total': 10, 'notes': 'private', 'error': 'private', 'url': 'private'})
        self.assertEqual(row, {'available': True, 'current': '0.1.1', 'latest': '0.1.2',
                              'state': 'downloading', 'progress': {'done': 5, 'total': 10}})
        self.assertEqual(update.project(row), row)
        waiting = update.project({'state':'ready','current':'0.1.1','latest':'0.1.2','waiting':True,
                                  'busy':{'requests':3,'tools':1,'path':'private'}})
        self.assertEqual(waiting['busy'], {'requests':3,'tools':1})
        malformed = update.project({'state': [], 'current': '/private/path', 'latest': 'secret'})
        self.assertEqual(malformed, {'available': False, 'current': '', 'latest': '', 'state': 'unavailable'})
        self.assertNotIn('progress', update.project({'state': 'downloading', 'done': True, 'total': 4}))

    def test_status_only_reads_once_per_cache_window(self):
        with patch.object(update, '_request', return_value={'state': 'ready', 'current': '0.1.1', 'latest': '0.1.2'}) as read:
            self.assertTrue(update.status()['available'])
            update.status()
        read.assert_called_once_with('GET', 'update')

    def test_failed_status_is_safe_and_cached(self):
        with patch.object(update, '_request', side_effect=OSError('private upstream failure')) as read:
            self.assertEqual(update.status()['state'], 'unavailable')
            self.assertEqual(update.status()['state'], 'unavailable')
        self.assertEqual(read.call_count, 1)

    def test_fixed_allowlist_and_no_redirects_or_proxies(self):
        with patch.object(update.magpie, '_discover_magpie_key', return_value='fixture'), \
             patch.object(update.urllib.request, 'build_opener') as build:
            build.return_value.open.return_value = Response(b'{"state":"ready"}')
            update._request('POST', 'update/install')
            req = build.return_value.open.call_args.args[0]
            self.assertTrue(req.full_url.endswith('/api/update/install'))
            self.assertEqual(req.data, b'{}')
            self.assertEqual(req.method, 'POST')
            self.assertEqual(build.call_args.args[0].proxies, {})
            self.assertIsInstance(build.call_args.args[1], update._NoRedirect)
            for method, path in [('GET', 'update?fresh=1'), ('POST', 'update/check'), ('POST', 'restart'), ('GET', '../update')]:
                with self.assertRaises(ValueError):
                    update._request(method, path)
            self.assertEqual(build.call_count, 1)

    def test_start_requires_empty_object_and_deduplicates(self):
        with patch.object(update, '_request', return_value={'state': 'ready', 'current': '0.1.1', 'latest': '0.1.2'}), \
             patch.object(update.threading, 'Thread') as thread:
            for body in ({'force': True}, {'path': 'arbitrary'}, [], None):
                self.assertEqual(update.start(body)[0], 400)
            code, row = update.start({})
            self.assertEqual(code, 202)
            self.assertEqual(row['state'], 'installing')
            self.assertEqual(update.start({})[0], 409)
            thread.assert_called_once()
        update._starting = False
        with patch.object(update, 'status', return_value=update.project({'state': 'latest'})), \
             patch.object(update.threading, 'Thread') as thread:
            self.assertEqual(update.start({})[0], 409)
            thread.assert_not_called()

    def test_install_never_retries_a_disconnected_request(self):
        with patch.object(update, '_request', side_effect=OSError('connection closed')) as upstream:
            update._starting = True
            update._install()
        upstream.assert_called_once_with('POST', 'update/install')
        self.assertFalse(update._starting)
        self.assertIsNone(update._cached)

    def test_get_status_can_be_read_without_session(self):
        handler = object.__new__(Handler)
        handler.path = '/api/magpie/update'
        handler.headers = {}
        with patch.object(handler, '_login_origin', return_value=None), \
             patch.object(handler, '_send_json') as send, \
             patch.object(update, 'status', return_value={'available': False}) as upstream:
            handler._handle_get(handler.path)
        upstream.assert_called_once()
        send.assert_called_once_with(200, {'available': False})

    def test_local_same_origin_magpie_update_does_not_require_svc_login(self):
        handler = object.__new__(Handler)
        handler.path = '/api/magpie/update'
        handler.headers = Headers(Origin='http://192.168.3.82', Host='192.168.3.82',
                                  **{'Content-Type':'application/json', 'Content-Length':'2'})
        handler.client_address = ('192.168.3.10', 45000)
        handler.rfile = io.BytesIO(b'{}')
        handler.close_connection = False
        with patch.object(handler, '_login_origin', return_value=None), \
             patch.object(handler, '_session_cookie', return_value=''), \
             patch.object(Handler, '_send_json') as send, \
             patch('svcdash.handler.auth.valid', return_value=None), \
             patch.object(update, 'start', return_value=(202, {'state':'installing'})) as start:
            handler.do_POST()
        start.assert_called_once_with({})
        send.assert_called_once_with(202, {'state':'installing'})

    def test_magpie_update_origin_rejects_public_or_cross_origin_peers(self):
        handler = object.__new__(Handler)
        handler.path = '/api/magpie/update'
        handler.client_address = ('192.168.3.10', 45000)
        handler.headers = Headers(Origin='https://svc.example.com', Host='svc.example.com')
        self.assertEqual(handler._private_magpie_update_origin(), 'https://svc.example.com')
        handler.headers = Headers(Origin='https://evil.example', Host='svc.example.com')
        self.assertIsNone(handler._private_magpie_update_origin())
        handler.headers = Headers(Origin='https://svc.example.com', Host='svc.example.com')
        handler.client_address = ('8.8.8.8', 45000)
        self.assertIsNone(handler._private_magpie_update_origin())

    def test_other_mutations_still_require_svc_login(self):
        handler = object.__new__(Handler)
        handler.path = '/api/magpie/groups/save'
        handler.headers = Headers(Origin='http://127.0.0.1', Host='127.0.0.1', **{'Content-Type':'application/json','Content-Length':'2'})
        handler.client_address = ('127.0.0.1', 45000)
        handler.rfile = io.BytesIO(b'{}')
        handler.close_connection = False
        with patch.object(handler, '_login_origin', return_value='http://127.0.0.1'), \
             patch.object(handler, '_session_cookie', return_value=''), \
             patch.object(Handler, '_login_required') as rejected, \
             patch('svcdash.handler.auth.valid', return_value=None):
            handler.do_POST()
        rejected.assert_called_once()


if __name__ == '__main__':
    unittest.main()
