"""Fixed loopback metadata reads; also runs standalone on enrolled devices."""
import http.client
import json
import re

_MAX_BYTES = 256 * 1024
_MAX_MODELS = 64


class AuthRequired(Exception):
    pass


def _get(port, path):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=1.5)
    try:
        conn.request('GET', path, headers={'Accept': 'application/json'})
        response = conn.getresponse()
        if response.status in (401, 403):
            raise AuthRequired
        if response.status != 200:
            raise ValueError('unexpected status')
        body = response.read(_MAX_BYTES + 1)
        if len(body) > _MAX_BYTES:
            raise ValueError('oversized model list')
        value = json.loads(body)
        if not isinstance(value, dict):
            raise ValueError('invalid model list')
        return value
    finally:
        conn.close()


def valid_name(value):
    return isinstance(value, str) and re.fullmatch(r'[\w][\w.()+ /:@-]{0,199}', value) is not None


def context_size(*values):
    return next((value for value in values if type(value) is int and 0 < value <= 2**32), None)


def _read_models(port, path, key, name_key):
    rows = _get(port, path).get(key)
    if not isinstance(rows, list):
        raise ValueError('missing model list')
    return [row for row in rows[:_MAX_MODELS] if isinstance(row, dict) and valid_name(row.get(name_key))]


def _result(read):
    try:
        return {'status': 'ready', 'models': read()}
    except ConnectionRefusedError:
        status = 'not_listening'
    except AuthRequired:
        status = 'auth'
    except (OSError, ValueError, http.client.HTTPException, RecursionError):
        status = 'unavailable'
    return {'status': status, 'models': []}


def openai_models():
    def read():
        result = []
        for row in _read_models(8002, '/v1/models', 'data', 'id'):
            modalities = row.get('input_modalities')
            vision = row.get('vision')
            result.append({'name': row['id'], 'context': context_size(row.get('context_length'), row.get('max_model_len')),
                           'vision': vision if type(vision) is bool else 'image' in modalities if isinstance(modalities, list) else None})
        return result
    return _result(read)


def ollama_models():
    def read():
        models = _read_models(11434, '/api/tags', 'models', 'name')
        try:
            loaded = {row['name']: row for row in _read_models(11434, '/api/ps', 'models', 'name')}
        except (OSError, ValueError, http.client.HTTPException, RecursionError, AuthRequired):
            loaded = None  # Installed inventory is still usable; residency is unknown.
        running = loaded or {}
        return [{'name': name, 'loaded': name in loaded if loaded is not None else None,
                 'context': context_size(running.get(name, {}).get('context_length')), 'vision': None}
                for name in dict.fromkeys([row['name'] for row in models] + list(running))][:_MAX_MODELS]
    return _result(read)


if __name__ == '__main__':
    print(json.dumps({'openai': openai_models(), 'ollama': ollama_models()}))
