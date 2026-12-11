import { expect, test } from '@playwright/test';
test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus) {
    await page.screenshot({ path: info.outputPath('failure.png') });
    console.log(
      await page.evaluate(() => {
        const a = (window as any).ng.getComponent(document.querySelector('app-conference-stage'));
        return {
          pinned: a.pinnedId,
          session: a.sessionKey,
          view: a.view,
          page: a.currentPage(),
          people: a.people.map((p: any) => p.id),
          cameraHidden: a.camerasHidden,
        };
      }),
    );
  }
});

for (const kind of ['group', 'platform', 'room']) {
  test(`${kind}: stable 30-person gallery, sharing, pinning and responsive controls`, async ({
    page,
  }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/api/**', (route) => route.fulfill({ json: [] }));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(kind === 'room' ? '/my-room' : '/login');
    await page.waitForFunction(() =>
      (window as any).ng?.getComponent?.(document.querySelector('app-root')),
    );
    await page.evaluate((kind) => {
      const w = window as any;
      const a = w.ng.getComponent(document.querySelector('app-root'));
      w.fixture = a;
      const streams: MediaStream[] = [];
      for (let i = 0; i < 31; i++) {
        const canvas = document.createElement('canvas');
        canvas.width = i === 30 ? 1280 : 640;
        canvas.height = i === 30 ? 720 : 360;
        const c = canvas.getContext('2d')!;
        c.fillStyle = `hsl(${150 + i * 7}, 25%, 24%)`;
        c.fillRect(0, 0, canvas.width, canvas.height);
        c.fillStyle = '#e9eee7';
        c.font = '32px sans-serif';
        c.fillText(i === 30 ? 'Демонстрация · План встречи' : `Камера ${i + 1}`, 30, 70);
        streams.push(canvas.captureStream(5));
      }
      w.streams = streams;
      w.people = Array.from({ length: 30 }, (_, i) => ({
        id: `p${i}`,
        user_id: `p${i}`,
        name: i === 5 ? 'Очень длинное имя участника конференции' : `Участник ${i + 1}`,
        nick: `Участник ${i + 1}`,
        muted: false,
        speaking: false,
        is_self: i === 0,
        silenced: false,
        is_owner: i === 0,
      }));
      if (kind === 'room') {
        a.ticket.set({
          token: 'fixture',
          participant_id: 'p0',
          session_id: 'meeting',
          is_owner: true,
        });
        a.connected.set(true);
        a.error.set('');
        a.notice.set('');
        a.avatarUrl = () => null;
      } else {
        a.session.set({ access_token: 'fixture' });
        a.currentUser.set({ id: 'p0', nick: 'Вы', email: 'self@example.test' });
        a.userAvatarUrl = () => null;
        a.currentUserAvatarUrl = () => null;
        a.workspaceMode.set(kind === 'platform' ? 'platforms' : 'groups');
        a.activeServer = () => ({ id: 'chat', name: 'Команда проекта', kind: 'group_chat' });
        a.activeCallSurface = () => ({
          kind,
          id: 'call',
          title: 'Встреча команды',
          subtitle: 'Обсуждение проекта',
          channelId: 'voice',
          participantCount: 30,
        });
        a.activeCallVoiceParticipants = () => w.people;
        a.conferenceCamera = (id: string) => {
          const index = Number(id.slice(1));
          return w.cameraOff === id ? null : { stream: streams[index] };
        };
        a.voiceRoom.state.set('connected');
        a.callWindowMode.set('expanded');
      }
      w.refresh = () => {
        if (kind === 'room') {
          a.state.set({
            name: 'Моя комната',
            participants: w.people,
            remaining_uses: 49,
            owner_deadline: null,
          });
          a.microphoneStates.set(Object.fromEntries(w.people.map((p: any) => [p.id, true])));
          a.videos.set(
            w.people
              .filter((p: any) => p.id !== w.cameraOff)
              .map((p: any) => {
                const stream = streams[Number(p.id.slice(1))];
                return {
                  id: p.id + ':camera',
                  participant: p.id,
                  name: p.name,
                  screen: false,
                  track: {
                    mediaStreamTrack: stream.getVideoTracks()[0],
                    attach: (el: HTMLVideoElement) => {
                      el.srcObject = stream;
                      void el.play().catch(() => undefined);
                    },
                    detach: (el: HTMLVideoElement) => {
                      el.srcObject = null;
                    },
                  },
                };
              }),
          );
        }
        w.ng.applyChanges(a);
      };
      w.refresh();
      const reactionRoom = {
        name: 'meeting',
        state: 'connected',
        on: (_: string, handler: unknown) => {
          w.deliverReaction = handler;
        },
        off: () => undefined,
      };
      w.reactions = kind === 'room' ? a.callReactions : a.voiceRoom.reactions;
      w.reactions.bind(reactionRoom);
      if (kind !== 'room') {
        a.voiceRoom.room = reactionRoom;
        a.voiceRoom.lastJoinContext = { token: 'fixture' };
      }
      w.showScreens = (ids: string[]) => {
        // Share the real parent-to-stage adapter for each call surface.
        if (kind === 'room') {
          const videos = a.videos().filter((v: any) => !v.screen);
          a.videos.set([
            ...videos,
            ...ids.map((id) => ({
              id: id + ':screen',
              participant: id,
              name: id,
              screen: true,
              track: {
                mediaStreamTrack: streams[30].getVideoTracks()[0],
                attach: (el: HTMLVideoElement) => {
                  el.srcObject = streams[30];
                  void el.play().catch(() => undefined);
                },
                detach: (el: HTMLVideoElement) => {
                  el.srcObject = null;
                },
              },
            })),
          ]);
        } else {
          a.conferenceScreens = () =>
            ids.map((id) => ({ userId: id, nick: id, stream: streams[30] }));
        }
        w.ng.applyChanges(a);
      };
    }, kind);
    const stage = page.locator('app-conference-stage');
    const tiles = stage.locator('.participant-tile');
    await expect(tiles).toHaveCount(30);
    await expect(stage.locator('video').first()).toHaveJSProperty('readyState', 4);
    const positions = () =>
      tiles.evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return { id: el.getAttribute('data-person-id'), x: r.x, y: r.y, w: r.width, h: r.height };
        }),
      );
    const before = await positions();
    await page.route('**/api/**/reaction', (route) =>
      route.fulfill({
        json: {
          id: 'local-reaction',
          participant_id: 'p0',
          name: 'Участник 1',
          room: 'meeting',
          emoji: route.request().postDataJSON().emoji,
          sent_at: Date.now(),
        },
      }),
    );
    await page.getByRole('button', { name: 'Реакции', exact: true }).click();
    await page.getByRole('button', { name: 'Сердце', exact: true }).click();
    await expect(stage.locator('[data-person-id="p0"] .reaction-bubble')).toBeVisible();
    await expect.poll(positions).toEqual(before);
    await page.screenshot({ path: testInfo.outputPath(`${kind}-reactions-desktop.png`) });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Реакции звонка' })).not.toBeVisible();
    await page.evaluate(() => {
      const w = window as any;
      w.savedTile = document.querySelector('[data-person-id="p3"]');
      w.people = [...w.people].reverse().map((p: any) => ({ ...p, speaking: true }));
      w.fixture.speakers?.set(w.people.map((p: any) => p.id));
      w.refresh();
    });
    await expect.poll(positions).toEqual(before);
    expect(
      await page.evaluate(
        () => (window as any).savedTile === document.querySelector('[data-person-id="p3"]'),
      ),
    ).toBe(true);
    await page.evaluate(() => {
      (window as any).cameraOff = 'p3';
      (window as any).refresh();
    });
    await expect.poll(positions).toEqual(before);
    await expect(stage.locator('[data-person-id="p3"] video')).toHaveCount(0);
    await stage.getByRole('button', { name: 'Закрепить: Участник 4', exact: true }).click();
    await expect(stage.locator('[data-pinned-id="p3"]')).toBeVisible();
    await stage.getByRole('button', { name: 'Открепить участника', exact: true }).click();
    await expect.poll(positions).toEqual(before);
    await page.screenshot({ path: testInfo.outputPath(`${kind}-gallery-30.png`) });

    for (const width of [1440, 1024, 393, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForFunction(() => {
        const el = document.querySelector('app-conference-stage')!;
        const a = (window as any).ng.getComponent(el);
        const rect = el.querySelector('.scene-content')!.getBoundingClientRect();
        return (
          Math.abs(a.width - rect.width) < 1 &&
          el.querySelectorAll('.participant-tile').length === a.visiblePeople().length
        );
      });
      const firstIds = (await positions()).map((p) => p.id);
      const pageable = await stage
        .getByRole('button', { name: 'Следующие участники', exact: true })
        .isVisible();
      if (pageable)
        await stage.getByRole('button', { name: 'Следующие участники', exact: true }).click();
      if (pageable)
        await expect
          .poll(async () => (await positions()).some((p) => firstIds.includes(p.id)))
          .toBe(false);
      const secondIds = (await positions()).map((p) => p.id);
      await page.evaluate(() => (window as any).showScreens(['p0']));
      await expect(stage.locator('.presentation')).toBeVisible();
      await page.evaluate(() => (window as any).showScreens(['p1', 'p0']));
      await expect(stage.locator('.presentation')).toHaveAttribute('data-screen-id', 'p0:screen');
      await stage
        .getByRole('group', { name: 'Демонстрации' })
        .getByRole('button', { name: 'p1', exact: true })
        .click();
      await expect(stage.locator('.presentation')).toHaveAttribute('data-screen-id', 'p1:screen');
      await expect(stage.locator('[data-person-id="p3"]')).toHaveCount(0);
      const screen = (await stage.locator('.presentation').boundingBox())!;
      const grid = (await stage.locator('.people-grid').boundingBox())!;
      if (width > 1024 || (kind === 'room' && width > 640))
        expect(grid.x).toBeGreaterThanOrEqual(screen.x + screen.width);
      else if (width <= 393) expect(grid.y).toBeGreaterThanOrEqual(screen.y + screen.height);
      const divider = stage.getByRole('separator');
      if (await divider.isVisible()) {
        const oldWidth = screen.width;
        await divider.focus();
        await page.keyboard.press('ArrowLeft');
        await expect
          .poll(async () => (await stage.locator('.presentation').boundingBox())!.width)
          .toBeLessThan(oldWidth);
        if (width === 1440) {
          const handle = (await divider.boundingBox())!;
          const beforeDrag = (await stage.locator('.presentation').boundingBox())!.width;
          await page.mouse.move(handle.x + handle.width / 2, handle.y + 60);
          await page.mouse.down();
          await page.mouse.move(handle.x - 30, handle.y + 60, { steps: 4 });
          await page.mouse.up();
          await expect
            .poll(async () => (await stage.locator('.presentation').boundingBox())!.width)
            .toBeLessThan(beforeDrag);
        }
      }
      await page.screenshot({ path: testInfo.outputPath(`${kind}-sharing-${width}.png`) });
      await stage.getByRole('button', { name: 'Скрыть камеры', exact: true }).click();
      await expect(tiles).toHaveCount(0);
      await stage.getByRole('button', { name: 'Показать камеры', exact: true }).click();
      await expect(tiles.first()).toBeVisible();
      await page.evaluate(() => (window as any).showScreens([]));
      await expect.poll(async () => (await positions()).map((p) => p.id)).toEqual(secondIds);
      if (pageable)
        await stage.getByRole('button', { name: 'Предыдущие участники', exact: true }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      if (width <= 393) {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.evaluate(() => {
          const w = window as any;
          w.reactions.accept({
            id: String(Date.now()),
            room: 'meeting',
            participant_id: 'p29',
            name: 'Участник с другой страницы',
            emoji: '🎉',
            sent_at: Date.now(),
          });
        });
        const bubble = stage
          .locator(
            '.scene-content > app-call-reaction-overlay .reaction-bubble[aria-label="Участник с другой страницы: 🎉"]',
          )
          .last();
        await expect(bubble).toBeVisible();
        await expect(bubble).toHaveCSS('animation-name', 'none');
        await page.getByRole('button', { name: 'Реакции', exact: true }).click();
        await expect(page.getByRole('dialog', { name: 'Реакции звонка' })).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath(`${kind}-reactions-${width}.png`) });
        await page.keyboard.press('Escape');
        const toolbar = page.locator(
          kind === 'room' ? '.meeting-toolbar' : '.call-window__controls',
        );
        const buttons = await toolbar.locator('button').evaluateAll((elements) =>
          elements
            .map((el) => el.getBoundingClientRect())
            .filter((r) => r.width > 0)
            .map((r) => ({ x: r.x, y: r.y, right: r.right, width: r.width, height: r.height })),
        );
        expect(buttons.every((r) => r.x >= 0 && r.right <= width && r.height >= 44)).toBe(true);
        expect(
          Math.max(...buttons.map((r) => r.y)) - Math.min(...buttons.map((r) => r.y)),
        ).toBeLessThan(1);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => (window as any).showScreens(['p0']));
    await stage.getByRole('button', { name: 'Звонок на весь экран', exact: true }).click();
    await expect(page.locator('.conference-immersive')).toBeVisible();
    await expect(stage.locator('.presentation')).toBeVisible();
    await expect(tiles.first()).toBeVisible();
    await expect(
      page.getByRole('button', {
        name: kind === 'room' ? 'Выйти из встречи' : 'Завершить звонок',
        exact: true,
      }),
    ).toBeVisible();
    await stage
      .getByRole('button', { name: 'Выйти из полноэкранного звонка', exact: true })
      .click();
    await expect(page.locator('.conference-immersive')).toHaveCount(0);
    for (const style of ['enamel', 'constellation', 'star-atlas', 'quiet-marsh']) {
      await page.evaluate((style) => {
        const w = window as any;
        w.ng
          .getComponent(document.querySelector('app-conference-stage app-ui-icon'))
          .interfaceStyle.select(style);
      }, style);
      await page.screenshot({ path: testInfo.outputPath(`${kind}-${style}.png`) });
    }
    await page.evaluate(() => {
      const palette: Record<string, string> = {
        canvas: '#f5f6fa',
        surface: '#ffffff',
        raised: '#eef0f6',
        text: '#161925',
        muted: '#50596d',
        border: '#c2c8d6',
        selected: '#eee8ff',
        hover: '#e6e7f0',
        primary: '#5935c9',
        'primary-text': '#5935c9',
      };
      const w = window as any;
      w.ng
        .getComponent(document.querySelector('app-conference-stage app-ui-icon'))
        .interfaceStyle.select('enamel');
      document.documentElement.dataset['uiScheme'] = 'light';
      document.documentElement.dataset['uiTheme'] = 'fixture-light';
      document.documentElement.style.colorScheme = 'light';
      for (const [key, value] of Object.entries(palette))
        document.documentElement.style.setProperty('--palette-' + key, value);
    });
    await page.screenshot({ path: testInfo.outputPath(`${kind}-light.png`) });
    await page.evaluate(() =>
      (window as any).streams.forEach((s: MediaStream) => s.getTracks().forEach((t) => t.stop())),
    );
    expect(errors).toEqual([]);
  });
}
