/* Real application clients on a disposable LOCAL API, with E2EE enabled.
 * Synthetic camera/microphone sources; validates decoded media, not physical devices.
 * Requires the same loopback fixture as persistent-room-smoke.cjs. */
const { chromium, expect } = require('../frontend/node_modules/@playwright/test');
const { api, login, uiBase, output } = require('./encryption-smoke-utils.cjs');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const os = require('node:os');
const {
  browserArgs,
  integer,
  safeError,
  observeApi,
  monitorHost,
  rendererMetrics,
  installRtcDiagnostics,
} = require('./call-load-diagnostics.cjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const viewportHeight = integer('KVA_LOAD_HEIGHT', 600, 480, 1000);
const count = integer('KVA_LOAD_CLIENTS', 30, 2, 30);
const clientsPerBrowser = integer('KVA_LOAD_CLIENTS_PER_BROWSER', 1, 1, 30);
const talkers = integer('KVA_LOAD_TALKERS', count, 1, count);
const checkpoints = integer(
  'KVA_LOAD_CHECKPOINTS',
  Math.max(6, Math.ceil(count / talkers)),
  1,
  360,
);
const maxSeconds = integer('KVA_LOAD_MAX_SECONDS', 1200, 60, 7200);
const cpuAbortSeconds = integer('KVA_LOAD_CPU_ABORT_SECONDS', 20, 0, 120);
const settleSeconds = integer('KVA_LOAD_SETTLE_SECONDS', 90, 15, 180);
const runName = process.env.KVA_LOAD_RUN || new Date().toISOString().replace(/[:.]/g, '-');
assert(/^[a-zA-Z0-9_-]{1,80}$/.test(runName), 'KVA_LOAD_RUN must be a short file-safe name');
const reportFile = path.join(output, `persistent-room-load-${runName}.json`);
assert(!fs.existsSync(reportFile), 'Choose a new KVA_LOAD_RUN; existing reports are preserved');
const stopFile = reportFile + '.stop';
const workerFile = process.env.KVA_LOAD_WORKERS;
const workerPlan = workerFile
  ? JSON.parse(fs.readFileSync(workerFile, 'utf8')).workers
  : Array.from({ length: Math.ceil(count / clientsPerBrowser) }, (_, i) => ({
      machine: 'coordinator',
      clients: Math.min(clientsPerBrowser, count - i * clientsPerBrowser),
    }));
assert(
  Array.isArray(workerPlan) && workerPlan.length > 0 && workerPlan.length <= 30,
  'Invalid worker plan',
);
for (const worker of workerPlan) {
  assert(/^[a-zA-Z0-9_-]{1,40}$/.test(worker.machine), 'Use an anonymous machine alias');
  assert(
    Number.isInteger(worker.clients) && worker.clients >= 1 && worker.clients <= 30,
    'Invalid worker client count',
  );
  if (workerFile) {
    let endpoint;
    try {
      endpoint = new URL(worker.wsEndpoint);
    } catch {
      throw Error('Invalid private Playwright endpoint');
    }
    assert(
      endpoint.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(endpoint.hostname),
      'Browser control must use a loopback SSH tunnel',
    );
    assert(
      !endpoint.username && !endpoint.password && !endpoint.search && endpoint.pathname.length > 8,
      'Expected a private Playwright endpoint',
    );
  }
}
assert(
  workerPlan.reduce((n, w) => n + w.clients, 0) === count,
  'Worker counts must equal KVA_LOAD_CLIENTS',
);
const assignment = workerPlan.flatMap((worker, i) => Array(worker.clients).fill(i));

(async () => {
  const session = await login(0);
  const old = await api('/rooms/start', session.access_token, {});
  await api('/rooms/control', old.token, { action: 'end' });
  const ticket = await api('/rooms/start', session.access_token, {});
  const url = uiBase + '/room/' + ticket.invite;
  const browsers = [],
    clients = [],
    failures = [];
  let active = Array.from({ length: talkers }, (_, i) => i);
  const report = {
    startedAt: new Date().toISOString(),
    participants: count,
    camera: 'synthetic 320x180@8',
    viewport: `393x${viewportHeight}, paged gallery`,
    encrypted: true,
    simultaneousTalkers: talkers,
    playbackMeasurement: 'distinct synthetic speaker frequencies in the mixed playback PCM',
    checkpoints: [],
    samples: [],
    steps: [],
    transportErrors: [],
    transportErrorCount: 0,
    consoleWarnings: [],
    workers: workerPlan.map(({ machine, clients }) => ({
      machine,
      clients,
      connection: workerFile ? 'playwright-server' : 'local',
    })),
    coordinator: {
      logicalCpus: os.cpus().length,
      memoryMiB: Math.round(os.totalmem() / 1048576),
      samples: [],
    },
    apiDurationBucketUpperMs: [100, 250, 500, 1000, 3000, null],
  };
  const save = () => fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  let cancel,
    aborted = false;
  const cancelled = new Promise((_, reject) => {
    cancel = (reason) => {
      aborted = true;
      reject(Error(reason));
    };
  });
  const checkRunning = () => {
    if (aborted) throw Error('Test cancelled');
  };
  const onSignal = () => cancel('Interrupted; clients are being closed');
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const deadline = setTimeout(() => cancel('Test wall-clock limit exceeded'), maxSeconds * 1000);
  const stopPoll = setInterval(() => {
    if (fs.existsSync(stopFile)) cancel('Stopped by local stop file');
  }, 1000);
  let overloadedSince = null;
  const stopMonitor = monitorHost((sample) => {
    report.coordinator.samples.push(sample);
    overloadedSince = sample.cpuPercent >= 98 ? (overloadedSince ?? Date.now()) : null;
    if (
      cpuAbortSeconds &&
      overloadedSince &&
      Date.now() - overloadedSince >= cpuAbortSeconds * 1000
    )
      cancel('Coordinator CPU stayed at or above 98%; redistribute clients before retrying');
    if (sample.availableMiB < 1024) cancel('Coordinator has less than 1 GiB available memory');
    save();
  });
  async function create(index) {
    checkRunning();
    const context = await browsers[assignment[index]].newContext({
      viewport: { width: 393, height: viewportHeight },
    });
    if (aborted) {
      await context.close();
      checkRunning();
    }
    context.setDefaultTimeout(20000);
    await context.addInitScript(
      ({ index, active, count }) => {
        window.loadPeers = [];
        window.loadSources = [];
        window.loadProbes = new Map();
        window.loadFrames = new Map();
        window.loadContexts = [];
        const NativeAudioContext = window.AudioContext;
        window.AudioContext = class extends NativeAudioContext {
          constructor(...args) {
            super(...args);
            window.loadContexts.push(this);
          }
        };
        window.loadActive = active;
        window.setLoadSpeakers = (active) => {
          window.loadActive = active;
          for (const item of window.loadSources)
            if (item.gain) item.gain.gain.value = active.includes(index) ? 0.05 : 0;
        };
        const Native = RTCPeerConnection;
        window.RTCPeerConnection = class extends Native {
          constructor(...args) {
            super(...args);
            window.loadPeers.push(this);
          }
        };
        const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          const tracks = [];
          if (constraints.audio) {
            // Test generators must not each open a physical Windows audio device.
            const audio = new AudioContext({ sinkId: { type: 'none' } });
            await audio.resume();
            const source = audio.createOscillator(),
              dest = audio.createMediaStreamDestination(),
              gain = audio.createGain();
            gain.gain.value = window.loadActive.includes(index) ? 0.05 : 0;
            source.frequency.value = 240 + index * 13;
            source.connect(gain);
            gain.connect(dest);
            source.start();
            window.loadSources.push({ audio, source, dest, gain });
            tracks.push(...dest.stream.getAudioTracks());
          }
          if (constraints.video) {
            const canvas = document.createElement('canvas');
            canvas.width = 320;
            canvas.height = 180;
            const draw = canvas.getContext('2d');
            let frame = 0;
            const paint = () => {
              draw.fillStyle = `hsl(${index * 12},30%,30%)`;
              draw.fillRect(0, 0, 320, 180);
              draw.fillStyle = '#fff';
              draw.font = '24px sans-serif';
              draw.fillText(`Client ${index} / ${frame++}`, 10, 60);
            };
            paint();
            const timer = setInterval(paint, 125),
              stream = canvas.captureStream(8);
            window.loadSources.push({ canvas, timer, stream });
            tracks.push(...stream.getVideoTracks());
          }
          return tracks.length ? new MediaStream(tracks) : gum(constraints);
        };
        navigator.mediaDevices.getDisplayMedia = async () =>
          window.loadSources.find((source) => source.canvas).canvas.captureStream(8);
        window.loadStats = async () => {
          window.loadAudio ||= new AudioContext({ sinkId: { type: 'none' } });
          const audio = window.loadAudio;
          if (audio.state === 'suspended') await audio.resume();
          if (!window.loadSink) {
            window.loadSink = audio.createGain();
            window.loadSink.gain.value = 0;
            window.loadSink.connect(audio.destination);
          }
          let pcm = 0;
          const audibleSpeakers = new Set();
          const tracks = window.loadPeers
            .filter((pc) => pc.connectionState === 'connected')
            .flatMap((pc) => pc.getReceivers())
            .map((r) => r.track)
            .filter((t) => t.kind === 'audio' && t.readyState === 'live');
          const playbackTracks = [...document.querySelectorAll('audio')]
            .filter((element) => !element.muted && !element.paused)
            .flatMap((element) => element.srcObject?.getAudioTracks() || [])
            .filter((track) => track.readyState === 'live');
          for (const track of [...tracks, ...playbackTracks]) {
            if (!window.loadProbes.has(track.id)) {
              const source = audio.createMediaStreamSource(new MediaStream([track])),
                analyser = audio.createAnalyser();
              analyser.fftSize = playbackTracks.includes(track) ? 32768 : 512;
              analyser.smoothingTimeConstant = 0;
              source.connect(analyser);
              analyser.connect(window.loadSink);
              window.loadProbes.set(track.id, { source, analyser });
            }
            const { analyser } = window.loadProbes.get(track.id),
              data = new Float32Array(512);
            analyser.getFloatTimeDomainData(data);
            if (data.some((v) => Math.abs(v) > 0.002)) {
              if (tracks.includes(track)) pcm++;
            }
            if (playbackTracks.includes(track)) {
              const spectrum = new Float32Array(analyser.frequencyBinCount);
              analyser.getFloatFrequencyData(spectrum);
              for (let speaker = 0; speaker < count; speaker++) {
                if (speaker === index || !window.loadActive.includes(speaker)) continue;
                const bin = Math.round(
                  ((240 + speaker * 13) * analyser.fftSize) / audio.sampleRate,
                );
                if (Math.max(spectrum[bin - 1], spectrum[bin], spectrum[bin + 1]) > -58)
                  audibleSpeakers.add(speaker);
              }
            }
          }
          const live = new Set([...tracks, ...playbackTracks].map((t) => t.id));
          for (const [id, p] of window.loadProbes)
            if (!live.has(id)) {
              p.source.disconnect();
              p.analyser.disconnect();
              window.loadProbes.delete(id);
            }
          let decoded = 0,
            moving = 0,
            remoteDecoded = 0;
          const videos = [...document.querySelectorAll('.participant-tile video')];
          for (const video of videos) {
            const id = video.closest('[data-person-id]').dataset.personId,
              frames = video.getVideoPlaybackQuality().totalVideoFrames;
            if (video.videoWidth && frames) {
              decoded++;
              if (!video.closest('.participant-tile').textContent.includes('· Вы')) remoteDecoded++;
            }
            if (frames > (window.loadFrames.get(id) || 0)) moving++;
            window.loadFrames.set(id, frames);
          }
          const screen = document.querySelector('.presentation video');
          return {
            pcm,
            playbackTones: audibleSpeakers.size,
            playbackTracks: playbackTracks.length,
            audioTracks: tracks.length,
            videos: videos.length,
            tiles: document.querySelectorAll('.participant-tile').length,
            decoded,
            remoteDecoded,
            moving,
            screenDecoded: !!(
              screen?.videoWidth && screen.getVideoPlaybackQuality().totalVideoFrames
            ),
            participants: Number(document.querySelector('.scene-count')?.textContent?.trim()),
            secure: !!document.querySelector('app-call-encryption [data-phase="secure"]'),
            encryption: document
              .querySelector('app-call-encryption')
              ?.textContent?.trim()
              .slice(0, 200),
            alert: [...document.querySelectorAll('[role="alert"]')]
              .map((e) => e.textContent)
              .join(' ')
              .slice(0, 200),
          };
        };
      },
      { index, active, count },
    );
    await context.addInitScript(installRtcDiagnostics);
    if (index === 0)
      await context.addInitScript(
        (s) => localStorage.setItem('tescord.session', JSON.stringify(s)),
        session,
      );
    const page = await context.newPage();
    page.on('pageerror', (e) => failures.push({ index, error: safeError(e) }));
    page.on('console', (message) => {
      if (['warning', 'error'].includes(message.type()) && report.consoleWarnings.length < 100)
        report.consoleWarnings.push({
          index,
          message: safeError(message.text()),
        });
    });
    const apiMetrics = observeApi(page, index, report);
    await page.goto(index === 0 ? uiBase + '/my-room' : url);
    if (index === 0)
      await page
        .getByRole('button', {
          name: 'Начать / вернуться во встречу',
          exact: true,
        })
        .click();
    else {
      await page.getByLabel('Ваше имя').fill('Load ' + index);
      await page.getByRole('button', { name: 'Присоединиться', exact: true }).click();
    }
    await expect(page.locator('.meeting-toolbar')).toBeVisible({
      timeout: 30000,
    });
    const performanceMetrics = await rendererMetrics(context, page);
    return { context, page, index, apiMetrics, performanceMetrics };
  }
  async function rows() {
    return Promise.all(
      clients.map(async (c) => ({
        index: c.index,
        worker: assignment[c.index],
        ...(await c.page.evaluate(async () => ({
          ...(await window.loadStats()),
          rtc: await window.loadRtcStats(),
        }))),
        renderer: await c.performanceMetrics(),
        api: c.apiMetrics(),
      })),
    );
  }
  async function settle(label, media = true, screen = false) {
    const deadline = Date.now() + settleSeconds * 1000;
    let latest = [],
      logged = 0;
    while (Date.now() < deadline) {
      checkRunning();
      latest = await rows();
      report.samples.push({
        at: new Date().toISOString(),
        stage: label,
        clients: latest,
      });
      save();
      if (
        label === 'Abrupt exit and return' &&
        !report.rejoinMediaRecoverySeconds &&
        latest.every(
          (r) =>
            r.secure &&
            r.pcm === active.filter((index) => index !== r.index).length &&
            r.playbackTones === r.pcm &&
            r.videos >= 1 &&
            r.decoded === r.videos,
        )
      )
        report.rejoinMediaRecoverySeconds = Math.round(
          (Date.now() - report.rejoinStartedAt) / 1000,
        );
      if (latest.some((r) => r.alert.includes('Failed to fetch'))) {
        report.failedClients = latest;
        save();
        throw Error(label + ': a client failed an initialization request');
      }
      if (
        latest.every(
          (r) =>
            r.secure &&
            r.participants === count &&
            (!media ||
              (r.pcm === active.filter((index) => index !== r.index).length &&
                r.playbackTones === r.pcm &&
                r.tiles >= 1 &&
                r.videos === r.tiles &&
                r.decoded === r.videos &&
                r.remoteDecoded >= Math.max(1, r.tiles - 1) &&
                r.screenDecoded === screen)),
        )
      )
        return latest;
      if (Date.now() - logged > 15000) {
        console.log(
          JSON.stringify({
            stage: label,
            secure: latest.filter((r) => r.secure).length,
            pcmPaths: latest.reduce((n, r) => n + r.pcm, 0),
            playbackTonePaths: latest.reduce((n, r) => n + r.playbackTones, 0),
            decoded: latest.reduce((n, r) => n + r.decoded, 0),
          }),
        );
        logged = Date.now();
      }
      await sleep(2500);
    }
    report.failedClients = latest;
    save();
    throw Error(label + ': clients did not converge');
  }
  async function run() {
    save();
    const started = Date.now();
    for (const worker of workerPlan) {
      checkRunning();
      const browser = workerFile
        ? await chromium.connect(worker.wsEndpoint, { timeout: 15000 })
        : await chromium.launch({ headless: true, args: browserArgs });
      if (aborted) {
        await browser.close();
        checkRunning();
      }
      browsers.push(browser);
    }
    for (let i = 0; i < count; i++) {
      clients.push(await create(i));
      if ((i + 1) % 5 === 0) console.log('Application clients joined:', i + 1);
    }
    await settle('Initial encrypted roster', false);
    report.protectedJoinSeconds = Math.round((Date.now() - started) / 1000);
    report.steps.push(`${count} real clients agree on the protected roster`);
    console.log('Encrypted roster ready');
    const mediaStarted = Date.now();
    for (const c of clients) {
      await c.page.getByRole('button', { name: 'Включить микрофон', exact: true }).click();
      await c.page.getByRole('button', { name: 'Включить камеру', exact: true }).click();
      report.mediaRequestedFor = c.index + 1;
      if ((c.index + 1) % 5 === 0) {
        report.samples.push({
          at: new Date().toISOString(),
          stage: 'Enabling media',
          clients: await rows(),
        });
        save();
      }
    }
    await settle('Initial media');
    report.mediaWarmupSeconds = Math.round((Date.now() - mediaStarted) / 1000);
    for (let n = 0; n < checkpoints; n++) {
      active = Array.from({ length: talkers }, (_, i) => (n * talkers + i) % count);
      await Promise.all(
        clients.map((c) => c.page.evaluate((active) => window.setLoadSpeakers(active), active)),
      );
      await sleep(10000);
      const current = await settle('Media checkpoint');
      assert(
        current.every((r) => r.moving === r.videos),
        'Visible camera frames froze',
      );
      assert(
        current.every((r) => r.rtc.hiddenFramesDecoded === 0),
        'An invisible video continued decoding',
      );
      const checkpoint = {
        speakers: active,
        pcmPaths: current.reduce((n, r) => n + r.pcm, 0),
        playbackTonePaths: current.reduce((n, r) => n + r.playbackTones, 0),
        decoded: current.reduce((n, r) => n + r.decoded, 0),
        remoteDecoded: current.reduce((n, r) => n + r.remoteDecoded, 0),
        hiddenFramesDecoded: current.reduce((n, r) => n + r.rtc.hiddenFramesDecoded, 0),
        clients: current.length,
      };
      report.checkpoints.push(checkpoint);
      save();
      console.log(JSON.stringify(checkpoint));
    }
    const next = clients[0].page.getByRole('button', {
      name: 'Следующие участники',
      exact: true,
    });
    if ((await next.isVisible()) && (await next.isEnabled())) {
      await next.click();
      await settle('Gallery page changed');
      await sleep(3000);
      await rows();
      await sleep(3000);
      const paged = await rows();
      assert(
        paged.every((r) => r.rtc.hiddenFramesDecoded === 0),
        'Previous gallery page kept decoding',
      );
      await clients[0].page
        .getByRole('button', { name: 'Предыдущие участники', exact: true })
        .click();
      await settle('Gallery page restored');
      report.steps.push('gallery paging stops hidden video and resumes visible video');
    }
    await clients[0].page.setViewportSize({ width: 1024, height: 800 });
    await clients[0].page.getByRole('button', { name: 'Показать экран', exact: true }).click();
    const shared = await settle('Encrypted screen and voice', true, true);
    report.screenReceivers = shared.slice(1).filter((r) => r.screenDecoded).length;
    await clients[1].page.getByRole('button', { name: 'Скрыть камеры', exact: true }).click();
    await sleep(3000);
    await rows();
    await sleep(3000);
    const hidden = await rows();
    assert(
      hidden[1].rtc.hiddenFramesDecoded === 0 && hidden[1].tiles === 0 && hidden[1].screenDecoded,
      'Collapsed cameras kept decoding or screen disappeared',
    );
    assert(
      hidden.every(
        (r) =>
          r.pcm === active.filter((index) => index !== r.index).length && r.playbackTones === r.pcm,
      ),
      'Collapsing cameras interrupted voice',
    );
    await clients[1].page.getByRole('button', { name: 'Показать камеры', exact: true }).click();
    await settle('Camera strip restored', true, true);
    report.steps.push('collapsing cameras stops their video while screen and voice continue');
    await clients[0].page.getByRole('button', { name: 'Остановить показ', exact: true }).click();
    await clients[0].page.setViewportSize({
      width: 393,
      height: viewportHeight,
    });
    await settle('Screen stopped');
    report.steps.push(
      `encrypted screen decodes at all ${count - 1} receivers while ${talkers * (count - 1)} active audio paths continue`,
    );
    const rejoinStarted = Date.now();
    report.rejoinStartedAt = rejoinStarted;
    await clients[count - 1].context.close();
    clients[count - 1] = await create(count - 1);
    await clients[count - 1].page
      .getByRole('button', { name: 'Включить микрофон', exact: true })
      .click();
    await clients[count - 1].page
      .getByRole('button', { name: 'Включить камеру', exact: true })
      .click();
    await settle('Abrupt exit and return');
    report.rejoinRecoverySeconds = Math.round((Date.now() - rejoinStarted) / 1000);
    report.steps.push(
      `abrupt leave/rejoin rekeys all ${count} clients and restores ${talkers * (count - 1)} active audio paths`,
    );
    assert.deepEqual(failures, []);
    report.success = true;
    save();
    console.log(`PASS: encrypted ${count}-client application media and rejoin`);
  }
  try {
    await Promise.race([run(), cancelled]);
  } catch (error) {
    report.success = false;
    report.error = safeError(error);
    report.pageErrors = failures;
    save();
    throw error;
  } finally {
    report.cleaningUp = true;
    clearTimeout(deadline);
    clearInterval(stopPoll);
    stopMonitor();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await Promise.allSettled(browsers.map((b) => b.close()));
    report.finishedAt = new Date().toISOString();
    save();
    console.log('Report:', path.basename(reportFile));
  }
})().catch((error) => {
  console.error(safeError(error));
  process.exitCode = 1;
});
