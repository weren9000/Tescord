/* Real API, encrypted media and browser flows on the disposable local stack. */
const { chromium, expect } = require('../frontend/node_modules/@playwright/test');
const { api, login, fixture, uiBase, output } = require('./encryption-smoke-utils.cjs');
const path = require('node:path');
const fs = require('node:fs');

(async () => {
  const session = await login(0);
  const previous = await api('/rooms/start', session.access_token, {});
  await api('/rooms/control', previous.token, { action: 'end' });
  const browser = await chromium.launch({ headless: true, args: [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--mute-audio',
  ] });
  const pages = [], errors = [], report = { steps: [] };
  const record = step => { report.steps.push(step); console.log('PASS:', step); };
  async function context(owner = false) {
    const ctx = await browser.newContext({ viewport: { width: owner ? 1440 : 393, height: 900 } });
    await ctx.addInitScript(() => {
      window.peers = []; window.audioSources = [];
      window.testSockets = [];
      const Socket = WebSocket;
      window.WebSocket = class extends Socket {
        constructor(...args) { super(...args); window.testSockets.push(this); }
      };
      const Native = RTCPeerConnection;
      window.RTCPeerConnection = class extends Native {
        constructor(...args) { super(...args); window.peers.push(this); }
      };
      const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async constraints => {
        if (!constraints.audio) return gum(constraints);
        const audio = new AudioContext(); await audio.resume();
        const oscillator = audio.createOscillator(), destination = audio.createMediaStreamDestination();
        oscillator.frequency.value = 440; oscillator.connect(destination); oscillator.start();
        window.audioSources.push({ audio, oscillator, destination });
        return destination.stream;
      };
      navigator.mediaDevices.getDisplayMedia = () => gum({ video: true, audio: false });
      window.pcm = async () => {
        const tracks = window.peers.filter(pc => pc.connectionState === 'connected').flatMap(pc => pc.getReceivers())
          .map(r => r.track).filter(t => t.kind === 'audio' && t.readyState === 'live');
        window.meters ||= new Map();
        const values = [];
        for (const track of tracks) {
          if (!window.meters.has(track.id)) {
            const audio = new AudioContext(); await audio.resume();
            const source = audio.createMediaStreamSource(new MediaStream([track])), analyser = audio.createAnalyser();
            analyser.fftSize = 2048; const sink = audio.createGain(); sink.gain.value = 0;
            source.connect(analyser); analyser.connect(sink).connect(audio.destination);
            window.meters.set(track.id, { audio, source, analyser, sink });
          }
          const meter = window.meters.get(track.id), data = new Float32Array(2048);
          meter.analyser.getFloatTimeDomainData(data);
          values.push(Math.sqrt(data.reduce((sum, v) => sum + v*v, 0) / data.length));
        }
        return values;
      };
    });
    if (owner) await ctx.addInitScript(s => localStorage.setItem('tescord.session', JSON.stringify(s)), session);
    return ctx;
  }
  async function page(ctx) {
    const p = await ctx.newPage(); pages.push(p); p.on('pageerror', e => errors.push(e.message)); return p;
  }
  async function secure(clients) {
    for (const p of clients) await expect(p.locator('app-call-encryption [data-phase="secure"]')).toBeVisible({ timeout: 25000 });
  }
  async function audio(clients, count) {
    for (const p of clients) await expect.poll(async () => (await p.evaluate(() => window.pcm())).filter(n => n > .01).length,
      { timeout: 20000 }).toBeGreaterThanOrEqual(count);
  }
  async function guest(ctx, link, name) {
    const p = await page(ctx); await p.goto(link); await p.getByLabel('Ваше имя').fill(name);
    await p.getByRole('button', { name: 'Присоединиться', exact: true }).click(); return p;
  }
  async function leaveOwner(p, close = false) {
    await p.getByRole('button', { name: 'Выйти из встречи', exact: true }).click();
    await p.getByRole('button', { name: close ? 'Закрыть для всех' : 'Выйти', exact: true }).click();
    await expect(p.locator('.meeting-toolbar')).toHaveCount(0);
  }
  async function reaction(from, to, label, emoji) {
    await from.getByRole('button', { name: 'Реакции', exact: true }).click();
    await from.getByRole('button', { name: label, exact: true }).click();
    await expect(to.locator('.reaction-bubble').filter({ hasText: emoji })).toBeVisible({ timeout: 5000 });
    await from.keyboard.press('Escape');
    await expect(from.locator('.meeting-toolbar')).toBeVisible();
  }
  try {
    let owner = await page(await context(true));
    await owner.goto(uiBase + '/my-room');
    await owner.getByRole('button', { name: 'Начать / вернуться во встречу', exact: true }).click();
    const ticket = await api('/rooms/start', session.access_token, {});
    const link = uiBase + '/room/' + ticket.invite;
    const guestCtx = await context(); let visitor = await guest(guestCtx, link, 'Guest One');
    await secure([owner, visitor]);
    for (const p of [owner, visitor]) {
      await p.getByRole('button', { name: 'Включить микрофон', exact: true }).click();
      await p.getByRole('button', { name: 'Включить камеру', exact: true }).click();
    }
    await audio([owner, visitor], 1);
    for (const p of [owner, visitor]) await expect.poll(() => p.locator('.participant-tile video').evaluateAll(vs => vs.filter(v => v.videoWidth > 0).length)).toBe(2);
    await reaction(owner, visitor, 'Сердце', '❤️');
    await reaction(visitor, owner, 'Аплодисменты', '👏');
    record('bidirectional encrypted PCM/video and authenticated SFU reactions');
    await owner.getByRole('button', { name: 'Показать экран', exact: true }).click();
    await expect(visitor.locator('.presentation video')).toBeVisible();
    await expect.poll(() => visitor.locator('.presentation video').evaluate(v => v.getVideoPlaybackQuality().totalVideoFrames)).toBeGreaterThan(1);
    await audio([owner, visitor], 1);
    await owner.getByRole('button', { name: 'Остановить показ', exact: true }).click();
    await expect(visitor.locator('.presentation')).toHaveCount(0);
    record('screen share starts/stops while voice continues');
    await visitor.route('**/api/**', route => route.abort('internetdisconnected'));
    await expect(visitor.getByText('Связь с сервером прервана. Пробуем восстановить…', {exact:true})).toBeVisible({timeout:15000});
    await visitor.unroute('**/api/**');
    await expect(visitor.getByText('Связь с сервером прервана. Пробуем восстановить…', {exact:true})).toHaveCount(0, {timeout:15000});
    await secure([owner, visitor]); await audio([owner, visitor], 1);
    record('temporary API outage: polling, encryption and status recover');
    const socketsBefore = await visitor.evaluate(() => window.testSockets.length);
    await guestCtx.setOffline(true);
    await visitor.evaluate(() => window.testSockets.forEach(socket => socket.close()));
    await visitor.waitForTimeout(6000);
    await guestCtx.setOffline(false);
    await expect.poll(() => visitor.evaluate(() => window.testSockets.length), {timeout: 30000}).toBeGreaterThan(socketsBefore);
    await secure([owner, visitor]); await audio([owner, visitor], 1);
    record('temporary HTTP/signaling outage: reconnect and encrypted audio recover');
    await visitor.getByRole('button', { name: 'Чат встречи', exact: true }).click();
    await visitor.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Persistent meeting message');
    await visitor.getByRole('button', { name: 'Отправить', exact: true }).click();
    await owner.getByRole('button', { name: 'Чат встречи', exact: true }).click();
    await expect(owner.getByText('Persistent meeting message', { exact: true })).toBeVisible();
    await owner.getByRole('button', { name: 'Закрыть панель', exact: true }).click();
    await visitor.getByRole('button', { name: 'Закрыть панель', exact: true }).click();
    const third = await guest(await context(), link, 'Guest Two');
    await secure([owner, visitor, third]);
    await third.getByRole('button', { name: 'Включить микрофон', exact: true }).click();
    await audio([owner, visitor, third], 2);
    await third.getByRole('button', { name: 'Выйти из встречи', exact: true }).click();
    await secure([owner, visitor]); await audio([owner, visitor], 1);
    record('third joins/leaves: media keys rotate and PCM resumes');
    // Abrupt browser exit, then re-enter with the same guest capability.
    await visitor.close(); visitor = await guest(guestCtx, link, 'Guest One Return');
    await secure([owner, visitor]);
    await visitor.getByRole('button', { name: 'Включить микрофон', exact: true }).click();
    await audio([owner, visitor], 1);
    record('abrupt guest exit and re-entry');
    await leaveOwner(owner);
    await expect(visitor.getByText('Владелец сейчас не в комнате. Встреча продолжается.', { exact: true })).toBeVisible();
    await visitor.getByRole('button', { name: 'Выйти из встречи', exact: true }).click();
    await expect(owner.getByLabel('Ссылка на комнату')).toHaveValue(link);
    // Another authenticated browser recovers the canonical URL from the API.
    await owner.context().close(); owner = await page(await context(true)); await owner.goto(uiBase + '/my-room');
    await expect(owner.getByLabel('Ссылка на комнату')).toHaveValue(link);
    await visitor.getByRole('button', { name: 'Присоединиться', exact: true }).click();
    await secure([visitor]);
    await owner.getByRole('button', { name: 'Начать / вернуться во встречу', exact: true }).click();
    await secure([owner, visitor]);
    await owner.getByRole('button', { name: 'Чат встречи', exact: true }).click();
    await expect(owner.getByText('Persistent meeting message', { exact: true })).toBeVisible();
    record('empty room and chat survive; URL recovered in another browser; guest enters before owner');
    await leaveOwner(owner, true);
    const next = await owner.getByLabel('Ссылка на комнату').inputValue(); expect(next).not.toBe(link);
    await expect(visitor.getByRole('heading', { name: 'Встреча завершена', exact: true })).toBeVisible({ timeout: 15000 });
    await visitor.reload(); await expect(visitor.getByRole('heading', { name: 'Встреча завершена', exact: true })).toBeVisible();
    const fresh = await guest(await context(), next, 'New Meeting Guest'); await secure([fresh]);
    await expect(fresh.locator('.participant-tile')).toHaveCount(1);
    await fresh.getByRole('button', { name: 'Чат встречи', exact: true }).click();
    await expect(fresh.getByText('Persistent meeting message', { exact: true })).toHaveCount(0);
    record('close disconnects all, invalidates old URL, creates empty meeting with a new URL');
    await owner.screenshot({ path: path.join(output, 'persistent-room-next-link.png') });
    expect(errors).toEqual([]); report.success = true;
    fs.writeFileSync(path.join(output, 'persistent-room-result.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } catch (error) {
    for (let i = 0; i < pages.length; i++) if (!pages[i].isClosed()) await pages[i].screenshot({ path: path.join(output, 'persistent-failure-' + i + '.png') });
    console.log('Page errors:', errors); throw error;
  } finally { await browser.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
