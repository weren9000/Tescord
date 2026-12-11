import { signal } from '@angular/core';
import type { Room, RoomEventCallbacks } from 'livekit-client';
import { API_BASE_URL } from '../core/api/api-base';

export async function publishCallReaction(
  path: string,
  token: string,
  emoji: string,
): Promise<unknown> {
  const response = await fetch(API_BASE_URL + '/api' + path, {
    method: 'POST',
    signal: AbortSignal.timeout(6000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ emoji }),
  });
  if (!response.ok) throw new Error('Reaction unavailable');
  return response.json();
}

export const CALL_REACTIONS = [
  { emoji: '❤️', name: 'Сердце' },
  { emoji: '😂', name: 'Смех' },
  { emoji: '👏', name: 'Аплодисменты' },
  { emoji: '👍', name: 'Нравится' },
  { emoji: '🎉', name: 'Праздник' },
  { emoji: '🔥', name: 'Огонь' },
] as const;
export const CALL_REACTION_TOPIC = 'kva.call-reaction.v1';
export interface CallReaction {
  id: string;
  room: string;
  participant_id: string;
  name: string;
  emoji: string;
  sent_at: number;
}

/** Server-authenticated, bounded and ephemeral; it never enters chat history. */
export class CallReactions {
  readonly events = signal<CallReaction[]>([]);
  readonly pending = signal(false);
  readonly error = signal('');
  readonly animated = signal(this.loadAnimationPreference());
  private room?: Room;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly seen = new Map<string, number>();
  private readonly lastByParticipant = new Map<string, number>();
  private sentAt = 0;
  private readonly received: RoomEventCallbacks['dataReceived'] = (
    data,
    participant,
    kind,
    topic,
  ) => {
    if (participant || topic !== CALL_REACTION_TOPIC || data.byteLength > 2048) return;
    try {
      this.accept(JSON.parse(new TextDecoder().decode(data)));
    } catch {
      /* Invalid event. */
    }
  };

  bind(room: Room): void {
    this.clear();
    this.room = room;
    room.on('dataReceived', this.received);
  }
  clear(): void {
    this.room?.off('dataReceived', this.received);
    this.room = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.events.set([]);
    this.pending.set(false);
    this.seen.clear();
    this.lastByParticipant.clear();
    this.error.set('');
    this.sentAt = 0;
  }
  accept(value: unknown): void {
    const event = value as CallReaction | null;
    const now = Date.now();
    if (
      !event ||
      !this.room ||
      event.room !== this.room.name ||
      typeof event.id !== 'string' ||
      event.id.length > 64 ||
      typeof event.participant_id !== 'string' ||
      event.participant_id.length > 64 ||
      typeof event.name !== 'string' ||
      event.name.length > 80 ||
      !CALL_REACTIONS.some((r) => r.emoji === event.emoji) ||
      !Number.isFinite(event.sent_at) ||
      now - event.sent_at > 6000 ||
      event.sent_at - now > 15000 ||
      this.seen.has(event.id)
    )
      return;
    for (const [id, at] of this.seen) if (now - at > 15000) this.seen.delete(id);
    for (const [id, at] of this.lastByParticipant)
      if (now - at > 15000) this.lastByParticipant.delete(id);
    if (now - (this.lastByParticipant.get(event.participant_id) ?? 0) < 800) return;
    this.lastByParticipant.set(event.participant_id, now);
    this.seen.set(event.id, now);
    this.events.update((events) =>
      [...events.filter((e) => now - e.sent_at < 3500), { ...event, sent_at: now }].slice(-30),
    );
    this.expire();
  }
  async send(emoji: string, publish: () => Promise<unknown>): Promise<void> {
    if (
      !CALL_REACTIONS.some((r) => r.emoji === emoji) ||
      this.pending() ||
      Date.now() - this.sentAt < 1000
    )
      return;
    const room = this.room;
    if (!room || room.state !== 'connected') return;
    this.pending.set(true);
    this.sentAt = Date.now();
    this.error.set('');
    try {
      const event = await publish();
      if (this.room === room) this.accept(event);
    } catch {
      if (this.room === room) this.error.set('Реакция не отправлена. Попробуйте ещё раз.');
    } finally {
      if (this.room === room) this.pending.set(false);
    }
  }
  toggleAnimation(): void {
    this.animated.update((value) => !value);
    try {
      localStorage.setItem('kva.call-reactions.animated', String(this.animated()));
    } catch {
      /* Optional preference. */
    }
  }
  private loadAnimationPreference(): boolean {
    try {
      return localStorage.getItem('kva.call-reactions.animated') !== 'false';
    } catch {
      return true;
    }
  }
  private expire(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.events.update((events) => events.filter((e) => Date.now() - e.sent_at < 3500));
      if (this.events().length) this.expire();
    }, 500);
  }
}
