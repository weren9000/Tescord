import { Directive, ElementRef, Input, OnChanges, OnDestroy, inject } from '@angular/core';

import { prepareInlineMediaElement } from './media-device.utils';
import { livekitTrackForStream } from './livekit-media-stream';
import type { Track } from 'livekit-client';

@Directive({
  selector: 'video[appMediaStreamSrc], audio[appMediaStreamSrc]',
  standalone: true,
})
export class MediaStreamSrcDirective implements OnChanges, OnDestroy {
  private readonly elementRef = inject(ElementRef<HTMLMediaElement>);
  private attachedTrack?: Track;

  @Input({ alias: 'appMediaStreamSrc' }) stream: MediaStream | null = null;
  @Input() appMediaStreamMuted = false;

  ngOnChanges(): void {
    const element = this.elementRef.nativeElement;
    prepareInlineMediaElement(element);
    const track = livekitTrackForStream(this.stream);
    if (track !== this.attachedTrack) {
      this.attachedTrack?.detach(element);
      this.attachedTrack = track;
      track?.attach(element);
    }
    if (!track && element.srcObject !== this.stream) {
      element.srcObject = this.stream;
    }

    if (element.muted !== this.appMediaStreamMuted) {
      element.muted = this.appMediaStreamMuted;
    }

    if (this.stream) {
      void element.play().catch(() => undefined);
    }
  }

  ngOnDestroy(): void {
    this.attachedTrack?.detach(this.elementRef.nativeElement);
    this.elementRef.nativeElement.srcObject = null;
  }
}
