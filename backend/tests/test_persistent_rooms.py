import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from uuid import UUID

from sqlalchemy import select, func

from app.db.models import AuthSession, RoomParticipant, RoomSession
from app.db.session import SessionLocal
from app.services import meeting_rooms as service
from test_meeting_rooms import meeting, auth, join


def test_empty_room_survives_year_and_owner_can_recover_link(meeting, monkeypatch):
    c, account, owner = meeting
    c.post('/api/rooms/leave', headers=auth(owner['token']))
    with SessionLocal() as db:
        p = db.get(RoomParticipant, UUID(owner['participant_id']))
        db.get(AuthSession, p.auth_session_id).expires_at = service.now() + timedelta(days=1000)
        db.commit()
    future = service.now() + timedelta(days=365)
    monkeypatch.setattr(service, 'now', lambda: future)
    assert service.expire_sessions() == []
    guest = join(c, owner)
    assert guest.status_code == 200, guest.text
    assert c.get('/api/rooms/state', headers=auth(guest.json()['token'])).json()['owner_deadline'] is None
    restored = c.post('/api/rooms/start', headers=auth(account), json={})
    assert restored.status_code == 200, restored.text
    assert restored.json()['invite'] == owner['invite']
    assert restored.json()['session_id'] == owner['session_id']
    assert c.get('/api/rooms/mine', headers=auth(account)).json()['invite'] == owner['invite']


def test_repeated_fresh_guest_visits_do_not_exhaust_link(meeting):
    c, _, owner = meeting
    for _ in range(60):
        response = join(c, owner)
        assert response.status_code == 200, response.text
        assert c.post('/api/rooms/leave', headers=auth(response.json()['token'])).status_code == 200
    info = c.get('/api/rooms/invite/' + owner['invite']).json()
    assert info['remaining_uses'] is None and info['expires_at'] is None and info['can_join']


def test_close_revokes_every_old_capability_and_creates_one_new_link(meeting, monkeypatch):
    c, account, owner = meeting
    guest = join(c, owner).json()
    original_cleanup = service.cleanup
    async def unavailable(_):
        raise RuntimeError('Test media cleanup unavailable')
    monkeypatch.setattr(service, 'cleanup', unavailable)
    closed = c.post('/api/rooms/control', headers=auth(owner['token']), json={'action': 'end'})
    assert closed.status_code == 200, closed.text
    new_link = closed.json()['next_invite']
    assert new_link and new_link != owner['invite']
    assert join(c, owner).status_code == 410
    assert c.post('/api/rooms/heartbeat', headers=auth(guest['token'])).status_code == 410
    assert service.media_permission('meeting-' + owner['session_id'], guest['participant_id']) is None
    assert join(c, {'invite': new_link}).status_code == 200
    with ThreadPoolExecutor(max_workers=4) as pool:
        replies = list(pool.map(lambda _: c.post('/api/rooms/start', headers=auth(account), json={}), range(4)))
    assert all(r.status_code == 200 for r in replies)
    assert {r.json()['invite'] for r in replies} == {new_link}
    assert len({r.json()['session_id'] for r in replies}) == 1
    with SessionLocal() as db:
        old = db.get(RoomSession, UUID(owner['session_id']))
        assert old.ended_at is not None
        assert db.scalar(select(func.count()).select_from(RoomSession).where(
            RoomSession.room_id == old.room_id, RoomSession.ended_at.is_(None))) == 1
    monkeypatch.setattr(service, 'cleanup', original_cleanup)
    asyncio.run(service.cleanup(UUID(owner['session_id'])))
    assert c.get('/api/rooms/invite/' + new_link).status_code == 200


def test_invite_is_encrypted_and_legacy_links_survive_upgrade(meeting):
    c, account, owner = meeting
    mid = UUID(owner['session_id'])
    with SessionLocal() as db:
        m = db.get(RoomSession, mid)
        assert owner['invite'].encode() not in m.encrypted_invite
        assert service.invitation(m) == owner['invite']
        m.encrypted_invite = None  # Simulate the old hash-only schema data.
        db.commit()
    renewed = c.post('/api/rooms/start', headers=auth(account), json={}).json()['invite']
    assert renewed != owner['invite']
    assert join(c, owner).status_code == 200
    assert join(c, {'invite': renewed}).status_code == 200
    assert c.post('/api/rooms/start', headers=auth(account), json={}).json()['invite'] == renewed
    c.post('/api/rooms/control', headers=auth(owner['token']), json={'action': 'end'})
    assert join(c, owner).status_code == 410
    assert join(c, {'invite': renewed}).status_code == 410


def test_cleanup_never_deletes_an_open_room(meeting):
    c, _, owner = meeting
    asyncio.run(service.cleanup(UUID(owner['session_id'])))
    assert join(c, owner).status_code == 200
