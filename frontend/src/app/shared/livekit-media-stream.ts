import type { Track } from 'livekit-client';

const streams = new WeakMap<Track, MediaStream>();
const tracks = new WeakMap<MediaStream, Track>();

/** Keep the same element/stream while LiveKit pauses an off-screen video. */
export function mediaStreamForTrack(track: Track): MediaStream {
  let stream = streams.get(track);
  if (!stream) {
    stream = new MediaStream([track.mediaStreamTrack]);
    streams.set(track, stream);
    tracks.set(stream, track);
  }
  return stream;
}

export function livekitTrackForStream(stream: MediaStream | null): Track | undefined {
  return stream ? tracks.get(stream) : undefined;
}
