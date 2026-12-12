import { TrackInfo } from '@livekit/protocol';
import { RemoteTrackPublication, RemoteVideoTrack, Track, TrackEvent } from 'livekit-client';
import { prepareAdaptiveVideo } from './adaptive-video';

describe('adaptive video on gallery pages', () => {
  it('pauses a never-rendered camera, resumes it when shown, and pauses it again', () => {
    const native = document.createElement('canvas').captureStream().getVideoTracks()[0];
    const receiver = { track: native } as RTCRtpReceiver;
    const track = new RemoteVideoTrack(native, 'camera-test', receiver, {});
    const publication = new RemoteTrackPublication(
      Track.Kind.Video,
      new TrackInfo({ sid: 'camera-test', name: 'camera' }),
      true,
    );
    publication.setTrack(track);
    const updates: boolean[] = [];
    publication.on(TrackEvent.UpdateSettings, (settings) => updates.push(settings.disabled));

    prepareAdaptiveVideo(track, publication);
    expect(publication.isEnabled).toBeFalse();
    expect(updates.at(-1)).toBeTrue();
    const listenerCount = track.listenerCount(TrackEvent.VisibilityChanged);
    prepareAdaptiveVideo(track, publication);
    expect(track.listenerCount(TrackEvent.VisibilityChanged)).toBe(listenerCount);

    track.emit(TrackEvent.VisibilityChanged, true, track);
    expect(publication.isEnabled).toBeTrue();
    expect(updates.at(-1)).toBeFalse();
    track.emit(TrackEvent.VisibilityChanged, false, track);
    expect(publication.isEnabled).toBeFalse();
    expect(updates.at(-1)).toBeTrue();

    publication.setTrack(undefined);
    expect(track.listenerCount(TrackEvent.VisibilityChanged)).toBe(0);
    native.stop();
  });

  it('leaves a non-adaptive call unchanged', () => {
    const native = document.createElement('canvas').captureStream().getVideoTracks()[0];
    const track = new RemoteVideoTrack(native, 'camera-test', { track: native } as RTCRtpReceiver);
    const publication = new RemoteTrackPublication(
      Track.Kind.Video,
      new TrackInfo({ sid: 'camera-test' }),
      true,
    );
    publication.setTrack(track);
    prepareAdaptiveVideo(track, publication);
    expect(publication.isEnabled).toBeTrue();
    publication.setTrack(undefined);
    native.stop();
  });
});
