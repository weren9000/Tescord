import { Track, TrackEvent } from 'livekit-client';
import type { RemoteTrack, RemoteTrackPublication, RemoteVideoTrack } from 'livekit-client';

const prepared = new WeakSet<RemoteTrack>();

/** Pause videos which have never had a visible tile, including later gallery pages. */
export function prepareAdaptiveVideo(
  track: RemoteTrack,
  publication: RemoteTrackPublication,
): void {
  if (
    track.kind !== Track.Kind.Video ||
    !(track as RemoteVideoTrack).isAdaptiveStream ||
    prepared.has(track)
  )
    return;

  prepared.add(track);
  // LiveKit 2.18 initially enables publications, but a never-attached track has
  // no element observer to send its first invisible event. Keep the explicit
  // enabled flag in sync with SDK visibility thereafter (paging, PiP, background).
  const visibilityChanged = (visible: boolean) => publication.setEnabled(visible);
  track.on(TrackEvent.VisibilityChanged, visibilityChanged);
  publication.setEnabled(track.attachedElements.length > 0);
  publication.once(TrackEvent.Unsubscribed, () => {
    track.off(TrackEvent.VisibilityChanged, visibilityChanged);
    prepared.delete(track);
  });
}
