import asyncio

from fastapi import HTTPException
from starlette.responses import JSONResponse
from starlette.testclient import TestClient

from app.api.dependencies import upload_admission
from app.core.config import get_settings
from app.main import app


def test_thirty_key_senders_can_progress_while_file_uploads_are_busy(monkeypatch):
    monkeypatch.setattr(upload_admission, '_authenticate', lambda *args: None)

    async def scenario():
        release = asyncio.Event()
        files_ready, keys_ready = asyncio.Event(), asyncio.Event()
        entered = {'file': 0, 'media': 0}

        async def downstream(scope, receive, send):
            kind = 'media' if '/media-encryption/' in scope['path'] else 'file'
            entered[kind] += 1
            if entered['file'] == 4:
                files_ready.set()
            if entered['media'] == 30:
                keys_ready.set()
            await release.wait()
            await receive()
            await JSONResponse({'ok': True})(scope, receive, send)

        middleware = upload_admission.UploadAdmissionMiddleware(downstream)

        async def request(media):
            messages = []
            async def receive():
                return {'type': 'http.request', 'body': b'{}', 'more_body': False}
            async def send(message):
                messages.append(message)
            await middleware({'type': 'http', 'method': 'POST',
                'path': '/api/media-encryption/claim' if media else '/api/uploads',
                'headers': [(b'content-type', b'application/json' if media else b'multipart/form-data; boundary=test'),
                            (b'authorization', b'Bearer local-test'), (b'x-media-token', b'local-test'),
                            (b'content-length', b'2')]}, receive, send)
            return messages[0]['status']

        pending = [asyncio.create_task(request(False)) for _ in range(4)]
        try:
            await asyncio.wait_for(files_ready.wait(), timeout=1)
            pending += [asyncio.create_task(request(True)) for _ in range(30)]
            # Every sender must enter while all four slow file requests are held.
            await asyncio.wait_for(keys_ready.wait(), timeout=1)
        finally:
            release.set()
            statuses = await asyncio.gather(*pending)
        assert statuses == [200] * 34

    asyncio.run(scenario())


def test_admission_rejection_retains_cors_and_retry_status(monkeypatch):
    def reject(*args):
        raise HTTPException(429, 'Test capacity reached')
    monkeypatch.setattr(upload_admission, '_authenticate', reject)
    origin = get_settings().cors_origins[0]
    response = TestClient(app).post('/api/media-encryption/claim', json={},
        headers={'Origin': origin, 'X-Media-Token': 'local-test'})
    assert response.status_code == 429
    assert response.headers['access-control-allow-origin'] == origin
    assert response.headers['cache-control'] == 'no-store'
