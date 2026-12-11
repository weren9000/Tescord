import { TestBed } from '@angular/core/testing';
import { WorkspaceApiService } from '../api/workspace-api.service';
import { VoiceRoomService } from './voice-room.service';

describe('Voice video adaptation', () => {
  it('keeps a paused camera available for remount, and hides only publication mute', () => {
    TestBed.configureTestingModule({
      providers: [VoiceRoomService, { provide: WorkspaceApiService, useValue: {} }],
    });
    const service = TestBed.inject(VoiceRoomService);
    const internals = service as unknown as {
      participantUserIds: Map<string, string>;
      attachRemoteVisualTrack: (user: string, track: unknown, source: string) => void;
      syncRemoteVideoParticipantMappings: () => void;
    };
    const canvas = document.createElement('canvas');
    const native = canvas.captureStream().getVideoTracks()[0];
    const track = { sid: 'camera', mediaStreamTrack: native, isMuted: false };
    internals.participantUserIds.set('session-one', 'alice');
    internals.attachRemoteVisualTrack('alice', track, 'camera');
    const stream = service.remoteVideoStreamForParticipant('session-one');
    expect(stream).not.toBeNull();
    native.dispatchEvent(new Event('mute'));
    expect(service.remoteVideoStreamForParticipant('session-one')).toBe(stream);
    track.isMuted = true;
    internals.syncRemoteVideoParticipantMappings();
    expect(service.remoteVideoStreamForParticipant('session-one')).toBeNull();
    track.isMuted = false;
    internals.participantUserIds.clear();
    internals.participantUserIds.set('session-two', 'alice');
    internals.syncRemoteVideoParticipantMappings();
    expect(service.remoteVideoStreamForParticipant('session-two')).toBe(stream);
    expect(service.remoteVideoStreamForParticipant('session-one')).toBeNull();
    native.stop();
  });
});
