import { TestBed } from '@angular/core/testing';
import {
  ConferenceStageComponent,
  ConferencePerson,
  ConferenceScreen,
} from './conference-stage.component';

describe('Conference view state', () => {
  it('keeps the chosen screen, pin and gallery page through media changes', () => {
    const fixture = TestBed.createComponent(ConferenceStageComponent);
    const view = fixture.componentInstance;
    const people: ConferencePerson[] = Array.from({ length: 30 }, (_, i) => ({
      id: String(i),
      name: `Person ${i}`,
      avatar: null,
      stream: null,
      speaking: false,
      muted: false,
      self: i === 0,
    }));
    const screens: ConferenceScreen[] = [
      { id: 'alice:screen', name: 'Alice', stream: new MediaStream() },
      { id: 'bob:screen', name: 'Bob', stream: new MediaStream() },
    ];
    fixture.componentRef.setInput('sessionKey', 'one');
    fixture.componentRef.setInput('participants', people);
    fixture.detectChanges();
    view.galleryPage = 1;
    view.pin('3');
    fixture.componentRef.setInput('screens', [screens[0]]);
    fixture.detectChanges();
    expect(view.screen()?.id).toBe('alice:screen');
    fixture.componentRef.setInput('screens', [screens[1], screens[0]]);
    fixture.detectChanges();
    expect(view.screen()?.id).toBe('alice:screen');
    view.selectedScreen = 'bob:screen';
    fixture.componentRef.setInput(
      'participants',
      [...people].reverse().map((p) => ({ ...p, speaking: true })),
    );
    fixture.detectChanges();
    expect(view.screen()?.id).toBe('bob:screen');
    expect(view.people.map((p) => p.id)).toEqual(people.map((p) => p.id));
    fixture.componentRef.setInput('screens', [screens[0]]);
    fixture.detectChanges();
    expect(view.screen()?.id).toBe('alice:screen');
    fixture.componentRef.setInput('screens', []);
    fixture.detectChanges();
    expect(view.pinned()?.id).toBe('3');
    view.pin('3');
    expect(view.galleryPage).toBe(1);
    fixture.componentRef.setInput('sessionKey', 'two');
    fixture.detectChanges();
    expect(view.galleryPage).toBe(0);
    expect(view.pinned()).toBeUndefined();
    fixture.destroy();
  });
});
