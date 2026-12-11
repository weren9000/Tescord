// Thirty independent browser pages, each decoding all remote audio and the
// requested number of cameras (default: all 29). Use voice-media-smoke.py.
const { chromium } = require('../frontend/node_modules/@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const plan = JSON.parse(fs.readFileSync(process.env.VOICE_TEST_CONFIG, 'utf8'));
assert.equal(plan.url, 'ws://127.0.0.1:27880');
const seconds = Number(process.env.VOICE_SOAK_SECONDS || 3600);
const visible = Number(process.env.VOICE_VISIBLE_CAMERAS || 29);
assert(Number.isInteger(visible) && visible >= 1 && visible <= 29);
const resultPath = process.env.VOICE_TEST_RESULT;
const sdkPath = path.resolve(__dirname, '../frontend/node_modules/livekit-client/dist/livekit-client.umd.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const launch = () => chromium.launch({ headless: true, args: [
    '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  ] });
  const browsers = await Promise.all([launch(), launch(), launch()]);
  const clients = [];
  const report = { participants: 30, videoObservers: 30, visibleCamerasPerClient: visible, camera: '320x180@8, simulcast, adaptive thumbnails',
    requestedSeconds: seconds, checkpoints: [], churnCycles: 0, rejected31st: false, screens: 0 };
  const save = () => fs.writeFileSync(resultPath, JSON.stringify(report, null, 2));
  async function create(index) {
    const context = await browsers[Math.floor(index / 10)].newContext({ viewport: { width: 900, height: 600 } });
    const page = await context.newPage();
    await page.addScriptTag({ path: sdkPath });
    await page.evaluate(async ({ plan, index, visible }) => {
      const { Room, RoomEvent, Track, LocalVideoTrack } = window.LivekitClient;
      const audio = new AudioContext();
      await audio.resume();
      const oscillator = audio.createOscillator();
      oscillator.frequency.value = 240 + index * 13;
      const destination = audio.createMediaStreamDestination();
      oscillator.connect(destination); oscillator.start();
      const probes = new Map(), videos = new Map(), audios = new Map(), errors = [];
      const sink = audio.createGain(); sink.gain.value = 0; sink.connect(audio.destination);
      const room = new Room({ adaptiveStream: { pixelDensity: 1, pauseVideoInBackground: false }, dynacast: true });
      const subscribe = (pub, peer) => pub.setSubscribed(pub.kind === Track.Kind.Audio ||
        pub.source === Track.Source.ScreenShare || (Number(peer.identity) - index + 30) % 30 <= visible);
      room.on(RoomEvent.TrackPublished, subscribe);
      let unexpectedDisconnects = 0, reconnects = 0;
      room.on(RoomEvent.Disconnected, reason => { unexpectedDisconnects++; errors.push('disconnect:' + reason); });
      room.on(RoomEvent.Reconnected, () => reconnects++);
      const key = (peer, pub) => peer.identity + ':' + pub.source;
      room.on(RoomEvent.TrackSubscribed, (track, pub, peer) => {
        const id = key(peer, pub);
        if (track.kind === Track.Kind.Video) {
          const video = document.createElement('video');
          video.autoplay = true; video.muted = true; video.playsInline = true;
          const n = Number(peer.identity), screen = pub.source === Track.Source.ScreenShare;
          video.style.cssText = `position:fixed;left:${screen ? 0 : (n % 6) * 146}px;top:${screen ? 460 : Math.floor(n / 6) * 90}px;width:${screen ? 240 : 140}px;height:${screen ? 135 : 80}px;`;
          document.body.append(video); track.attach(video); videos.set(id, { video, track });
        } else {
          const element = document.createElement('audio'); element.autoplay = true; element.volume = 0.00001;
          document.body.append(element); track.attach(element); void element.play().catch(() => {});
          const input = audio.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
          const analyser = audio.createAnalyser(); analyser.fftSize = 512;
          input.connect(analyser); analyser.connect(sink);
          probes.set(id, { input, analyser }); audios.set(id, { element, track });
        }
      });
      const remove = id => {
        const v = videos.get(id); if (v) { v.track.detach(v.video); v.video.remove(); videos.delete(id); }
        const a = audios.get(id); if (a) { a.track.detach(a.element); a.element.remove(); audios.delete(id); }
        const p = probes.get(id); if (p) { p.input.disconnect(); p.analyser.disconnect(); probes.delete(id); }
      };
      room.on(RoomEvent.TrackUnsubscribed, (track, pub, peer) => remove(key(peer, pub)));
      room.on(RoomEvent.ParticipantDisconnected, peer => {
        for (const id of [...videos.keys(), ...audios.keys()]) if (id.startsWith(peer.identity + ':')) remove(id);
      });
      const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
      const draw = canvas.getContext('2d'); let frame = 0;
      const paint = () => {
        draw.fillStyle = `hsl(${index * 12},35%,25%)`; draw.fillRect(0, 0, 640, 360);
        draw.fillStyle = '#fff'; draw.font = '32px sans-serif'; draw.fillText(`Camera ${index} / ${frame++}`, 30, 70);
        draw.fillRect((frame * 9) % 600, 150, 40, 100);
      };
      paint(); const timer = setInterval(paint, 125);
      const stream = canvas.captureStream(8);
      await room.connect(plan.url, plan.tokens[index], { autoSubscribe: false });
      for (const peer of room.remoteParticipants.values()) for (const pub of peer.trackPublications.values()) subscribe(pub, peer);
      await room.localParticipant.publishTrack(destination.stream.getAudioTracks()[0], { source: Track.Source.Microphone });
      await room.localParticipant.publishTrack(new LocalVideoTrack(stream.getVideoTracks()[0]), {
        source: Track.Source.Camera, simulcast: true, videoEncoding: { maxBitrate: 180000, maxFramerate: 8 },
      });
      const previousFrames = new Map();
      // MediaStreamAudioDestinationNode must stay strongly reachable: the track
      // alone does not keep its Web Audio producer alive in Chromium.
      window.client = { room, errors, resources: { audio, oscillator, destination, canvas, stream, sink }, async stats() {
        if (audio.state === 'suspended') await audio.resume();
        let cameraFrames = 0, moving = 0, screens = 0, pcm = 0;
        for (const [id, { video }] of videos) {
          const frames = video.getVideoPlaybackQuality().totalVideoFrames;
          if (id.endsWith(':screen_share')) { if (frames > 0) screens++; continue; }
          if (frames > 0 && video.videoWidth > 0) cameraFrames++;
          if (frames > (previousFrames.get(id) || 0)) moving++;
          previousFrames.set(id, frames);
        }
        for (const { analyser } of probes.values()) {
          const values = new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(values);
          if (values.some(value => Math.abs(value) > 0.002)) pcm++;
        }
        let lost = 0, received = 0, maxJitter = 0, maxRtt = 0;
        const track = [...room.remoteParticipants.values()][0]?.audioTrackPublications.values().next().value?.track;
        (await track?.getRTCStatsReport())?.forEach(item => {
          if (item.type === 'inbound-rtp') { lost += Math.max(0, item.packetsLost || 0); received += item.packetsReceived || 0; maxJitter = Math.max(maxJitter, item.jitter || 0); }
          if (item.type === 'candidate-pair' && item.state === 'succeeded') maxRtt = Math.max(maxRtt, item.currentRoundTripTime || 0);
        });
        return { index, peers: room.remoteParticipants.size, cameraFrames, moving, pcm, screens, unexpectedDisconnects, reconnects,
          maxJitterMs: Math.round(maxJitter * 1000), maxRttMs: Math.round(maxRtt * 1000), lost, received,
          heap: performance.memory?.usedJSHeapSize || null };
      }, async share(enable) {
        if (enable) {
          const track = new LocalVideoTrack(canvas.captureStream(8).getVideoTracks()[0]);
          await room.localParticipant.publishTrack(track, { source: Track.Source.ScreenShare });
          this.screenTrack = track;
        } else if (this.screenTrack) { await room.localParticipant.unpublishTrack(this.screenTrack); this.screenTrack.stop(); this.screenTrack = null; }
      }, async close() { clearInterval(timer); oscillator.stop(); stream.getTracks().forEach(t => t.stop()); await room.disconnect(); await audio.close(); } };
    }, { plan, index, visible });
    return { context, page, index };
  }
  async function sample() {
    const rows = [];
    for (let offset = 0; offset < clients.length; offset += 5) {
      rows.push(...await Promise.all(clients.slice(offset, offset + 5).map(c => c.page.evaluate(() => client.stats()))));
    }
    return rows;
  }
  async function settle(label, timeout = 120000) {
    const end = Date.now() + timeout;
    let rows;
    while (Date.now() < end) {
      rows = await sample();
      if (rows.every(r => r.peers === 29 && r.cameraFrames === visible && r.pcm === 29)) return rows;
      await sleep(2000);
    }
    report.failedClients = rows; save(); throw Error(label + ': some clients did not receive all cameras/audio');
  }
  try {
    for (let index = 0; index < 30; index++) {
      clients.push(await create(index));
      if ((index + 1) % 5 === 0) console.log('Full media clients connected:', index + 1);
    }
    await settle('Initial 30-client media');
    const extra = await browsers[0].newPage(); await extra.addScriptTag({ path: sdkPath });
    report.rejected31st = await extra.evaluate(async plan => {
      const room = new window.LivekitClient.Room();
      try { await room.connect(plan.url, plan.tokens[30]); return false; } catch { return true; } finally { await room.disconnect(); }
    }, plan);
    await extra.close(); assert(report.rejected31st);
    const started = Date.now();
    let nextChurn = 30, nextScreen = 60;
    while ((Date.now() - started) / 1000 < seconds) {
      await sleep(15000);
      const elapsed = Math.round((Date.now() - started) / 1000);
      if (elapsed >= nextChurn && report.churnCycles < 50) {
        const index = 1 + (report.churnCycles % 29), old = clients[index];
        if (report.churnCycles % 2 === 0) await old.page.evaluate(() => client.close());
        await old.context.close(); // Alternate graceful and abrupt browser exits.
        clients[index] = await create(index);
        report.churnCycles++; nextChurn += 60;
        await settle('Churn ' + report.churnCycles);
      }
      if (elapsed >= nextScreen && report.screens < 3) {
        await clients[0].page.evaluate(() => client.share(true));
        await sleep(6000);
        const rows = await sample();
        assert(rows.slice(1).every(r => r.screens === 1), 'Screen must decode on every receiver');
        await clients[0].page.evaluate(() => client.share(false));
        report.screens++; nextScreen += 600;
      }
      await sleep(1500);
      const rows = await settle('Checkpoint');
      const checkpoint = { elapsed, cameras: rows.reduce((a, r) => a + r.cameraFrames, 0),
        pcmPaths: rows.reduce((a, r) => a + r.pcm, 0), frozenClients: rows.filter(r => r.moving < visible).map(r => r.index),
        unexpectedDisconnects: rows.reduce((a, r) => a + r.unexpectedDisconnects, 0),
        maxJitterMs: Math.max(...rows.map(r => r.maxJitterMs)), maxRttMs: Math.max(...rows.map(r => r.maxRttMs)),
        heapBytes: rows.reduce((a, r) => a + (r.heap || 0), 0) };
      assert.equal(checkpoint.unexpectedDisconnects, 0);
      assert.equal(checkpoint.frozenClients.length, 0, 'Camera frames stopped');
      report.checkpoints.push(checkpoint); save(); console.log(JSON.stringify(checkpoint));
    }
    report.completedSeconds = Math.round((Date.now() - started) / 1000);
    report.success = true; save(); console.log('SOAK PASSED:', report.completedSeconds, 'seconds');
  } catch (error) {
    report.success = false; report.error = error.message; save(); throw error;
  } finally { await Promise.allSettled(browsers.map(browser => browser.close())); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
