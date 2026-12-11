import { Component, Input } from '@angular/core';
import { CallReaction } from './call-reactions';

@Component({
  selector: 'app-call-reaction-overlay',
  standalone: true,
  template: `@for (event of events.slice(-6); track event.id) {
    <span
      class="reaction-bubble"
      [class.animated]="animated"
      role="img"
      [attr.aria-label]="event.name + ': ' + event.emoji"
    >
      <span class="reaction-emoji" aria-hidden="true">{{ event.emoji }}</span>
      @if (names) {
        <span class="reaction-name" aria-hidden="true">{{ event.name }}</span>
      }
    </span>
  }`,
  styles: `
    :host {
      position: absolute;
      inset: auto 8px 34px;
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      align-items: flex-end;
      justify-content: flex-end;
      z-index: 4;
      pointer-events: none;
    }
    .reaction-bubble {
      display: flex;
      align-items: center;
      gap: 6px;
      max-width: 180px;
      padding: 5px 9px;
      border-radius: var(--ui-radius-card, 12px);
      background: var(--palette-surface);
      color: var(--palette-text);
      border: 1px solid var(--palette-border);
      box-shadow: 0 3px 12px #0003;
    }
    .reaction-emoji {
      font-size: 30px;
      line-height: 1.2;
    }
    .reaction-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 12px;
    }
    .animated {
      animation: reaction-rise 3.5s ease-out both;
    }
    @keyframes reaction-rise {
      0% {
        opacity: 0;
        transform: translateY(12px) scale(0.6) rotate(-8deg);
      }
      12% {
        opacity: 1;
        transform: translateY(0) scale(1.1) rotate(4deg);
      }
      25% {
        transform: scale(1) rotate(0);
      }
      78% {
        opacity: 1;
      }
      100% {
        opacity: 0;
        transform: translateY(-42px) scale(0.9);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .animated {
        animation: none;
      }
    }
  `,
})
export class CallReactionOverlayComponent {
  @Input() events: readonly CallReaction[] = [];
  @Input() animated = true;
  @Input() names = true;
}
