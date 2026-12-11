"""Authenticate and bound form bodies before FastAPI runs its form parser."""
import asyncio

from fastapi import HTTPException
from starlette.responses import JSONResponse

from app.api.dependencies.auth import resolve_user_from_token
from app.core.config import get_settings
from app.db.session import SessionLocal


def _authenticate(token, path=''):
    if path.startswith(get_settings().api_prefix + '/media-encryption/'):
        from app.services.media_encryption import authorize
        authorize(token)
        return
    with SessionLocal() as db:
        if path == get_settings().api_prefix + '/rooms/uploads':
            from app.services.meeting_rooms import principal
            principal(db, token)
            return
        user = resolve_user_from_token(token, db)
        if path.startswith(get_settings().api_prefix + '/admin/news') and not user.is_admin:
            raise HTTPException(403, 'Требуются права администратора системы')


class UploadTooLarge(HTTPException):
    def __init__(self):
        super().__init__(413, 'Upload too large')


class UploadAdmissionMiddleware:
    def __init__(self, app):
        self.app = app
        self.slots = asyncio.Semaphore(4)
        # Small call-key messages must not queue behind multi-megabyte files.
        # Keep a bounded lane large enough for a whole 30-person call to join.
        self.media_slots = asyncio.Semaphore(32)

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        headers = dict(scope.get('headers', []))
        content_type = headers.get(b'content-type', b'').split(b';', 1)[0].strip().lower()
        path = scope.get('path', '').rstrip('/')
        secret_body = path.startswith(get_settings().api_prefix + '/secret/') and scope.get('method') in {'POST','PUT','PATCH'}
        media_body = path.startswith(get_settings().api_prefix + '/media-encryption/') and scope.get('method') in {'POST','PUT','PATCH'}
        secret_body = secret_body or media_body
        if content_type not in {b'multipart/form-data', b'application/x-www-form-urlencoded'} and not secret_body:
            return await self.app(scope, receive, send)
        authorization = headers.get(b'authorization', b'').decode('latin-1')
        if media_body:
            authorization = 'Bearer '+headers.get(b'x-media-token',b'').decode('latin-1')
        try:
            if not authorization.startswith('Bearer '):
                raise HTTPException(401, 'Authentication required')
            await asyncio.to_thread(_authenticate, authorization[7:], path)
        except HTTPException as exc:
            return await JSONResponse({'detail': exc.detail}, status_code=exc.status_code)(scope, receive, send)
        maximum = get_settings().max_message_upload_bytes + 1024 * 1024
        if path.startswith(get_settings().api_prefix + '/admin/news'):
            maximum = 4 * 1024 * 1024 + 128 * 1024
        elif secret_body:
            maximum = 1024*1024+16 if content_type == b'application/octet-stream' else 256*1024
        elif content_type == b'application/x-www-form-urlencoded':
            maximum = 64 * 1024
        elif path.endswith('/icon-file') or path == get_settings().api_prefix + '/me/profile':
            maximum = 2 * 1024 * 1024 + 64 * 1024
        elif path.endswith('/icon') or path == get_settings().api_prefix + '/inventory/catalog':
            maximum = 10 * 1024 * 1024 + 64 * 1024
        try:
            length = int(headers.get(b'content-length', b'0'))
        except ValueError:
            return await JSONResponse({'detail': 'Invalid content length'}, status_code=400)(scope, receive, send)
        if length < 0 or length > maximum:
            return await JSONResponse({'detail': 'Upload too large'}, status_code=413)(scope, receive, send)
        slots = self.media_slots if media_body else self.slots
        try:
            await asyncio.wait_for(slots.acquire(), timeout=2 if media_body else 0.2)
        except asyncio.TimeoutError:
            return await JSONResponse({'detail': 'Upload capacity reached'}, status_code=429, headers={'Retry-After': '5'})(scope, receive, send)
        total = 0
        async def bounded_receive():
            nonlocal total
            message = await receive()
            total += len(message.get('body', b''))
            if total > maximum:
                raise UploadTooLarge()
            return message
        try:
            await self.app(scope, bounded_receive, send)
        except UploadTooLarge:
            await JSONResponse({'detail': 'Upload too large'}, status_code=413)(scope, receive, send)
        finally:
            slots.release()
