import { fakeAsync, tick } from '@angular/core/testing';
import { Room, RoomEventCallbacks } from 'livekit-client';
import { CALL_REACTION_TOPIC, CallReactions } from './call-reactions';

describe('Call reactions', () => {
  let controller: CallReactions;
  let receive: RoomEventCallbacks['dataReceived'];
  let room: Room;
  const event = (id = 'one', participant = 'alice') => ({
    id,
    participant_id: participant,
    name: 'Alice',
    room: 'meeting',
    emoji: '❤️',
    sent_at: Date.now(),
  });
  const deliver = (value: unknown, sender?: unknown, topic = CALL_REACTION_TOPIC) =>
    receive(new TextEncoder().encode(JSON.stringify(value)), sender as never, undefined, topic);
  beforeEach(() => {
    room = {
      name: 'meeting',
      state: 'connected',
      on: (_: string, handler: typeof receive) => {
        receive = handler;
      },
      off: jasmine.createSpy('off'),
    } as unknown as Room;
    controller = new CallReactions();
    controller.bind(room);
  });
  afterEach(() => controller.clear());

  it('accepts only recent server packets for the current call and deduplicates echoes', fakeAsync(() => {
    deliver(event(), { identity: 'spoof' });
    deliver(event(), undefined, 'chat');
    deliver({ ...event(), room: 'other' });
    deliver({ ...event(), sent_at: Date.now() - 7000 });
    deliver({ ...event(), emoji: 'arbitrary text' });
    expect(controller.events().length).toBe(0);
    deliver(event());
    deliver(event());
    expect(controller.events().length).toBe(1);
    tick(4000);
    expect(controller.events().length).toBe(0);
  }));

  it('bounds floods and removes stale events when rebinding a call', fakeAsync(() => {
    for (let i = 0; i < 50; i++) deliver(event(String(i), String(i)));
    expect(controller.events().length).toBe(30);
    deliver(event('repeated', '49'));
    expect(controller.events().at(-1)?.id).toBe('49');
    controller.bind(room);
    expect(room.off).toHaveBeenCalled();
    expect(controller.events().length).toBe(0);
    tick(5000);
  }));

  it('limits sends and discards a late HTTP reply after leaving', fakeAsync(() => {
    let resolve!: (value: unknown) => void;
    const publish = jasmine.createSpy().and.returnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    void controller.send('❤️', publish);
    void controller.send('❤️', publish);
    expect(publish).toHaveBeenCalledTimes(1);
    controller.clear();
    resolve(event());
    tick();
    expect(controller.events().length).toBe(0);
    expect(controller.pending()).toBeFalse();
  }));
});
