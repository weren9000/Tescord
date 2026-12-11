import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { Track } from 'livekit-client';
import { MediaStreamSrcDirective } from './media-stream-src.directive';
import { mediaStreamForTrack } from './livekit-media-stream';

@Component({
  standalone: true,
  imports: [MediaStreamSrcDirective],
  template: '<video [appMediaStreamSrc]="stream" [appMediaStreamMuted]="true"></video>',
})
class MediaHost {
  stream: MediaStream | null = null;
}

describe('LiveKit video element lifecycle', () => {
  it('attaches through the SDK once, survives adaptive pause, and detaches on page removal', () => {
    const fixture = TestBed.createComponent(MediaHost);
    const canvas = document.createElement('canvas');
    const native = canvas.captureStream().getVideoTracks()[0];
    const track = {
      mediaStreamTrack: native,
      attach: jasmine.createSpy('attach'),
      detach: jasmine.createSpy('detach'),
    };
    const stream = mediaStreamForTrack(track as unknown as Track);
    expect(mediaStreamForTrack(track as unknown as Track)).toBe(stream);
    fixture.componentInstance.stream = stream;
    fixture.detectChanges();
    fixture.detectChanges();
    expect(track.attach).toHaveBeenCalledTimes(1);
    native.dispatchEvent(new Event('mute'));
    fixture.detectChanges();
    expect(track.detach).not.toHaveBeenCalled();
    fixture.destroy();
    expect(track.detach).toHaveBeenCalledTimes(1);
    native.stop();
  });
});
