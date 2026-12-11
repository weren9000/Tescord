import { ConferenceOrder, conferenceCapacity, conferenceGrid } from './conference-layout';

describe('Conference layout', () => {
  it('keeps session order across speaking, changed names and reconnect snapshots', () => {
    const order = new ConferenceOrder();
    const people = [
      { id: 'alice', name: 'Яна' },
      { id: 'bob', name: 'Борис' },
    ];
    expect(order.sort(people).map((p) => p.id)).toEqual(['alice', 'bob']);
    expect(
      order
        .sort([
          { id: 'bob', name: 'Алексей' },
          { id: 'alice', name: 'Яна' },
        ])
        .map((p) => p.id),
    ).toEqual(['alice', 'bob']);
    order.sort([{ id: 'bob' }, { id: 'carol' }]);
    expect(order.sort([{ id: 'carol' }, { id: 'alice' }, { id: 'bob' }]).map((p) => p.id)).toEqual([
      'alice',
      'bob',
      'carol',
    ]);
    order.reset();
    expect(order.sort([{ id: 'bob' }, { id: 'alice' }]).map((p) => p.id)).toEqual(['bob', 'alice']);
  });
  it('fits a readable page on small screens and all 30 on a large stage', () => {
    expect(conferenceCapacity(1600, 800)).toBe(30);
    expect(conferenceCapacity(300, 400)).toBe(6);
    expect(conferenceCapacity(300, 130, true)).toBe(2);
    for (const [width, height] of [
      [300, 400],
      [700, 500],
      [1600, 800],
    ]) {
      for (let count = 1; count <= 30; count++) {
        const visible = Math.min(count, conferenceCapacity(width, height));
        const grid = conferenceGrid(visible, width, height);
        expect(grid.columns * grid.rows).toBeGreaterThanOrEqual(visible);
        expect((width - (grid.columns - 1) * 8) / grid.columns).toBeGreaterThan(80);
        expect((height - (grid.rows - 1) * 8) / grid.rows).toBeGreaterThan(60);
      }
    }
  });
});
