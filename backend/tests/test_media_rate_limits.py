from collections import Counter
from uuid import uuid4

from fastapi import HTTPException
from starlette.responses import JSONResponse
from starlette.testclient import TestClient
from starlette.applications import Starlette
from starlette.routing import Route

from app.core.config import get_settings
from app.core.security import create_signed_token
from app.services import rate_limits


def test_thirty_encrypted_call_clients_behind_one_nat_have_separate_verified_budgets(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, 'rate_limits_enabled', True)
    counts = Counter()
    def limit(scope, identity, maximum, seconds):
        counts[scope, identity] += 1
        if counts[scope, identity] > maximum:
            raise HTTPException(429, 'Too many requests')
    monkeypatch.setattr(rate_limits, 'enforce_limit', limit)
    async def endpoint(request):
        return JSONResponse({'ok': True})
    application = Starlette(routes=[Route('/api/media-encryption/state', endpoint)])
    with TestClient(rate_limits.RateLimitMiddleware(application)) as client:
        for _ in range(30):
            identity = str(uuid4())
            token = create_signed_token({'kind': 'media-encryption', 'room': 'meeting-' + str(uuid4()),
                                         'identity': identity}, settings.secret_key, 120)
            for _ in range(45):
                response = client.get('/api/media-encryption/state', headers={'X-Media-Token': token})
                assert response.status_code == 200
        assert len(counts) == 30
        assert set(counts.values()) == {45}
        # A forged device header or an expired/wrong-purpose capability cannot
        # create trusted buckets and remains subject to the source IP limit.
        invalid = [
            'forged',
            create_signed_token({'kind': 'media-encryption', 'room': 'room', 'identity': str(uuid4())}, settings.secret_key, -10),
            create_signed_token({'kind': 'different', 'room': 'room', 'identity': str(uuid4())}, settings.secret_key, 120),
        ]
        for token in invalid:
            assert client.get('/api/media-encryption/state', headers={
                'X-Media-Token': token, 'X-Media-Device': str(uuid4())}).status_code == 200
        assert counts['http', 'testclient'] == 3
        counts['http', 'testclient'] = 1200
        assert client.get('/api/media-encryption/state', headers={'X-Media-Device': str(uuid4())}).status_code == 429
