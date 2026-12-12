/* Test-only telemetry. Reports contain counters, never RTP, SDP, keys or invite URLs. */
const os = require('node:os');

const browserArgs = [
  '--autoplay-policy=no-user-gesture-required',
  '--use-fake-ui-for-media-stream',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--mute-audio',
];

function integer(name, fallback, min, max) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < min || value > max)
    throw Error(`${name} must be an integer in ${min}..${max}`);
  return value;
}

function safeError(error) {
  return String(error?.message || error)
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/g, '[url]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]')
    .slice(0, 400);
}

function apiCategory(url) {
  const pathname = new URL(url).pathname;
  if (!pathname.startsWith('/api/')) return null;
  // Only static route names. Never save an arbitrary path segment or query string.
  const category = pathname.split('/')[2];
  return [
    'auth',
    'rooms',
    'calls',
    'media',
    'media-encryption',
    'users',
    'friends',
    'groups',
    'channels',
    'notifications',
    'health',
  ].includes(category)
    ? category
    : 'other';
}

function observeApi(page, index, report) {
  const requests = new WeakMap();
  const buckets = new Map();
  const failed = (request, status) => {
    if (report.cleaningUp) return;
    if (report.transportErrors.length < 100)
      report.transportErrors.push({
        index,
        category: apiCategory(request.url()) || 'asset-or-signaling',
        status,
      });
    report.transportErrorCount++;
  };
  page.on('request', (request) => {
    const category = apiCategory(request.url());
    if (category) requests.set(request, { category, started: performance.now() });
  });
  page.on('response', (response) => {
    const pending = requests.get(response.request());
    if (pending) pending.status = response.status();
    if (response.status() >= 400) failed(response.request(), response.status());
  });
  function finish(request, failure) {
    const pending = requests.get(request);
    if (!pending) return;
    requests.delete(request);
    const bucket = buckets.get(pending.category) || {
      count: 0,
      failed: 0,
      totalMs: 0,
      maxMs: 0,
      histogram: [0, 0, 0, 0, 0, 0],
    };
    const elapsed = performance.now() - pending.started;
    bucket.count++;
    bucket.failed += Number(failure || pending.status >= 400);
    bucket.totalMs += elapsed;
    bucket.maxMs = Math.max(bucket.maxMs, elapsed);
    const bound = [100, 250, 500, 1000, 3000, Infinity].findIndex((limit) => elapsed <= limit);
    bucket.histogram[bound]++;
    buckets.set(pending.category, bucket);
  }
  page.on('requestfinished', (request) => finish(request, false));
  page.on('requestfailed', (request) => {
    failed(request, 'network-failure');
    finish(request, true);
  });
  return () =>
    Object.fromEntries(
      [...buckets].map(([category, value]) => [
        category,
        {
          count: value.count,
          failed: value.failed,
          meanMs: Math.round(value.totalMs / value.count),
          maxMs: Math.round(value.maxMs),
          // Non-overlapping buckets, including failures; bounded memory on long runs.
          durationBuckets: value.histogram,
        },
      ]),
    );
}

function monitorHost(onSample) {
  function cpu() {
    return os.cpus().reduce(
      (sum, item) => ({
        idle: sum.idle + item.times.idle,
        total: sum.total + Object.values(item.times).reduce((a, b) => a + b, 0),
      }),
      { idle: 0, total: 0 },
    );
  }
  let before = cpu();
  const timer = setInterval(() => {
    const after = cpu();
    const elapsed = after.total - before.total;
    onSample({
      at: new Date().toISOString(),
      cpuPercent:
        elapsed > 0 ? Math.round(1000 * (1 - (after.idle - before.idle) / elapsed)) / 10 : null,
      availableMiB: Math.round(os.freemem() / 1048576),
    });
    before = after;
  }, 2000);
  timer.unref();
  return () => clearInterval(timer);
}

async function rendererMetrics(context, page) {
  const session = await context.newCDPSession(page);
  await session.send('Performance.enable');
  let previous;
  return async () => {
    const { metrics } = await session.send('Performance.getMetrics');
    const current = Object.fromEntries(metrics.map((item) => [item.name, item.value]));
    const elapsed = previous ? current.Timestamp - previous.Timestamp : 0;
    const result = {
      heapMiB: Math.round(current.JSHeapUsedSize / 1048576),
      // Renderer main thread only. Not browser/process/host CPU, nor crypto workers.
      mainThreadBusyPercent:
        elapsed > 0
          ? Math.round((1000 * (current.TaskDuration - previous.TaskDuration)) / elapsed) / 10
          : null,
      scriptPercent:
        elapsed > 0
          ? Math.round((1000 * (current.ScriptDuration - previous.ScriptDuration)) / elapsed) / 10
          : null,
    };
    previous = current;
    return result;
  };
}

// Runs inside each test page, after the peer connection recorder was installed.
function installRtcDiagnostics() {
  const previous = new Map();
  window.loadRtcStats = async () => {
    const visibleVideoTracks = new Set(
      [...document.querySelectorAll('video')]
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.right > 0 &&
            rect.top < innerHeight &&
            rect.left < innerWidth
          );
        })
        .flatMap((element) => element.srcObject?.getVideoTracks?.().map((track) => track.id) || []),
    );
    const result = {
      inboundAudio: 0,
      inboundVideo: 0,
      hiddenFramesDecoded: 0,
      decodingVideoTracks: 0,
      packetsReceived: 0,
      packetsLost: 0,
      bytesReceived: 0,
      concealedSamples: 0,
      audioSamples: 0,
      framesDecoded: 0,
      framesDropped: 0,
      freezes: 0,
      decodeSeconds: 0,
      framesEncoded: 0,
      encodeSeconds: 0,
      maxJitterMs: null,
      maxRttMs: null,
      candidateProtocols: [],
      qualityLimitations: {},
      peerStates: {},
      outboundAudioPackets: 0,
      outboundAudioBytes: 0,
      syntheticMicrophones: window.loadSources
        .filter((source) => source.audio)
        .map((source) => ({
          state: source.audio.state,
          seconds: source.audio.currentTime,
          gain: source.gain.gain.value,
          tracks: source.dest.stream.getAudioTracks().map((track) => ({
            enabled: track.enabled,
            muted: track.muted,
            state: track.readyState,
          })),
        })),
      audioContexts: window.loadContexts.map((context) => ({
        state: context.state,
        seconds: context.currentTime,
        sink:
          typeof context.sinkId === 'object' && context.sinkId?.type === 'none'
            ? 'silent-test-sink'
            : 'device',
      })),
    };
    const live = new Set();
    for (const [peerIndex, peer] of window.loadPeers.entries()) {
      result.peerStates[peer.connectionState] = (result.peerStates[peer.connectionState] || 0) + 1;
      if (peer.connectionState === 'closed') continue;
      const stats = await peer.getStats();
      for (const stat of stats.values()) {
        const key = `${peerIndex}/${stat.id}`;
        const old = previous.get(key);
        live.add(key);
        previous.set(key, stat);
        const delta = (field) =>
          old && Number.isFinite(stat[field]) && Number.isFinite(old[field])
            ? Math.max(0, stat[field] - old[field])
            : 0;
        if (stat.type === 'inbound-rtp') {
          if (stat.kind === 'audio') result.inboundAudio++;
          if (stat.kind === 'video') result.inboundVideo++;
          if (stat.kind === 'video' && delta('framesDecoded') > 0) {
            result.decodingVideoTracks++;
            if (!visibleVideoTracks.has(stat.trackIdentifier))
              result.hiddenFramesDecoded += delta('framesDecoded');
          }
          for (const field of [
            'packetsReceived',
            'packetsLost',
            'bytesReceived',
            'concealedSamples',
            'framesDecoded',
            'framesDropped',
          ])
            result[field] += delta(field);
          result.audioSamples += delta('totalSamplesReceived');
          result.freezes += delta('freezeCount');
          result.decodeSeconds += delta('totalDecodeTime');
          if (Number.isFinite(stat.jitter))
            result.maxJitterMs = Math.max(result.maxJitterMs || 0, stat.jitter * 1000);
        }
        if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
          result.framesEncoded += delta('framesEncoded');
          result.encodeSeconds += delta('totalEncodeTime');
          if (stat.qualityLimitationReason)
            result.qualityLimitations[stat.qualityLimitationReason] =
              (result.qualityLimitations[stat.qualityLimitationReason] || 0) + 1;
        }
        if (stat.type === 'outbound-rtp' && stat.kind === 'audio') {
          result.outboundAudioPackets += delta('packetsSent');
          result.outboundAudioBytes += delta('bytesSent');
        }
        if (stat.type === 'transport' && stat.selectedCandidatePairId) {
          const pair = stats.get(stat.selectedCandidatePairId);
          const candidate = pair && stats.get(pair.localCandidateId);
          if (Number.isFinite(pair?.currentRoundTripTime))
            result.maxRttMs = Math.max(result.maxRttMs || 0, pair.currentRoundTripTime * 1000);
          if (candidate?.protocol && !result.candidateProtocols.includes(candidate.protocol))
            result.candidateProtocols.push(candidate.protocol);
        }
      }
    }
    for (const key of previous.keys()) if (!live.has(key)) previous.delete(key);
    const packetCount = result.packetsReceived + result.packetsLost;
    result.lossPercent = packetCount
      ? Math.round((10000 * result.packetsLost) / packetCount) / 100
      : null;
    result.concealedPercent = result.audioSamples
      ? Math.round((10000 * result.concealedSamples) / result.audioSamples) / 100
      : null;
    result.decodeMsPerFrame = result.framesDecoded
      ? Math.round((result.decodeSeconds * 100000) / result.framesDecoded) / 100
      : null;
    result.encodeMsPerFrame = result.framesEncoded
      ? Math.round((result.encodeSeconds * 100000) / result.framesEncoded) / 100
      : null;
    return result;
  };
}

module.exports = {
  browserArgs,
  integer,
  safeError,
  observeApi,
  monitorHost,
  rendererMetrics,
  installRtcDiagnostics,
};
