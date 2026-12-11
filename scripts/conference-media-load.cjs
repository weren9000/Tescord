// Isolated synthetic media test. The runner supplies temporary loopback-only tokens.
const { chromium } = require("../frontend/node_modules/@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

(async () => {
  const plan = JSON.parse(
    fs.readFileSync(process.env.VOICE_TEST_CONFIG, "utf8"),
  );
  assert.equal(plan.url, "ws://127.0.0.1:27880");
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
    ],
  });
  const watchdog = setTimeout(() => void browser.close(), 300000);
  try {
    const page = await browser.newPage({
      viewport: { width: 1600, height: 1000 },
    });
    await page.addScriptTag({
      path: path.resolve(
        __dirname,
        "../frontend/node_modules/livekit-client/dist/livekit-client.umd.js",
      ),
    });
    page.on("console", (m) => {
      if (m.text().startsWith("MEDIA ")) console.log(m.text());
    });
    const result = await page.evaluate(async (plan) => {
      const { Room, RoomEvent, Track, LocalVideoTrack } = window.LivekitClient;
      const rooms = [],
        sources = [],
        destinations = [],
        streams = [],
        timers = [],
        videoElements = new Map();
      const audio = new AudioContext();
      await audio.resume();
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      async function until(fn, label, timeout = 45000) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (await fn()) return;
          await wait(300);
        }
        throw Error("Timed out: " + label);
      }
      function camera(index, screen = false) {
        const c = document.createElement("canvas");
        c.width = screen ? 1280 : 320;
        c.height = screen ? 720 : 180;
        const ctx = c.getContext("2d");
        let frame = 0;
        const paint = () => {
          ctx.fillStyle = `hsl(${index * 12},35%,25%)`;
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.fillStyle = "#ffffff";
          ctx.font = "24px sans-serif";
          ctx.fillText(
            `${screen ? "Screen" : "Camera"} ${index}: ${frame++}`,
            12,
            45,
          );
        };
        paint();
        timers.push(setInterval(paint, 125));
        const stream = c.captureStream(8);
        streams.push(stream);
        return stream.getVideoTracks()[0];
      }
      async function stats(track, field) {
        let value = 0;
        (await track.getRTCStatsReport())?.forEach((s) => {
          if (s.type === "inbound-rtp") value += s[field] || 0;
        });
        return value;
      }
      let samples = 0,
        maxRtt = 0,
        maxJitter = 0,
        lost = 0,
        received = 0;
      try {
        for (let i = 0; i < 30; i++) {
          const room = new Room({
            adaptiveStream: { pixelDensity: 1 },
            dynacast: true,
          });
          rooms.push(room);
          const subscribe = (pub, peer) => {
            // Thirty publishers and listeners, with two video observers. Avoid
            // simulating 30 full renderers on a single browser main thread.
            const wanted =
              pub.kind === Track.Kind.Audio ||
              pub.source === Track.Source.ScreenShare ||
              i === 0 ||
              (i === 1 && Number(peer.identity) < 6);
            if (wanted) pub.setSubscribed(true);
          };
          room.on(RoomEvent.TrackPublished, subscribe);
          room.on(RoomEvent.TrackSubscribed, (track, pub, peer) => {
            if (track.kind !== Track.Kind.Video) return;
            const el = document.createElement("video");
            el.muted = true;
            el.autoplay = true;
            el.playsInline = true;
            // Observer 0 sees all cameras; observer 1 has a six-camera page.
            const visible =
              i === 0 ||
              Number(peer.identity) < 6 ||
              pub.source === Track.Source.ScreenShare;
            const index = Number(peer.identity);
            const screen = pub.source === Track.Source.ScreenShare;
            el.style.cssText = `position:fixed;left:${screen ? 960 : (index % 6) * 160}px;top:${screen ? 600 : Math.floor(index / 6) * 100}px;width:${screen ? 640 : 156}px;height:${screen ? 360 : 96}px;`;
            if (!visible) el.style.display = "none";
            document.body.append(el);
            track.attach(el);
            videoElements.set(`${i}:${peer.identity}:${pub.source}`, {
              track,
              el,
            });
          });
          await room.connect(plan.url, plan.tokens[i], {
            autoSubscribe: false,
          });
          for (const peer of room.remoteParticipants.values())
            for (const pub of peer.trackPublications.values())
              subscribe(pub, peer);
          const oscillator = audio.createOscillator(),
            destination = audio.createMediaStreamDestination();
          destinations.push(destination);
          oscillator.frequency.value = 200 + i * 10;
          oscillator.connect(destination);
          oscillator.start();
          sources.push(oscillator);
          if (i === 0) {
            const probe = audio.createAnalyser(),
              silentOutput = audio.createGain();
            silentOutput.gain.value = 0;
            oscillator.connect(probe);
            probe.connect(silentOutput);
            silentOutput.connect(audio.destination);
            const localPcm = new Float32Array(probe.fftSize);
            await until(
              () => {
                probe.getFloatTimeDomainData(localPcm);
                return localPcm.some((v) => Math.abs(v) > 0.005);
              },
              "local synthetic audio source",
              5000,
            );
            console.log("MEDIA local PCM confirmed");
          }
          await room.localParticipant.publishTrack(
            destination.stream.getAudioTracks()[0],
            { source: Track.Source.Microphone },
          );
          await room.localParticipant.publishTrack(
            new LocalVideoTrack(camera(i)),
            {
              source: Track.Source.Camera,
              simulcast: true,
              videoEncoding: { maxBitrate: 180000, maxFramerate: 8 },
            },
          );
          console.log(`MEDIA joined ${i + 1}/30`);
        }
        const screenTrack = new LocalVideoTrack(camera(0, true));
        console.log("MEDIA publishing screen");
        await rooms[0].localParticipant.publishTrack(screenTrack, {
          source: Track.Source.ScreenShare,
          videoEncoding: { maxBitrate: 600000, maxFramerate: 8 },
        });
        console.log("MEDIA screen published, checking reception");
        let audioPairs = 0,
          decodedCameras = 0,
          decodedScreens = 0;
        await until(
          async () => {
            audioPairs = decodedCameras = decodedScreens = 0;
            for (let i = 0; i < rooms.length; i++) {
              for (const peer of rooms[i].remoteParticipants.values()) {
                for (const pub of peer.trackPublications.values()) {
                  if (!pub.track) continue;
                  if (
                    pub.kind === Track.Kind.Audio &&
                    (await stats(pub.track, "packetsReceived")) >= 50
                  )
                    audioPairs++;
                  if (
                    pub.kind === Track.Kind.Video &&
                    (await stats(pub.track, "framesDecoded")) >= 5
                  ) {
                    if (pub.source === Track.Source.ScreenShare)
                      decodedScreens++;
                    else decodedCameras++;
                  }
                }
              }
            }
            console.log(
              `MEDIA received audio=${audioPairs} cameras=${decodedCameras} screens=${decodedScreens}`,
            );
            return (
              audioPairs === 870 &&
              decodedCameras >= 34 &&
              decodedScreens === 29
            );
          },
          "870 audio paths and visible camera/screen frames",
          90000,
        );
        const observed = videoElements.get("0:1:camera");
        if (!observed || observed.el.videoWidth === 0)
          throw Error("Observer did not render camera");
        const audioTrack = [
          ...rooms[0].remoteParticipants
            .get("1")
            .audioTrackPublications.values(),
        ][0].track;
        const audioElement = document.createElement("audio");
        audioElement.autoplay = true;
        audioElement.volume = 0.001;
        document.body.append(audioElement);
        audioTrack.attach(audioElement);
        await audioElement.play();
        await audio.resume();
        const analyser = audio.createAnalyser();
        const input = audio.createMediaStreamSource(
          new MediaStream([audioTrack.mediaStreamTrack]),
        );
        const silent = audio.createGain();
        silent.gain.value = 0;
        input.connect(analyser);
        analyser.connect(silent);
        silent.connect(audio.destination);
        const pcm = new Float32Array(analyser.fftSize);
        console.log(
          "MEDIA PCM context=" +
            audio.state +
            " enabled=" +
            audioTrack.mediaStreamTrack.enabled +
            " muted=" +
            audioTrack.mediaStreamTrack.muted,
        );
        console.log(
          "MEDIA remote energy=" +
            (await stats(audioTrack, "totalAudioEnergy")),
        );
        await until(() => {
          analyser.getFloatTimeDomainData(pcm);
          return pcm.some((v) => Math.abs(v) > 0.005);
        }, "decoded remote PCM signal");
        observed.track.detach(observed.el);
        observed.el.remove();
        await wait(2000);
        const pausedFrames = await stats(observed.track, "framesDecoded");
        const audioBefore = await stats(audioTrack, "packetsReceived");
        await wait(2000);
        const pauseDelta =
          (await stats(observed.track, "framesDecoded")) - pausedFrames;
        if (pauseDelta > 2)
          throw Error("Hidden video continued decoding: " + pauseDelta);
        if ((await stats(audioTrack, "packetsReceived")) <= audioBefore)
          throw Error("Hiding video stopped audio");
        document.body.append(observed.el);
        observed.track.attach(observed.el);
        await until(
          async () =>
            (await stats(observed.track, "framesDecoded")) > pausedFrames + 5,
          "video resumed after changing page",
        );
        await rooms[0].localParticipant.unpublishTrack(screenTrack);
        await until(
          () =>
            [
              ...rooms[1].remoteParticipants
                .get("0")
                .videoTrackPublications.values(),
            ].every((p) => p.source !== Track.Source.ScreenShare),
          "screen stopped",
        );
        const restarted = new LocalVideoTrack(camera(0, true));
        await rooms[0].localParticipant.publishTrack(restarted, {
          source: Track.Source.ScreenShare,
        });
        await until(async () => {
          const pub = [
            ...rooms[1].remoteParticipants
              .get("0")
              .videoTrackPublications.values(),
          ].find((p) => p.source === Track.Source.ScreenShare);
          return pub?.track && (await stats(pub.track, "framesDecoded")) >= 5;
        }, "screen restarted");
        for (const room of rooms)
          for (const peer of room.remoteParticipants.values())
            for (const pub of peer.trackPublications.values()) {
              if (!pub.track) continue;
              (await pub.track.getRTCStatsReport())?.forEach((s) => {
                if (s.type === "inbound-rtp") {
                  maxJitter = Math.max(maxJitter, s.jitter || 0);
                  lost += Math.max(0, s.packetsLost || 0);
                  received += s.packetsReceived || 0;
                  samples++;
                }
                if (s.type === "candidate-pair" && s.state === "succeeded")
                  maxRtt = Math.max(maxRtt, s.currentRoundTripTime || 0);
              });
            }
        const extra = new Room();
        rooms.push(extra);
        let rejected = false;
        try {
          await extra.connect(plan.url, plan.tokens[30]);
        } catch {
          rejected = true;
        }
        if (!rejected) throw Error("31st participant was admitted");
        await rooms[29].disconnect();
        await wait(1000);
        await extra.connect(plan.url, plan.tokens[29]);
        await until(
          () => extra.remoteParticipants.size === 29,
          "participant rejoined",
        );
        return {
          participants: 30,
          cameraPublishers: 30,
          audioPairs,
          decodedCameras,
          decodedScreens,
          pcm: true,
          hiddenVideoFrameDelta: pauseDelta,
          audioContinuedWhileVideoHidden: true,
          resumedVideo: true,
          screenRestarted: true,
          rejected31st: rejected,
          rejoined: true,
          rtcSamples: samples,
          maxRttMs: Math.round(maxRtt * 1000),
          maxJitterMs: Math.round(maxJitter * 1000),
          packetLossPercent: received
            ? +((lost / (lost + received)) * 100).toFixed(3)
            : 0,
        };
      } finally {
        timers.forEach(clearInterval);
        sources.forEach((s) => s.stop());
        streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
        await Promise.allSettled(rooms.map((r) => r.disconnect()));
        await audio.close();
      }
    }, plan);
    fs.writeFileSync(
      process.env.VOICE_TEST_RESULT,
      JSON.stringify(result, null, 2),
    );
    console.log(JSON.stringify(result));
  } finally {
    clearTimeout(watchdog);
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
