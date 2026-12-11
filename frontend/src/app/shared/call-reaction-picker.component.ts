import {
  Component,
  EventEmitter,
  Input,
  Output,
  ViewChild,
  ElementRef,
  OnDestroy,
} from '@angular/core';
import { CALL_REACTIONS, CallReactions } from './call-reactions';

let pickerSequence = 0;
@Component({
  selector: 'app-call-reaction-picker',
  standalone: true,
  template: `
    <button
      class="reaction-trigger"
      type="button"
      [attr.popovertarget]="id"
      aria-label="Реакции"
      title="Реакции"
      aria-haspopup="dialog"
    >
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M8 14c1.7 3 6.3 3 8 0M8.5 9h.01M15.5 9h.01" />
      </svg>
    </button>
    <div
      #menu
      [id]="id"
      class="reaction-menu"
      popover="auto"
      role="dialog"
      aria-label="Реакции звонка"
    >
      <div class="reaction-menu-head">
        <strong>Реакции</strong
        ><button
          type="button"
          [attr.popovertarget]="id"
          popovertargetaction="hide"
          aria-label="Закрыть реакции"
        >
          ×
        </button>
      </div>
      <div class="reaction-choices">
        @for (reaction of choices; track reaction.emoji) {
          <button
            type="button"
            [disabled]="disabled || controller.pending()"
            [attr.aria-label]="reaction.name"
            [title]="reaction.name"
            (click)="choose(reaction.emoji)"
          >
            {{ reaction.emoji }}
          </button>
        }
      </div>
      <label class="animation-choice"
        ><input
          type="checkbox"
          [checked]="controller.animated()"
          (change)="controller.toggleAnimation()"
        />Анимация реакций</label
      >
      @if (controller.error()) {
        <p class="reaction-error" role="alert">{{ controller.error() }}</p>
      }
      <div class="reaction-mobile-actions">
        @if (hasInvite) {
          <button type="button" (click)="close(); invite.emit()">Пригласить по ссылке</button>
        }
        <button type="button" (click)="close(); settings.emit()">Настройки звонка</button>
      </div>
    </div>
  `,
  styles: `
    :host {
      display: inline-flex;
      flex: 0 0 auto;
      width: 44px;
      height: 44px;
    }
    button {
      font: inherit;
      color: var(--palette-text);
      background: var(--palette-surface);
      border: 1px solid var(--palette-border);
      border-radius: var(--ui-radius-button, 12px);
      cursor: pointer;
    }
    button:hover {
      background: var(--palette-hover);
    }
    button:focus-visible {
      outline: 2px solid var(--palette-primary);
      outline-offset: 2px;
    }
    button:disabled {
      opacity: 0.45;
      cursor: default;
    }
    .reaction-trigger {
      width: 100%;
      height: 100%;
      display: grid;
      place-items: center;
      padding: 8px;
    }
    svg {
      width: 22px;
      height: 22px;
    }
    .reaction-menu {
      position: fixed;
      inset: auto 16px 76px auto;
      margin: 0;
      width: 280px;
      max-width: calc(100vw - 32px);
      padding: 14px;
      box-sizing: border-box;
      color: var(--palette-text);
      background: var(--palette-surface);
      border: 1px solid var(--palette-border);
      border-radius: var(--ui-radius-panel, 16px);
      box-shadow: 0 8px 32px #0004;
    }
    .reaction-menu-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
    }
    .reaction-menu-head button {
      width: 44px;
      height: 44px;
      font-size: 24px;
    }
    .reaction-choices {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 8px;
    }
    .reaction-choices button {
      min-height: 48px;
      font-size: 28px;
    }
    .animation-choice {
      display: flex;
      gap: 8px;
      align-items: center;
      margin-top: 14px;
      font-size: 14px;
    }
    .animation-choice input {
      width: 18px;
      height: 18px;
    }
    .reaction-error {
      font-size: 13px;
    }
    .reaction-mobile-actions {
      display: none;
    }
    @media (max-width: 600px) {
      .reaction-mobile-actions {
        display: grid;
        gap: 8px;
        margin-top: 12px;
      }
      .reaction-mobile-actions button {
        min-height: 44px;
      }
    }
  `,
})
export class CallReactionPickerComponent implements OnDestroy {
  private readonly escape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') this.dismiss(event);
  };
  constructor() {
    document.addEventListener('keydown', this.escape, true);
  }
  ngOnDestroy(): void {
    document.removeEventListener('keydown', this.escape, true);
  }
  @Input({ required: true }) controller!: CallReactions;
  @Input() disabled = false;
  @Input() hasInvite = false;
  @Output() reaction = new EventEmitter<string>();
  @Output() settings = new EventEmitter<void>();
  @Output() invite = new EventEmitter<void>();
  @ViewChild('menu') menu?: ElementRef<HTMLElement>;
  readonly id = 'call-reactions-' + ++pickerSequence;
  readonly choices = CALL_REACTIONS;
  close(): void {
    this.menu?.nativeElement.hidePopover();
  }
  dismiss(event: Event): void {
    if (!this.menu?.nativeElement.matches(':popover-open')) return;
    event.stopPropagation();
    event.preventDefault();
    this.close();
  }
  choose(emoji: string): void {
    this.reaction.emit(emoji);
  }
}
