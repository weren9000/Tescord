"""Short-lived call reactions authenticated by the application, delivered by SFU."""
import asyncio
import json
import time
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException
from livekit import api
from pydantic import BaseModel

from app.services.rate_limits import enforce_limit
from app.services.voice_sfu import _client, media_permission

TOPIC = 'kva.call-reaction.v1'


class CallReactionInput(BaseModel):
    emoji: Literal['❤️', '😂', '👏', '👍', '🎉', '🔥']


async def publish_reaction(room: str, identity: str, name: str, emoji: str,
                           auth_session_id: str | None):
    await asyncio.to_thread(enforce_limit, 'call-reaction', room + ':' + identity, 1, 1)
    try:
        async with _client() as client:
            participant = await client.room.get_participant(api.RoomParticipantIdentity(room=room, identity=identity))
            metadata = json.loads(participant.metadata or '{}')
            actual_session = metadata.get('auth_sid' if room.startswith('meeting-') else 'session_id')
            if actual_session != auth_session_id or await asyncio.to_thread(media_permission, room, identity, participant.metadata, joining=False) is None:
                raise HTTPException(403, 'Подключитесь к этому звонку, чтобы отправить реакцию')
            event = {'id': str(uuid4()), 'room': room, 'participant_id': identity,
                     'name': name, 'emoji': emoji, 'sent_at': int(time.time() * 1000)}
            await client.room.send_data(api.SendDataRequest(room=room, topic=TOPIC,
                kind=api.DataPacket.RELIABLE, data=json.dumps(event, ensure_ascii=False).encode('utf-8')))
            return event
    except HTTPException:
        raise
    except api.TwirpError as exc:
        if exc.code == 'not_found':
            raise HTTPException(409, 'Подключитесь к звонку, чтобы отправить реакцию') from None
        raise HTTPException(503, 'Не удалось отправить реакцию') from None
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(403, 'Недействительное подключение к звонку') from None
    except Exception:
        raise HTTPException(503, 'Не удалось отправить реакцию') from None
