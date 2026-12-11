import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from livekit import api

from app.db.models import RoomParticipant
from app.db.session import SessionLocal
from app.services import call_reactions as reactions
from test_meeting_rooms import meeting, auth, join


@pytest.fixture
def media(monkeypatch):
    room = SimpleNamespace(get_participant=AsyncMock(), send_data=AsyncMock())
    class Client:
        async def __aenter__(self):
            return SimpleNamespace(room=room)
        async def __aexit__(self, *_):
            pass
    monkeypatch.setattr(reactions, '_client', Client)
    return room


def test_guest_reaction_uses_persisted_identity_and_sfu_server_packet(meeting, media):
    client, _, owner = meeting
    guest = join(client, owner).json()
    media.get_participant.return_value = SimpleNamespace(metadata=json.dumps({
        'meeting': owner['session_id'], 'auth_sid': None}))
    response = client.post('/api/rooms/reaction', headers=auth(guest['token']),
                           json={'emoji': '❤️', 'name': 'Forged owner', 'participant_id': owner['participant_id']})
    assert response.status_code == 200, response.text
    event = response.json()
    assert event['name'] == 'Guest' and event['participant_id'] == guest['participant_id']
    packet = media.send_data.call_args.args[0]
    assert packet.room == 'meeting-' + owner['session_id']
    assert packet.topic == reactions.TOPIC and packet.kind == api.DataPacket.RELIABLE
    assert json.loads(packet.data) == event
    assert UUID(event['id']) and event['sent_at'] > 0
    # Muting media does not remove a listener's right to react.
    client.post('/api/rooms/control', headers=auth(owner['token']),
                json={'action': 'silence', 'participant_id': guest['participant_id']})
    assert client.post('/api/rooms/reaction', headers=auth(guest['token']), json={'emoji': '👍'}).status_code == 200
    client.post('/api/rooms/control', headers=auth(owner['token']),
                json={'action': 'kick', 'participant_id': guest['participant_id']})
    assert client.post('/api/rooms/reaction', headers=auth(guest['token']), json={'emoji': '👍'}).status_code == 403


def test_owner_reaction_requires_same_active_account_session(meeting, media):
    client, _, owner = meeting
    media.get_participant.return_value = SimpleNamespace(metadata=json.dumps({
        'meeting': owner['session_id'], 'auth_sid': str(uuid4())}))
    assert client.post('/api/rooms/reaction', headers=auth(owner['token']), json={'emoji': '👏'}).status_code == 403
    media.send_data.assert_not_called()
    with SessionLocal() as db:
        participant = db.get(RoomParticipant, UUID(owner['participant_id']))
        sid = str(participant.auth_session_id)
    media.get_participant.return_value.metadata = json.dumps({'meeting': owner['session_id'], 'auth_sid': sid})
    assert client.post('/api/rooms/reaction', headers=auth(owner['token']), json={'emoji': '👏'}).status_code == 200
    assert client.post('/api/rooms/reaction', headers=auth(owner['token']), json={'emoji': 'invalid'}).status_code == 422
    client.post('/api/rooms/leave', headers=auth(owner['token']))
    assert client.post('/api/rooms/reaction', headers=auth(owner['token']), json={'emoji': '👏'}).status_code == 409


def test_voice_endpoint_uses_account_identity_and_checks_call_permissions(meeting, media, monkeypatch):
    client, account, owner = meeting
    with SessionLocal() as db:
        participant = db.get(RoomParticipant, UUID(owner['participant_id']))
        sid, user_id = str(participant.auth_session_id), str(participant.user_id)
    media.get_participant.return_value = SimpleNamespace(metadata=json.dumps({'session_id': sid}))
    permission = Mock(return_value=None)
    monkeypatch.setattr(reactions, 'media_permission', permission)
    room_id = str(uuid4())
    for room in [room_id, 'direct-' + room_id]:
        permission.return_value = None
        assert client.post(f'/api/voice/rooms/{room}/reaction', headers=auth(account), json={'emoji': '🎉'}).status_code == 403
        permission.return_value = False
        response = client.post(f'/api/voice/rooms/{room}/reaction', headers=auth(account), json={'emoji': '🎉'})
        assert response.status_code == 200, response.text
        assert response.json()['participant_id'] == user_id
        assert permission.call_args.args[:2] == (room, user_id)
    assert client.post('/api/voice/rooms/meeting-' + room_id + '/reaction', headers=auth(account), json={'emoji': '🎉'}).status_code == 404


def test_reaction_flood_is_rejected_before_sfu_request(media, monkeypatch):
    limiter = Mock(side_effect=HTTPException(429, 'Too many requests'))
    monkeypatch.setattr(reactions, 'enforce_limit', limiter)
    with pytest.raises(HTTPException) as error:
        asyncio.run(reactions.publish_reaction('room', 'person', 'Name', '🔥', None))
    assert error.value.status_code == 429
    limiter.assert_called_once_with('call-reaction', 'room:person', 1, 1)
    media.get_participant.assert_not_called()


@pytest.mark.parametrize('metadata', ['not-json', '[]', '{}'])
def test_missing_or_malformed_sfu_identity_is_rejected(media, monkeypatch, metadata):
    media.get_participant.return_value = SimpleNamespace(metadata=metadata)
    monkeypatch.setattr(reactions, 'media_permission', Mock(return_value=None))
    with pytest.raises(HTTPException) as error:
        asyncio.run(reactions.publish_reaction('room', 'person', 'Name', '🔥', 'sid'))
    assert error.value.status_code == 403
    media.send_data.assert_not_called()
