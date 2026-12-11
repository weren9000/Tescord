/** Session order is independent of speaking, names, tracks and reconnect IDs. */
export class ConferenceOrder {
  private positions = new Map<string, number>();

  reset(): void {
    this.positions.clear();
  }

  sort<T extends { id: string }>(items: readonly T[]): T[] {
    for (const item of items) {
      if (!this.positions.has(item.id)) this.positions.set(item.id, this.positions.size);
    }
    return [...items].sort((a, b) => this.positions.get(a.id)! - this.positions.get(b.id)!);
  }
}

export function conferenceCapacity(width: number, height: number, strip = false): number {
  const columns = Math.max(1, Math.floor((width + 8) / (strip ? 154 : width < 500 ? 140 : 190)));
  const rows = Math.max(1, Math.floor((height + 8) / (strip ? 108 : 128)));
  return Math.min(strip ? 8 : 30, columns * rows);
}

/** Choose the grid with the largest uncropped 16:9 video area. */
export function conferenceGrid(
  count: number,
  width: number,
  height: number,
): { columns: number; rows: number } {
  let best = { columns: 1, rows: Math.max(1, count) };
  let bestArea = 0;
  for (let columns = 1; columns <= Math.max(1, count); columns++) {
    const rows = Math.ceil(count / columns) || 1;
    const w = Math.max(1, (width - (columns - 1) * 8) / columns);
    const h = Math.max(1, (height - (rows - 1) * 8) / rows);
    const area = Math.min(w, (h * 16) / 9) ** 2;
    if (area > bestArea) {
      bestArea = area;
      best = { columns, rows };
    }
  }
  return best;
}
