import {
  AfterViewInit,
  ChangeDetectorRef,
  Component,
  ElementRef,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { UiIconComponent } from '../workspace/ui-icon.component';
import { DecimalPipe } from '@angular/common';
import { MediaStreamSrcDirective } from './media-stream-src.directive';
import { ConferenceOrder, conferenceCapacity, conferenceGrid } from './conference-layout';
import { CallReaction } from './call-reactions';
import { CallReactionOverlayComponent } from './call-reaction-overlay.component';

export interface ConferencePerson {
  id: string;
  name: string;
  avatar: string | null;
  stream: MediaStream | null;
  speaking: boolean;
  muted: boolean;
  self: boolean;
  locallyMuted?: boolean;
}

export interface ConferenceScreen {
  id: string;
  name: string;
  stream: MediaStream;
}

@Component({
  selector: 'app-conference-stage',
  standalone: true,
  imports: [UiIconComponent, MediaStreamSrcDirective, DecimalPipe, CallReactionOverlayComponent],
  templateUrl: './conference-stage.component.html',
  styleUrl: './conference-stage.component.scss',
})
export class ConferenceStageComponent implements OnChanges, AfterViewInit, OnDestroy {
  @Input() sessionKey = '';
  @Input() participants: ConferencePerson[] = [];
  @Input() screens: ConferenceScreen[] = [];
  @Input() reactions: readonly CallReaction[] = [];
  @Input() animateReactions = true;
  @ViewChild('content', { static: true }) content!: ElementRef<HTMLElement>;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly order = new ConferenceOrder();
  private readonly screenOrder = new ConferenceOrder();
  private currentSession = '';
  private resize?: ResizeObserver;
  private expandedShell?: HTMLElement;
  private previousScreenCount = 0;
  private width = 640;
  private height = 480;
  people: ConferencePerson[] = [];
  orderedScreens: ConferenceScreen[] = [];
  private readonly selectedScreenState = signal<string | null>(null);
  get selectedScreen(): string | null {
    return this.selectedScreenState();
  }
  set selectedScreen(value: string | null) {
    this.selectedScreenState.set(value);
  }
  private readonly pinnedIdState = signal<string | null>(null);
  get pinnedId(): string | null {
    return this.pinnedIdState();
  }
  set pinnedId(value: string | null) {
    this.pinnedIdState.set(value);
  }
  private readonly viewState = signal<'gallery' | 'screen'>('gallery');
  get view(): 'gallery' | 'screen' {
    return this.viewState();
  }
  set view(value: 'gallery' | 'screen') {
    this.viewState.set(value);
  }
  private readonly camerasHiddenState = signal<boolean>(false);
  get camerasHidden(): boolean {
    return this.camerasHiddenState();
  }
  set camerasHidden(value: boolean) {
    this.camerasHiddenState.set(value);
  }
  private readonly galleryPageState = signal<number>(0);
  get galleryPage(): number {
    return this.galleryPageState();
  }
  set galleryPage(value: number) {
    this.galleryPageState.set(value);
  }
  private readonly cameraPageState = signal<number>(0);
  get cameraPage(): number {
    return this.cameraPageState();
  }
  set cameraPage(value: number) {
    this.cameraPageState.set(value);
  }
  private readonly cameraWidthState = signal<number>(28);
  get cameraWidth(): number {
    return this.cameraWidthState();
  }
  set cameraWidth(value: number) {
    this.cameraWidthState.set(value);
  }
  private readonly expandedState = signal<boolean>(false);
  get expanded(): boolean {
    return this.expandedState();
  }
  set expanded(value: boolean) {
    this.expandedState.set(value);
  }

  ngOnChanges(): void {
    if (this.currentSession !== this.sessionKey) {
      this.currentSession = this.sessionKey;
      this.order.reset();
      this.screenOrder.reset();
      this.selectedScreen = this.pinnedId = null;
      this.galleryPage = this.cameraPage = this.previousScreenCount = 0;
      this.camerasHidden = false;
      this.view = 'gallery';
    }
    this.people = this.order.sort(this.participants);
    this.orderedScreens = this.screenOrder.sort(this.screens);
    if (!this.orderedScreens.some((s) => s.id === this.selectedScreen)) {
      this.selectedScreen = this.orderedScreens[0]?.id ?? null;
    }
    if (this.screens.length && !this.previousScreenCount) this.view = 'screen';
    if (!this.screens.length) this.view = 'gallery';
    this.previousScreenCount = this.screens.length;
  }

  ngAfterViewInit(): void {
    this.resize = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width < 1 || entry.contentRect.height < 1) return;
      this.width = entry.contentRect.width;
      this.height = entry.contentRect.height;
      this.changeDetector.markForCheck();
    });
    this.resize.observe(this.content.nativeElement);
  }

  screen(): ConferenceScreen | undefined {
    return this.view === 'screen'
      ? this.orderedScreens.find((s) => s.id === this.selectedScreen)
      : undefined;
  }

  pinned(): ConferencePerson | undefined {
    return this.screen() ? undefined : this.people.find((p) => p.id === this.pinnedId);
  }

  hasStage(): boolean {
    return !!this.screen() || !!this.pinned();
  }
  narrow(): boolean {
    return this.width < 640;
  }
  stripPeople(): ConferencePerson[] {
    return this.screen()
      ? this.people.filter((p) => !!p.stream)
      : this.people.filter((p) => p.id !== this.pinned()?.id);
  }
  pagePeople(): ConferencePerson[] {
    return this.hasStage() ? this.stripPeople() : this.people;
  }
  showStrip(): boolean {
    return this.hasStage() && !this.camerasHidden && this.stripPeople().length > 0;
  }
  gridSize(): { width: number; height: number } {
    if (!this.hasStage()) return { width: this.width, height: this.height };
    return this.narrow()
      ? { width: this.width, height: Math.min(140, this.height * 0.32) }
      : { width: (this.width * this.cameraWidth) / 100, height: this.height };
  }
  capacity(): number {
    const size = this.gridSize();
    return conferenceCapacity(size.width, size.height, this.hasStage());
  }
  pages(): number {
    return Math.max(1, Math.ceil(this.pagePeople().length / this.capacity()));
  }
  currentPage(): number {
    return Math.min(this.hasStage() ? this.cameraPage : this.galleryPage, this.pages() - 1);
  }
  visiblePeople(): ConferencePerson[] {
    if (this.hasStage() && !this.showStrip()) return [];
    const start = this.currentPage() * this.capacity();
    return this.pagePeople().slice(start, start + this.capacity());
  }
  reactionsFor(id: string): CallReaction[] {
    return this.reactions.filter((event) => event.participant_id === id);
  }
  outsideReactions(): CallReaction[] {
    const visible = new Set(this.visiblePeople().map((person) => person.id));
    const pinned = this.pinned();
    if (pinned) visible.add(pinned.id);
    return this.reactions.filter((event) => !visible.has(event.participant_id));
  }
  grid(): { columns: number; rows: number } {
    const size = this.gridSize();
    return conferenceGrid(this.visiblePeople().length, size.width, size.height);
  }
  turnPage(direction: number): void {
    const page = Math.max(0, Math.min(this.pages() - 1, this.currentPage() + direction));
    if (this.hasStage()) this.cameraPage = page;
    else this.galleryPage = page;
  }
  changeView(value: string): void {
    this.view = value === 'screen' ? 'screen' : 'gallery';
    if (this.view === 'gallery') this.pinnedId = null;
  }
  pin(id: string): void {
    this.pinnedId = this.pinnedId === id ? null : id;
    this.cameraPage = 0;
    this.camerasHidden = false;
  }
  initials(name: string): string {
    return name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => Array.from(part)[0])
      .join('')
      .toUpperCase();
  }
  resizeStart(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  }
  resizeMove(event: PointerEvent): void {
    if (!(event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) return;
    const rect = this.content.nativeElement.getBoundingClientRect();
    this.cameraWidth = Math.max(
      20,
      Math.min(45, ((rect.right - event.clientX) / rect.width) * 100),
    );
  }
  resizeEnd(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement;
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
  }
  resizeKey(event: KeyboardEvent): void {
    const delta = event.key === 'ArrowLeft' ? 2 : event.key === 'ArrowRight' ? -2 : 0;
    if (!delta && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    this.cameraWidth =
      event.key === 'Home'
        ? 20
        : event.key === 'End'
          ? 45
          : Math.max(20, Math.min(45, this.cameraWidth + delta));
  }
  async toggleFullscreen(): Promise<void> {
    if (this.expanded) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
      this.leaveFullscreen();
      return;
    }
    const shell = this.host.nativeElement.closest<HTMLElement>(
      '.workspace-main-pane, .meeting-page',
    );
    if (!shell) return;
    this.expandedShell = shell;
    shell.classList.add('conference-immersive');
    this.expanded = true;
    // The CSS fallback also works in browsers without element fullscreen.
    await shell.requestFullscreen?.().catch(() => undefined);
  }
  @HostListener('document:fullscreenchange') fullscreenChanged(): void {
    if (!document.fullscreenElement) this.leaveFullscreen();
  }
  @HostListener('document:keydown.escape') leaveFullscreen(): void {
    this.expandedShell?.classList.remove('conference-immersive');
    this.expandedShell = undefined;
    this.expanded = false;
    this.changeDetector.markForCheck();
  }
  ngOnDestroy(): void {
    this.resize?.disconnect();
    this.expandedShell?.classList.remove('conference-immersive');
  }
}
