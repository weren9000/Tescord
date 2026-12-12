import { mediaStreamForTrack } from '../../shared/livekit-media-stream';
import { prepareAdaptiveVideo } from '../../shared/adaptive-video';
import { CallReactions, publishCallReaction } from '../../shared/call-reactions';
import { observeCall } from './call-telemetry';
import {
  ConferenceAudioOutput,
  ParticipantAudioOutput,
} from '../../shared/participant-audio-output';
import { authenticatedWebSocket } from './authenticated-websocket';
import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import type {
  DisconnectReason,
  LocalAudioTrack,
  LocalVideoTrack,
  Participant,
  RemoteParticipant,
  RemoteAudioTrack,
  RemoteTrack,
  RemoteTrackPublication,
  RemoteVideoTrack,
  Room,
  RoomEventCallbacks,
  Track,
} from 'livekit-client';
import { firstValueFrom } from 'rxjs';

import { SFU_BASE_URL, voiceRtcConfig, WS_BASE_URL } from '../api/api-base';
import { WorkspaceApiService } from '../api/workspace-api.service';
import { CurrentUserResponse, VoiceSfuTokenResponse } from '../models/workspace.models';
import {
  isIphoneLikeBrowser,
  prepareInlineMediaElement,
  requestCameraStream,
} from '../../shared/media-device.utils';

export interface VoiceParticipant {
  id: string;
  user_id: string;
  nick: string;
  avatar_updated_at: string | null;
  muted: boolean;
  owner_muted: boolean;
  speaking: boolean;
  is_self: boolean;
}

export interface VoiceDeviceOption {
  deviceId: string;
  label: string;
}

export interface VoiceSettings {
  inputDeviceId: string | null;
  outputDeviceId: string | null;
  sensitivity: number;
  microphoneGain: number;
  masterVolume: number;
  participantVolumes: Record<string, number>;
  participantRestoreVolumes: Record<string, number>;
}

type VoiceConnectionState = 'idle' | 'connecting' | 'connected' | 'error';
type ReconnectMode = 'socket' | 'full';
type VoiceVideoSource = 'camera' | 'screen-share';

interface RoomStateMessage {
  type: 'room_state';
  self_id: string;
  self_participant: RemoteVoiceParticipant;
  participants: RemoteVoiceParticipant[];
}

interface PeerJoinedMessage {
  type: 'peer_joined';
  participant: RemoteVoiceParticipant;
}

interface PeerLeftMessage {
  type: 'peer_left';
  participant_id: string;
}

interface MuteStateMessage {
  type: 'mute_state';
  participant_id: string;
  muted: boolean;
}

interface OwnerMuteStateMessage {
  type: 'owner_mute_state';
  participant_id: string;
  owner_muted: boolean;
}

interface ErrorMessage {
  type: 'error';
  detail: string;
}

interface RemoteVoiceParticipant {
  id: string;
  user_id: string;
  nick: string;
  avatar_updated_at: string | null;
  muted: boolean;
  owner_muted: boolean;
}

interface LocalAudioPipeline {
  source: MediaStreamAudioSourceNode;
  gainNode: GainNode;
  destination: MediaStreamAudioDestinationNode;
}

interface RemoteAudioOutput {
  playback?: ParticipantAudioOutput;
  audioElement: HTMLAudioElement;
  inputStream: MediaStream | null;
}

interface VoiceJoinContext {
  channelId: string;
  token: string;
  currentUser: CurrentUserResponse;
}

type IncomingVoiceMessage =
  | RoomStateMessage
  | PeerJoinedMessage
  | PeerLeftMessage
  | MuteStateMessage
  | OwnerMuteStateMessage
  | ErrorMessage
  | { type: 'pong' };

const SETTINGS_STORAGE_KEY = 'tescord.voice.settings';
const VOICE_SOCKET_PING_INTERVAL_MS = 20000;
const VOICE_RECONNECT_BASE_MS = 1000;
const VOICE_RECONNECT_MAX_MS = 10000;
const MIN_MICROPHONE_GAIN_PERCENT = 10;
const MIN_OUTPUT_VOLUME_PERCENT = 0;
const MIN_PARTICIPANT_VOLUME_PERCENT = 0;
const MAX_MICROPHONE_GAIN_PERCENT = 200;
const MAX_OUTPUT_VOLUME_PERCENT = 100;
const OWNER_MUTED_NOTICE = 'Микрофон заблокирован владельцем канала';
const CONTROL_RECONNECT_NOTICE = 'Связь с голосовой комнатой просела, переподключаемся';
const MEDIA_RECONNECT_NOTICE = 'Связь с медиасервером просела, переподключаемся';
const RECONNECT_RETRY_NOTICE = 'Не удалось быстро восстановить голос, пробуем ещё раз';
const AUDIO_UNLOCK_NOTICE =
  'Нажмите в любом месте страницы, если браузер не начал воспроизводить голоса автоматически.';

const MICROPHONE_SILENCE_NOTICE =
  'Микрофон подключён, но браузер получает тишину. Проверьте выбранный микрофон и входную громкость Windows.';

const TRANSIENT_NOTICES = new Set<string>([
  OWNER_MUTED_NOTICE,
  CONTROL_RECONNECT_NOTICE,
  MEDIA_RECONNECT_NOTICE,
  RECONNECT_RETRY_NOTICE,
  AUDIO_UNLOCK_NOTICE,
  MICROPHONE_SILENCE_NOTICE,
]);

const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  inputDeviceId: null,
  outputDeviceId: null,
  sensitivity: 58,
  microphoneGain: 100,
  masterVolume: 100,
  participantVolumes: {},
  participantRestoreVolumes: {},
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function loadVoiceSettings(): VoiceSettings {
  if (typeof localStorage === 'undefined') {
    return DEFAULT_VOICE_SETTINGS;
  }

  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_VOICE_SETTINGS;
    }

    const parsed = JSON.parse(raw) as Partial<VoiceSettings>;
    const participantVolumes = Object.entries(parsed.participantVolumes ?? {}).reduce<
      Record<string, number>
    >((accumulator, [userId, volume]) => {
      accumulator[userId] = clamp(
        typeof volume === 'number' ? volume : DEFAULT_VOICE_SETTINGS.masterVolume,
        MIN_PARTICIPANT_VOLUME_PERCENT,
        MAX_OUTPUT_VOLUME_PERCENT,
      );
      return accumulator;
    }, {});

    return {
      inputDeviceId: parsed.inputDeviceId ?? null,
      outputDeviceId: parsed.outputDeviceId ?? null,
      sensitivity: clamp(parsed.sensitivity ?? DEFAULT_VOICE_SETTINGS.sensitivity, 0, 100),
      microphoneGain: clamp(
        parsed.microphoneGain ?? DEFAULT_VOICE_SETTINGS.microphoneGain,
        MIN_MICROPHONE_GAIN_PERCENT,
        MAX_MICROPHONE_GAIN_PERCENT,
      ),
      masterVolume: clamp(
        parsed.masterVolume ?? DEFAULT_VOICE_SETTINGS.masterVolume,
        MIN_OUTPUT_VOLUME_PERCENT,
        MAX_OUTPUT_VOLUME_PERCENT,
      ),
      participantVolumes,
      participantRestoreVolumes: Object.fromEntries(
        Object.entries(parsed.participantRestoreVolumes ?? {}).filter(
          ([, volume]) => Number.isFinite(volume) && volume > 0 && volume <= 100,
        ),
      ),
    };
  } catch {
    return DEFAULT_VOICE_SETTINGS;
  }
}

function saveVoiceSettings(settings: VoiceSettings): void {
  if (typeof localStorage === 'undefined') {
    return;
  }

  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* Storage failure must never interrupt an active audio adjustment. */
  }
}

@Injectable({
  providedIn: 'root',
})
export class VoiceRoomService {
  readonly reactions = new CallReactions();
  async sendReaction(emoji: string): Promise<void> {
    const room = this.room;
    const token = this.lastJoinContext?.token;
    if (room && token)
      await this.reactions.send(emoji, () =>
        publishCallReaction('/voice/rooms/' + room.name + '/reaction', token, emoji),
      );
  }
  readonly encryption = signal<CallEncryption | null>(null);
  private readonly workspaceApi = inject(WorkspaceApiService);

  private audioContext: AudioContext | null = null;
  private controlSocket: WebSocket | null = null;
  private controlSocketPingIntervalId: number | null = null;
  private reconnectTimerId: number | null = null;
  private reconnectAttempt = 0;
  private reconnectMode: ReconnectMode | null = null;
  private sdk!: typeof import('livekit-client');
  private publishingAudio = false;
  private room: Room | null = null;
  private stopTelemetry: (() => void) | null = null;
  private roomEventDisposers: Array<() => void> = [];
  private rawLocalStream: MediaStream | null = null;
  private localStream: MediaStream | null = null;
  private localAudioPipeline: LocalAudioPipeline | null = null;
  private localAudioTrack: LocalAudioTrack | null = null;
  private localVideoStreamInternal: MediaStream | null = null;
  private localVideoTrackMedia: MediaStreamTrack | null = null;
  private localVideoTrack: LocalVideoTrack | null = null;
  private localScreenShareStreamInternal: MediaStream | null = null;
  private localScreenShareTrackMedia: MediaStreamTrack | null = null;
  private localScreenShareTrack: LocalVideoTrack | null = null;
  private selfId: string | null = null;
  private lastJoinContext: VoiceJoinContext | null = null;
  private pendingPlaybackUnlock = new Set<string>();
  private userGestureUnlockHandler: (() => void) | null = null;
  private activeSpeakerUserIds = new Set<string>();
  private readonly participantUserIds = new Map<string, string>();
  private readonly remoteAudioOutputs = new Map<string, RemoteAudioOutput>();
  private audioMixer: ConferenceAudioOutput | null = null;
  private readonly remoteAudioTracks = new Map<string, Map<string, RemoteAudioTrack>>();
  private readonly remoteVideoTracks = new Map<string, RemoteVideoTrack>();
  private readonly remoteVideoStreamsByUserId = new Map<string, MediaStream>();
  private readonly remoteScreenShareTracks = new Map<string, RemoteVideoTrack>();
  private readonly remoteScreenShareStreamsByUserId = new Map<string, MediaStream>();

  readonly state = signal<VoiceConnectionState>('idle');
  readonly error = signal<string | null>(null);
  readonly settingsNotice = signal<string | null>(null);
  readonly reconnecting = computed(
    () =>
      this.state() === 'connecting' &&
      [CONTROL_RECONNECT_NOTICE, MEDIA_RECONNECT_NOTICE, RECONNECT_RETRY_NOTICE].includes(
        this.settingsNotice() ?? '',
      ),
  );
  readonly activeChannelId = signal<string | null>(null);
  readonly participants = signal<VoiceParticipant[]>([]);
  readonly localMuted = signal(false);
  readonly outputMuted = signal(false);

  toggleOutputMuted(): void {
    this.outputMuted.update((value) => !value);
    this.applyAllRemoteVolumes();
  }
  readonly localVideoStream = signal<MediaStream | null>(null);
  readonly localScreenShareStream = signal<MediaStream | null>(null);
  readonly remoteVideoStreams = signal<Record<string, MediaStream | null>>({});
  readonly remoteScreenShareStreams = signal<Record<string, MediaStream | null>>({});
  readonly ownerMuted = computed(
    () => this.getParticipant(this.selfId ?? 'local')?.owner_muted === true,
  );
  readonly settings = signal<VoiceSettings>(loadVoiceSettings());
  readonly devicesLoading = signal(false);
  readonly inputDevices = signal<VoiceDeviceOption[]>([]);
  readonly outputDevices = signal<VoiceDeviceOption[]>([]);
  readonly isConnected = computed(() => this.state() === 'connected');
  readonly cameraSupported = computed(
    () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia,
  );
  readonly cameraEnabled = computed(() => this.localVideoStream() !== null);
  readonly screenShareSupported = computed(
    () =>
      typeof navigator !== 'undefined' &&
      !!navigator.mediaDevices?.getDisplayMedia &&
      !isIphoneLikeBrowser(),
  );
  readonly screenShareEnabled = computed(() => this.localScreenShareStream() !== null);
  readonly outputDeviceSupported = computed(() => {
    if (typeof HTMLMediaElement === 'undefined') {
      return false;
    }

    return 'setSinkId' in HTMLMediaElement.prototype;
  });

  constructor() {
    saveVoiceSettings(this.settings());
    void this.refreshDevices();
  }

  async join(
    channelId: string,
    token: string,
    currentUser: CurrentUserResponse,
    force = false,
  ): Promise<void> {
    if (
      !force &&
      this.activeChannelId() === channelId &&
      (this.state() === 'connecting' || this.state() === 'connected')
    ) {
      return;
    }

    const previousMuted = force && this.activeChannelId() === channelId ? this.localMuted() : false;
    const restoreCamera = force && this.activeChannelId() === channelId && this.cameraEnabled();

    await this.cleanupCurrentSession();

    this.lastJoinContext = {
      channelId,
      token,
      currentUser,
    };
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.reconnectMode = null;
    this.selfId = null;
    this.activeSpeakerUserIds.clear();
    this.state.set('connecting');
    this.error.set(null);
    this.activeChannelId.set(channelId);
    this.localMuted.set(previousMuted);
    this.setConnectingParticipants(currentUser, previousMuted);
    if (this.settingsNotice() === OWNER_MUTED_NOTICE) {
      this.settingsNotice.set(null);
    }

    try {
      this.sdk = await import('livekit-client');
      void this.ensureAudioContext().catch(() => null);
      this.rawLocalStream = await this.openLocalStream();
      this.localStream = await this.createProcessedLocalStream(this.rawLocalStream);
      this.localAudioTrack = this.createLocalAudioTrack(this.localStream);
      if (!this.localAudioTrack) {
        throw new Error('Браузер подключил микрофон, но не отдал аудиодорожку');
      }
      this.applyLocalMuteState();
      await this.refreshDevices();

      const sfuToken = await firstValueFrom(
        this.workspaceApi.createVoiceSfuToken(token, channelId),
      );
      await this.openControlSocket(channelId, token);
      await this.connectRoom(sfuToken);

      if (restoreCamera) {
        await this.startCamera();
      }

      this.clearReconnectNoticeIfReady();
      this.updateOperationalState();
    } catch (error) {
      await this.failSession(
        this.describeError(error, 'Не удалось подключиться к голосовому каналу'),
      );
    }
  }

  leave(): void {
    this.outputMuted.set(false);
    void this.cleanupCurrentSession(true);
    this.state.set('idle');
    this.error.set(null);
    this.activeChannelId.set(null);
    this.participants.set([]);
    this.localMuted.set(false);
    this.remoteVideoStreams.set({});
    this.clearTransientNotice();
  }

  syncCurrentUserProfile(currentUser: CurrentUserResponse): void {
    if (this.lastJoinContext) {
      this.lastJoinContext = {
        ...this.lastJoinContext,
        currentUser,
      };
    }

    this.participants.update((participants) =>
      participants.map((participant) =>
        participant.user_id === currentUser.id
          ? {
              ...participant,
              nick: currentUser.nick,
              avatar_updated_at: currentUser.avatar_updated_at,
            }
          : participant,
      ),
    );
  }

  syncParticipantProfiles(
    participantsSnapshot: Array<Pick<VoiceParticipant, 'user_id' | 'nick' | 'avatar_updated_at'>>,
  ): void {
    if (!participantsSnapshot.length) {
      return;
    }

    const snapshotByUserId = new Map(
      participantsSnapshot.map((participant) => [participant.user_id, participant]),
    );
    this.participants.update((participants) =>
      participants.map((participant) => {
        const snapshot = snapshotByUserId.get(participant.user_id);
        if (!snapshot) {
          return participant;
        }

        return {
          ...participant,
          nick: snapshot.nick,
          avatar_updated_at: snapshot.avatar_updated_at,
        };
      }),
    );
  }

  toggleMute(): void {
    if (!this.localAudioTrack) {
      return;
    }

    if (this.ownerMuted()) {
      this.settingsNotice.set(OWNER_MUTED_NOTICE);
      return;
    }

    const nextMuted = !this.localMuted();
    this.localMuted.set(nextMuted);
    this.applyLocalMuteState();
    this.updateParticipant(this.selfId ?? 'local', {
      muted: nextMuted,
      speaking: nextMuted
        ? false
        : this.activeSpeakerUserIds.has(this.lastJoinContext?.currentUser.id ?? ''),
    });
    this.sendControlMessage({
      type: 'mute_state',
      muted: nextMuted,
    });
  }

  readonly cameraDeviceId = signal<string | null>(null);
  async setCameraDevice(deviceId: string | null): Promise<void> {
    if (!this.localVideoTrack) {
      this.cameraDeviceId.set(deviceId);
      return;
    }
    let stream: MediaStream | null = null;
    try {
      stream = await requestCameraStream(
        deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'user' },
      );
      const track = stream.getVideoTracks()[0];
      const published = this.localVideoTrack;
      if (!published || !track) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const oldStream = this.localVideoStreamInternal;
      if (this.localVideoTrackMedia) this.localVideoTrackMedia.onended = null;
      await published.replaceTrack(track, true);
      this.localVideoTrackMedia = track;
      this.localVideoStreamInternal = stream;
      this.localVideoStream.set(stream);
      this.cameraDeviceId.set(deviceId);
      track.onended = () => {
        if (this.localVideoTrackMedia === track) void this.stopCamera();
      };
      oldStream?.getTracks().forEach((t) => t.stop());
      this.settingsNotice.set(null);
    } catch (error) {
      stream?.getTracks().forEach((t) => t.stop());
      this.settingsNotice.set(this.describeError(error, 'Не удалось переключить камеру'));
    }
  }

  async startCamera(): Promise<void> {
    if (!this.cameraSupported()) {
      this.settingsNotice.set('Браузер не поддерживает доступ к камере');
      return;
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      this.settingsNotice.set('Камера работает только через HTTPS или localhost');
      return;
    }

    if (!this.room || this.room.state !== 'connected' || !this.activeChannelId()) {
      this.settingsNotice.set('Сначала подключитесь к голосовому каналу');
      return;
    }

    if (this.localVideoTrack) {
      return;
    }

    try {
      const stream = await requestCameraStream({
        ...(this.cameraDeviceId() ? { deviceId: { exact: this.cameraDeviceId()! } } : {}),
        width: { ideal: 960, max: 1280 },
        height: { ideal: 540, max: 720 },
        frameRate: { ideal: 20, max: 24 },
        facingMode: 'user',
      });
      const [track] = stream.getVideoTracks();
      if (!track) {
        throw new Error('Не удалось получить видеодорожку камеры');
      }

      const localVideoTrack = new this.sdk.LocalVideoTrack(track, undefined, true);
      await this.room.localParticipant.publishTrack(localVideoTrack, {
        source: this.sdk.Track.Source.Camera,
        simulcast: true,
      });

      track.onended = () => {
        if (this.localVideoTrackMedia?.id === track.id) {
          void this.stopCamera();
        }
      };

      this.localVideoTrackMedia = track;
      this.localVideoTrack = localVideoTrack;
      this.localVideoStreamInternal = stream;
      this.localVideoStream.set(stream);
      this.settingsNotice.set(null);
    } catch (error) {
      this.clearLocalCamera();
      this.settingsNotice.set(this.describeError(error, 'Не удалось включить камеру'));
    }
  }

  async stopCamera(): Promise<void> {
    const room = this.room;
    const localVideoTrack = this.localVideoTrack;
    this.clearLocalCamera();

    if (!room || !localVideoTrack) {
      return;
    }

    await room.localParticipant.unpublishTrack(localVideoTrack, false).catch(() => undefined);
  }

  toggleCamera(): void {
    if (this.cameraEnabled()) {
      void this.stopCamera();
      return;
    }

    void this.startCamera();
  }

  remoteVideoStreamForParticipant(participantId: string): MediaStream | null {
    return this.remoteVideoStreams()[participantId] ?? null;
  }

  remoteScreenShareStreamForParticipant(participantId: string): MediaStream | null {
    return this.remoteScreenShareStreams()[participantId] ?? null;
  }

  async startScreenShare(): Promise<void> {
    if (!this.screenShareSupported()) {
      this.settingsNotice.set('Браузер не поддерживает показ экрана');
      return;
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      this.settingsNotice.set('Показ экрана работает только через HTTPS или localhost');
      return;
    }

    if (!this.room || this.room.state !== 'connected' || !this.activeChannelId()) {
      this.settingsNotice.set('Сначала подключитесь к голосовому каналу');
      return;
    }

    if (this.localScreenShareTrack) {
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: {
            ideal: 15,
            max: 30,
          },
        },
        audio: false,
      });
      const [track] = stream.getVideoTracks();
      if (!track) {
        throw new Error('Не удалось получить видеодорожку экрана');
      }

      const localScreenShareTrack = new this.sdk.LocalVideoTrack(track, undefined, true);
      await this.room.localParticipant.publishTrack(localScreenShareTrack, {
        source: this.sdk.Track.Source.ScreenShare,
      });

      track.onended = () => {
        if (this.localScreenShareTrackMedia?.id === track.id) {
          void this.stopScreenShare();
        }
      };

      this.localScreenShareTrackMedia = track;
      this.localScreenShareTrack = localScreenShareTrack;
      this.localScreenShareStreamInternal = stream;
      this.localScreenShareStream.set(stream);
      this.settingsNotice.set(null);
    } catch (error) {
      this.clearLocalScreenShare();
      this.settingsNotice.set(this.describeError(error, 'Не удалось начать показ экрана'));
    }
  }

  async stopScreenShare(): Promise<void> {
    const room = this.room;
    const localScreenShareTrack = this.localScreenShareTrack;
    this.clearLocalScreenShare();

    if (!room || !localScreenShareTrack) {
      return;
    }

    await room.localParticipant.unpublishTrack(localScreenShareTrack, false).catch(() => undefined);
  }

  toggleScreenShare(): void {
    if (this.screenShareEnabled()) {
      void this.stopScreenShare();
      return;
    }

    void this.startScreenShare();
  }

  async refreshDevices(): Promise<void> {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return;
    }

    this.devicesLoading.set(true);
    this.settingsNotice.set(
      this.settingsNotice() === OWNER_MUTED_NOTICE ? OWNER_MUTED_NOTICE : null,
    );

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs = devices
        .filter((device) => device.kind === 'audioinput')
        .map((device, index) => ({
          deviceId: device.deviceId,
          label: device.label || `Микрофон ${index + 1}`,
        }));
      const outputs = devices
        .filter((device) => device.kind === 'audiooutput')
        .map((device, index) => ({
          deviceId: device.deviceId,
          label: device.label || `Вывод ${index + 1}`,
        }));

      this.inputDevices.set(inputs);
      this.outputDevices.set(outputs);
    } catch {
      this.settingsNotice.set('Не удалось получить список аудиоустройств');
    } finally {
      this.devicesLoading.set(false);
    }
  }

  async updateInputDevice(deviceId: string | null): Promise<void> {
    if (this.inputDeviceChanging) return;
    if (!this.rawLocalStream || !this.localAudioTrack) {
      this.updateSettings({ inputDeviceId: deviceId || null });
      return;
    }
    const previous = this.rawLocalStream;
    const localTrack = this.localAudioTrack;
    const room = this.room;
    this.inputDeviceChanging = true;
    let replacement: MediaStream | null = null;
    try {
      replacement = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        },
      });
      if (this.rawLocalStream !== previous || this.room !== room) return;
      const track = replacement.getAudioTracks()[0];
      if (!track) throw new Error('No microphone track');
      track.enabled = !this.localMuted() && !this.ownerMuted();
      if (this.localAudioPipeline && this.audioContext) {
        const source = this.audioContext.createMediaStreamSource(replacement);
        source.connect(this.localAudioPipeline.gainNode);
        this.localAudioPipeline.source.disconnect();
        this.localAudioPipeline.source = source;
      } else {
        if (localTrack.sender) await localTrack.replaceTrack(track, true);
        else this.localAudioTrack = this.createLocalAudioTrack(replacement);
        if (this.rawLocalStream !== previous || this.room !== room) return;
        this.localStream = replacement;
      }
      this.rawLocalStream = replacement;
      replacement = null;
      this.applyLocalMuteState();
      previous.getTracks().forEach((track) => track.stop());
      this.updateSettings({ inputDeviceId: deviceId || null });
      await this.refreshDevices();
    } catch {
      if (this.rawLocalStream === previous)
        this.settingsNotice.set(
          'Не удалось переключить микрофон. Проверьте устройство и разрешение браузера.',
        );
    } finally {
      replacement?.getTracks().forEach((track) => track.stop());
      this.inputDeviceChanging = false;
    }
  }

  private inputDeviceChanging = false;

  async updateOutputDevice(deviceId: string | null): Promise<void> {
    this.updateSettings({
      outputDeviceId: deviceId || null,
    });
    await this.applyAudioOutputPreferences();
  }

  updateSensitivity(value: number): void {
    this.updateSettings({
      sensitivity: clamp(value, 0, 100),
    });
  }

  updateMicrophoneGain(value: number): void {
    const usedProcessedStream = this.usesProcessedLocalStream();
    this.updateSettings({
      microphoneGain: clamp(value, MIN_MICROPHONE_GAIN_PERCENT, MAX_MICROPHONE_GAIN_PERCENT),
    });
    const shouldUseProcessedStream = this.usesProcessedLocalStream();

    if (usedProcessedStream !== shouldUseProcessedStream) {
      void this.reconnectIfNeeded();
      return;
    }

    this.applyLocalMicrophoneGain();
  }

  updateMasterVolume(value: number): void {
    if (!Number.isFinite(value)) return;
    this.updateSettings({
      masterVolume: clamp(value, MIN_OUTPUT_VOLUME_PERCENT, MAX_OUTPUT_VOLUME_PERCENT),
    });
    this.applyAllRemoteVolumes();
  }

  updateParticipantVolume(userId: string, value: number): void {
    if (!Number.isFinite(value)) return;
    const nextVolume = clamp(value, MIN_PARTICIPANT_VOLUME_PERCENT, MAX_OUTPUT_VOLUME_PERCENT);
    const previousVolume = this.getParticipantVolume(userId);
    const participantVolumes = {
      ...this.settings().participantVolumes,
      [userId]: nextVolume,
    };

    this.updateSettings({
      participantVolumes,
      participantRestoreVolumes: {
        ...this.settings().participantRestoreVolumes,
        [userId]:
          nextVolume > 0
            ? nextVolume
            : previousVolume > 0
              ? previousVolume
              : (this.settings().participantRestoreVolumes[userId] ?? 100),
      },
    });
    this.applyVolumesForUser(userId);
  }

  getParticipantVolume(userId: string): number {
    return clamp(
      this.settings().participantVolumes[userId] ?? 100,
      MIN_PARTICIPANT_VOLUME_PERCENT,
      MAX_OUTPUT_VOLUME_PERCENT,
    );
  }

  toggleParticipantMuted(userId: string): void {
    this.updateParticipantVolume(
      userId,
      this.getParticipantVolume(userId) === 0
        ? (this.settings().participantRestoreVolumes[userId] ?? 100)
        : 0,
    );
  }

  private async reconnectIfNeeded(): Promise<void> {
    if (!this.lastJoinContext) {
      return;
    }

    await this.join(
      this.lastJoinContext.channelId,
      this.lastJoinContext.token,
      this.lastJoinContext.currentUser,
      true,
    );
  }

  private updateSettings(patch: Partial<VoiceSettings>): void {
    const nextSettings: VoiceSettings = {
      ...this.settings(),
      ...patch,
      participantVolumes: patch.participantVolumes ?? this.settings().participantVolumes,
    };
    this.settings.set(nextSettings);
    saveVoiceSettings(nextSettings);
  }

  private setConnectingParticipants(currentUser: CurrentUserResponse, muted: boolean): void {
    this.participantUserIds.clear();
    this.participantUserIds.set('local', currentUser.id);
    this.participants.set([
      {
        id: 'local',
        user_id: currentUser.id,
        nick: currentUser.nick,
        avatar_updated_at: currentUser.avatar_updated_at,
        muted,
        owner_muted: false,
        speaking: false,
        is_self: true,
      },
    ]);
  }

  private async connectRoom(sfuToken: VoiceSfuTokenResponse): Promise<void> {
    const encryption = sfuToken.media_crypto
      ? new CallEncryption(sfuToken.media_crypto, (message) => {
          void this.failSession(message);
        })
      : null;
    this.encryption.set(encryption);
    try {
      await encryption?.initialize();
    } catch (error) {
      encryption?.close();
      throw error;
    }
    if (this.encryption() !== encryption) {
      encryption?.close();
      return;
    }
    const room = new this.sdk.Room({
      ...encryption?.options,
      adaptiveStream: { pixelDensity: 1, pauseVideoInBackground: true },
      dynacast: true,
      disconnectOnPageLeave: false,
      stopLocalTrackOnUnpublish: false,
    });
    this.room = room;
    this.reactions.bind(room);
    await encryption?.attach(room);
    this.stopTelemetry?.();
    this.stopTelemetry = observeCall(room, () => this.lastJoinContext?.token ?? null);
    this.attachRoomListeners(room);

    await room.connect(sfuToken.url || SFU_BASE_URL, sfuToken.token, {
      rtcConfig: voiceRtcConfig(sfuToken.ice_servers),
    });

    await this.publishAudioIfPermitted();

    this.syncSubscribedRemoteTracks(room);
    await this.applyAudioOutputPreferences();
    this.applyAllRemoteVolumes();
    void room
      .startAudio()
      .then(() => {
        void this.retryPendingAudioPlayback();
      })
      .catch(() => {
        this.pendingPlaybackUnlock.add('__room__');
        this.attachUserGestureUnlock();
        this.settingsNotice.set(AUDIO_UNLOCK_NOTICE);
      });

    this.reconnectAttempt = 0;
    if (this.reconnectMode === 'full') {
      this.reconnectMode = null;
    }
    this.updateOperationalState();
  }

  private async publishAudioIfPermitted(): Promise<void> {
    const room = this.room;
    if (
      !room ||
      room.state !== 'connected' ||
      !room.localParticipant.permissions?.canPublish ||
      !this.localAudioTrack ||
      this.ownerMuted() ||
      this.publishingAudio ||
      room.localParticipant.getTrackPublication(this.sdk.Track.Source.Microphone)
    ) {
      return;
    }
    this.publishingAudio = true;
    try {
      await room.localParticipant.publishTrack(this.localAudioTrack, {
        source: this.sdk.Track.Source.Microphone,
      });
      this.applyLocalMuteState();
    } catch {
      this.error.set('Не удалось включить микрофон. Повторите подключение.');
    } finally {
      this.publishingAudio = false;
    }
  }

  private attachRoomListeners(room: Room): void {
    this.attachRoomEvent(room, 'participantPermissionsChanged', (_, participant) => {
      if (participant === room.localParticipant) {
        void this.publishAudioIfPermitted();
      }
    });
    this.attachRoomEvent(room, 'connected', () => {
      this.updateOperationalState();
      this.syncSubscribedRemoteTracks(room);
      this.clearReconnectNoticeIfReady();
    });
    this.attachRoomEvent(room, 'reconnecting', () => {
      this.state.set('connecting');
      this.settingsNotice.set(MEDIA_RECONNECT_NOTICE);
      this.error.set(null);
    });
    this.attachRoomEvent(room, 'signalReconnecting', () => {
      this.state.set('connecting');
      this.settingsNotice.set(MEDIA_RECONNECT_NOTICE);
      this.error.set(null);
    });
    this.attachRoomEvent(room, 'reconnected', () => {
      this.updateOperationalState();
      this.syncSubscribedRemoteTracks(room);
      this.clearReconnectNoticeIfReady();
    });
    this.attachRoomEvent(room, 'disconnected', (reason) => {
      void this.handleRoomDisconnected(reason);
    });
    this.attachRoomEvent(room, 'mediaDevicesChanged', () => {
      void this.refreshDevices();
    });
    this.attachRoomEvent(room, 'localAudioSilenceDetected', (publication) => {
      if (
        publication.source !== this.sdk.Track.Source.Microphone ||
        this.localMuted() ||
        this.ownerMuted()
      ) {
        return;
      }

      this.settingsNotice.set(MICROPHONE_SILENCE_NOTICE);
    });
    this.attachRoomEvent(room, 'trackSubscribed', (track, publication, participant) => {
      prepareAdaptiveVideo(track, publication);
      void this.handleTrackSubscribed(track, publication.source, participant.identity);
    });
    this.attachRoomEvent(room, 'trackPublished', (publication, participant) => {
      this.ensurePublicationSubscribed(publication);
      this.attachSubscribedPublication(publication, participant);
    });
    this.attachRoomEvent(room, 'trackUnsubscribed', (track, publication, participant) => {
      this.handleTrackUnsubscribed(track, publication.source, participant.identity);
    });
    for (const event of ['trackMuted', 'trackUnmuted'] as const) {
      this.attachRoomEvent(room, event, () => {
        this.syncRemoteVideoParticipantMappings();
        this.syncRemoteScreenShareParticipantMappings();
      });
    }
    this.attachRoomEvent(room, 'participantDisconnected', (participant) => {
      this.clearRemoteMediaForUser(participant.identity);
      this.activeSpeakerUserIds.delete(participant.identity);
      this.syncSpeakingParticipants();
    });
    this.attachRoomEvent(room, 'activeSpeakersChanged', (speakers) => {
      this.activeSpeakerUserIds = new Set(speakers.map((speaker) => speaker.identity));
      if (
        this.lastJoinContext &&
        this.activeSpeakerUserIds.has(this.lastJoinContext.currentUser.id)
      ) {
        this.clearMicrophoneSilenceNotice();
      }
      this.syncSpeakingParticipants();
    });
  }

  private syncSubscribedRemoteTracks(room: Room | null = this.room): void {
    if (!room) {
      return;
    }

    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        this.ensurePublicationSubscribed(publication);
        this.attachSubscribedPublication(publication, participant);
      }
    }
  }

  private ensurePublicationSubscribed(publication: RemoteTrackPublication): void {
    if (!publication.isDesired) {
      publication.setSubscribed(true);
    }
  }

  private attachSubscribedPublication(
    publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ): void {
    if (!publication.track || !publication.isSubscribed) {
      return;
    }

    prepareAdaptiveVideo(publication.track, publication);
    void this.handleTrackSubscribed(publication.track, publication.source, participant.identity);
  }

  private attachRoomEvent<T extends keyof RoomEventCallbacks>(
    room: Room,
    event: T,
    handler: RoomEventCallbacks[T],
  ): void {
    room.on(event, handler);
    this.roomEventDisposers.push(() => {
      room.off(event, handler);
    });
  }

  private detachRoomListeners(): void {
    for (const dispose of this.roomEventDisposers) {
      dispose();
    }
    this.roomEventDisposers = [];
  }

  private async handleRoomDisconnected(reason?: DisconnectReason): Promise<void> {
    if (!this.lastJoinContext) {
      return;
    }

    if (reason === this.sdk.DisconnectReason.DUPLICATE_IDENTITY) {
      await this.failSession(
        'Этот аккаунт уже подключён к голосовому каналу в другой вкладке или на другом устройстве',
      );
      return;
    }

    if (reason === this.sdk.DisconnectReason.PARTICIPANT_REMOVED) {
      await this.failSession('Вы были отключены от голосового канала');
      return;
    }

    this.state.set('connecting');
    this.error.set(null);
    this.settingsNotice.set(MEDIA_RECONNECT_NOTICE);
    this.scheduleReconnect('full');
  }

  private async handleTrackSubscribed(
    track: RemoteTrack,
    source: Track.Source | undefined,
    userId: string,
  ): Promise<void> {
    if (track.kind === this.sdk.Track.Kind.Audio) {
      await this.attachRemoteAudio(userId, track as RemoteAudioTrack);
      return;
    }

    if (track.kind === this.sdk.Track.Kind.Video) {
      if (source === this.sdk.Track.Source.ScreenShare) {
        this.attachRemoteScreenShare(userId, track as RemoteVideoTrack);
        return;
      }

      this.attachRemoteVideo(userId, track as RemoteVideoTrack);
    }
  }

  private handleTrackUnsubscribed(
    track: RemoteTrack,
    source: Track.Source | undefined,
    userId: string,
  ): void {
    if (track.kind === this.sdk.Track.Kind.Audio) {
      const tracks = this.remoteAudioTracks.get(userId);
      if (tracks?.get(track.mediaStreamTrack.id) !== track) return;
      tracks.delete(track.mediaStreamTrack.id);
      if (!tracks.size) this.clearRemoteAudioForUser(userId);
      else void this.attachRemoteAudio(userId, tracks.values().next().value!);
      return;
    }

    if (track.kind === this.sdk.Track.Kind.Video) {
      if (source === this.sdk.Track.Source.ScreenShare) {
        this.clearRemoteScreenShareForUser(userId);
        return;
      }

      this.clearRemoteVideoForUser(userId);
    }
  }

  private async openControlSocket(channelId: string, token: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = authenticatedWebSocket(
        `${WS_BASE_URL}/api/voice/channels/${channelId}/ws`,
        token,
      );
      this.controlSocket = socket;

      let opened = false;
      const admissionTimeout = setTimeout(() => {
        reject(new Error('Сервер не подтвердил вход в голосовую комнату'));
        socket.close();
      }, 15000);

      const admitted = () => {
        clearTimeout(admissionTimeout);
        opened = true;
        this.reconnectAttempt = 0;
        if (this.reconnectMode === 'socket') {
          this.reconnectMode = null;
        }
        this.startSocketKeepAlive();
        if (this.localMuted()) {
          this.sendControlMessage({
            type: 'mute_state',
            muted: true,
          });
        }
        this.updateOperationalState();
        resolve();
      };

      socket.onerror = () => {
        clearTimeout(admissionTimeout);
        reject(new Error('Не удалось установить signaling-соединение'));
      };

      socket.onclose = (event) => {
        clearTimeout(admissionTimeout);
        if (this.controlSocket !== socket) {
          return;
        }

        this.stopSocketKeepAlive();
        this.controlSocket = null;
        if (!opened) {
          reject(new Error(this.getControlSocketFailureMessage(event.code)));
          return;
        }

        void this.handleControlSocketClosed(event);
      };

      socket.onmessage = (event) => {
        this.handleControlSocketMessage(event.data);
        if (!opened && JSON.parse(event.data).type === 'room_state') admitted();
      };
    });
  }

  private async handleControlSocketClosed(event: CloseEvent): Promise<void> {
    if (this.isFatalControlSocketCloseCode(event.code)) {
      await this.failSession(this.getControlSocketFailureMessage(event.code));
      return;
    }

    if (!this.lastJoinContext) {
      await this.failSession('Соединение голосового канала прервано');
      return;
    }

    this.error.set(null);
    this.state.set('connecting');
    this.settingsNotice.set(CONTROL_RECONNECT_NOTICE);
    this.scheduleReconnect('socket');
  }

  private handleControlSocketMessage(rawMessage: string): void {
    const message = JSON.parse(rawMessage) as IncomingVoiceMessage;

    if (message.type === 'room_state') {
      this.handleRoomState(message);
      return;
    }

    if (message.type === 'peer_joined') {
      this.upsertParticipant(message.participant);
      return;
    }

    if (message.type === 'peer_left') {
      this.removeParticipant(message.participant_id);
      return;
    }

    if (message.type === 'mute_state') {
      const participant = this.getParticipant(message.participant_id);
      this.updateParticipant(message.participant_id, {
        muted: message.muted,
        speaking: message.muted ? false : this.activeSpeakerUserIds.has(participant?.user_id ?? ''),
      });
      return;
    }

    if (message.type === 'owner_mute_state') {
      this.handleOwnerMuteState(message.participant_id, message.owner_muted);
      return;
    }

    if (message.type === 'error') {
      this.settingsNotice.set(message.detail);
    }
  }

  private handleRoomState(message: RoomStateMessage): void {
    this.selfId = message.self_id;
    this.participantUserIds.clear();

    const nextParticipants = [message.self_participant, ...message.participants].map(
      (participant) => {
        this.participantUserIds.set(participant.id, participant.user_id);
        return this.toVoiceParticipant(participant, participant.id === message.self_id);
      },
    );

    this.participants.set(
      nextParticipants.map((participant) => ({
        ...participant,
        muted: participant.is_self ? this.localMuted() : participant.muted,
        speaking:
          !participant.muted &&
          !participant.owner_muted &&
          this.activeSpeakerUserIds.has(participant.user_id),
      })),
    );

    this.syncRemoteVideoParticipantMappings();
    this.syncRemoteScreenShareParticipantMappings();
    this.applyAllRemoteVolumes();
    if (this.localMuted()) {
      this.sendControlMessage({
        type: 'mute_state',
        muted: true,
      });
    }
    this.applyLocalMuteState();
    this.updateOperationalState();
    this.clearReconnectNoticeIfReady();
  }

  private toVoiceParticipant(
    participant: RemoteVoiceParticipant,
    isSelf: boolean,
  ): VoiceParticipant {
    return {
      ...participant,
      speaking:
        !participant.muted &&
        !participant.owner_muted &&
        this.activeSpeakerUserIds.has(participant.user_id),
      is_self: isSelf,
    };
  }

  private upsertParticipant(participant: RemoteVoiceParticipant): void {
    this.participantUserIds.set(participant.id, participant.user_id);

    this.participants.update((participants) => {
      const existingParticipant = participants.find((entry) => entry.id === participant.id);
      if (existingParticipant) {
        return participants.map((entry) =>
          entry.id === participant.id
            ? {
                ...entry,
                nick: participant.nick,
                avatar_updated_at: participant.avatar_updated_at,
                muted: participant.muted,
                owner_muted: participant.owner_muted,
                speaking:
                  !participant.muted &&
                  !participant.owner_muted &&
                  this.activeSpeakerUserIds.has(participant.user_id),
              }
            : entry,
        );
      }

      return [
        ...participants,
        {
          ...participant,
          speaking:
            !participant.muted &&
            !participant.owner_muted &&
            this.activeSpeakerUserIds.has(participant.user_id),
          is_self: participant.id === this.selfId,
        },
      ];
    });

    this.syncRemoteVideoParticipantMappings();
    this.syncRemoteScreenShareParticipantMappings();
    this.applyVolumesForUser(participant.user_id);
  }

  private updateParticipant(participantId: string, patch: Partial<VoiceParticipant>): void {
    this.participants.update((participants) =>
      participants.map((participant) =>
        participant.id === participantId ? { ...participant, ...patch } : participant,
      ),
    );
  }

  private removeParticipant(participantId: string): void {
    this.participants.update((participants) =>
      participants.filter((participant) => participant.id !== participantId),
    );
    this.participantUserIds.delete(participantId);
    this.syncRemoteVideoParticipantMappings();
    this.syncRemoteScreenShareParticipantMappings();
  }

  private syncSpeakingParticipants(): void {
    this.participants.update((participants) =>
      participants.map((participant) => ({
        ...participant,
        speaking:
          !participant.muted &&
          !participant.owner_muted &&
          this.activeSpeakerUserIds.has(participant.user_id),
      })),
    );
  }

  private sendControlMessage(payload: Record<string, unknown>): void {
    if (!this.controlSocket || this.controlSocket.readyState !== WebSocket.OPEN) {
      return;
    }

    this.controlSocket.send(JSON.stringify(payload));
  }

  private applyLocalMuteState(): void {
    const shouldMute = this.localMuted() || this.ownerMuted();
    if (shouldMute) {
      this.clearMicrophoneSilenceNotice();
    }

    for (const track of this.rawLocalStream?.getAudioTracks() ?? []) {
      track.enabled = !shouldMute;
    }
    for (const track of this.localStream?.getAudioTracks() ?? []) {
      track.enabled = !shouldMute;
    }

    if (!this.localAudioTrack) {
      return;
    }

    if (shouldMute && !this.localAudioTrack.isMuted) {
      void this.localAudioTrack.mute().catch(() => undefined);
      return;
    }

    if (!shouldMute && this.localAudioTrack.isMuted) {
      void this.localAudioTrack.unmute().catch(() => undefined);
    }
  }

  private clearMicrophoneSilenceNotice(): void {
    if (this.settingsNotice() === MICROPHONE_SILENCE_NOTICE) {
      this.settingsNotice.set(null);
    }
  }

  private handleOwnerMuteState(participantId: string, ownerMuted: boolean): void {
    const participant = this.getParticipant(participantId);
    this.updateParticipant(participantId, {
      owner_muted: ownerMuted,
      speaking: ownerMuted ? false : this.activeSpeakerUserIds.has(participant?.user_id ?? ''),
    });

    if (participantId === (this.selfId ?? 'local')) {
      this.applyLocalMuteState();
      void this.publishAudioIfPermitted();
      if (ownerMuted) {
        this.settingsNotice.set(OWNER_MUTED_NOTICE);
      } else if (this.settingsNotice() === OWNER_MUTED_NOTICE) {
        this.settingsNotice.set(null);
      }
    }
  }

  private async attachRemoteAudio(userId: string, track: RemoteAudioTrack): Promise<void> {
    this.ensureAudiblePlaybackSettings(userId);
    let tracks = this.remoteAudioTracks.get(userId);
    if (!tracks) {
      tracks = new Map();
      this.remoteAudioTracks.set(userId, tracks);
    }
    tracks.set(track.mediaStreamTrack.id, track);
    const stream = new MediaStream([...tracks.values()].map((t) => t.mediaStreamTrack));
    const remoteAudioOutput = await this.ensureRemoteAudioOutput(userId, stream);
    await this.applyOutputDevice(remoteAudioOutput.audioElement).catch(() => undefined);
    this.applyVolumeToAudioElement(userId);
    await this.playRemoteAudio(userId, remoteAudioOutput.audioElement).catch(() => undefined);
  }

  private ensureAudiblePlaybackSettings(userId: string): void {
    const settings = this.settings();
    const participantVolume = settings.participantVolumes[userId];
    const patch: Partial<VoiceSettings> = {};

    if (settings.masterVolume < MIN_OUTPUT_VOLUME_PERCENT) {
      patch.masterVolume = DEFAULT_VOICE_SETTINGS.masterVolume;
    }

    if (participantVolume !== undefined && participantVolume < MIN_PARTICIPANT_VOLUME_PERCENT) {
      patch.participantVolumes = {
        ...settings.participantVolumes,
        [userId]: DEFAULT_VOICE_SETTINGS.masterVolume,
      };
    }

    if (Object.keys(patch).length) {
      this.updateSettings(patch);
    }
  }

  private async playRemoteAudio(userId: string, audioElement: HTMLAudioElement): Promise<void> {
    try {
      const playback = this.remoteAudioOutputs.get(userId)?.playback;
      if (playback) await playback.play();
      else await audioElement.play();
      this.pendingPlaybackUnlock.delete(userId);
      this.pendingPlaybackUnlock.delete('__room__');
      if (!this.pendingPlaybackUnlock.size) {
        this.detachUserGestureUnlock();
        if (this.settingsNotice() === AUDIO_UNLOCK_NOTICE) {
          this.settingsNotice.set(null);
        }
      }
    } catch {
      this.pendingPlaybackUnlock.add(userId);
      this.attachUserGestureUnlock();
      this.settingsNotice.set(AUDIO_UNLOCK_NOTICE);
    }
  }

  private async ensureRemoteAudioOutput(
    userId: string,
    stream: MediaStream,
  ): Promise<RemoteAudioOutput> {
    let remoteAudioOutput = this.remoteAudioOutputs.get(userId);
    if (!remoteAudioOutput) {
      if (!this.audioMixer) {
        const element = document.createElement('audio');
        prepareInlineMediaElement(element);
        element.style.display = 'none';
        document.body.appendChild(element);
        this.audioMixer = new ConferenceAudioOutput(element);
      }
      const audioElement = this.audioMixer.element;

      remoteAudioOutput = {
        playback: new ParticipantAudioOutput(audioElement, this.audioMixer),
        audioElement,
        inputStream: null,
      };
      this.remoteAudioOutputs.set(userId, remoteAudioOutput);
    }

    remoteAudioOutput.inputStream = stream;
    remoteAudioOutput.playback!.setStream(stream);
    return remoteAudioOutput;
  }

  private async applyOutputDevice(audioElement: HTMLAudioElement): Promise<void> {
    const outputDeviceId = this.settings().outputDeviceId;
    const sinkCapableElement = audioElement as HTMLAudioElement & {
      setSinkId?: (sinkId: string) => Promise<void>;
    };

    if (!sinkCapableElement.setSinkId) {
      return;
    }

    try {
      await sinkCapableElement.setSinkId(outputDeviceId ?? '');
      if (
        this.settingsNotice() ===
        'Браузер не дал переключить устройство вывода звука, используем вывод по умолчанию'
      ) {
        this.settingsNotice.set(null);
      }
    } catch {
      this.updateSettings({ outputDeviceId: null });
      await sinkCapableElement.setSinkId('').catch(() => undefined);
      this.settingsNotice.set(
        'Браузер не дал переключить устройство вывода звука, используем вывод по умолчанию',
      );
    }
  }

  private async applyAudioOutputPreferences(): Promise<void> {
    for (const element of new Set(
      [...this.remoteAudioOutputs.values()].map((output) => output.audioElement),
    )) {
      await this.applyOutputDevice(element).catch(() => undefined);
    }

    this.applyAllRemoteVolumes();
  }

  private applyAllRemoteVolumes(): void {
    for (const userId of this.remoteAudioOutputs.keys()) {
      this.applyVolumeToAudioElement(userId);
    }
  }

  private applyVolumesForUser(userId: string): void {
    this.applyVolumeToAudioElement(userId);
  }

  private applyVolumeToAudioElement(userId: string): void {
    const remoteAudioOutput = this.remoteAudioOutputs.get(userId);
    if (!remoteAudioOutput) {
      return;
    }

    const effectiveGain = this.getRemoteParticipantGain(userId);
    if (remoteAudioOutput.playback) {
      remoteAudioOutput.playback.setVolume(effectiveGain);
      return;
    }
    remoteAudioOutput.audioElement.muted = effectiveGain === 0;
    remoteAudioOutput.audioElement.volume = clamp(effectiveGain, 0, 1);
  }

  private getRemoteParticipantGain(userId: string): number {
    if (this.outputMuted()) return 0;
    const effectiveGain = this.getParticipantVolume(userId) / 100;
    return clamp(effectiveGain, 0, 1);
  }

  private attachRemoteVideo(userId: string, track: RemoteVideoTrack): void {
    this.attachRemoteVisualTrack(userId, track, 'camera');
  }

  private attachRemoteScreenShare(userId: string, track: RemoteVideoTrack): void {
    this.attachRemoteVisualTrack(userId, track, 'screen-share');
  }

  private attachRemoteVisualTrack(
    userId: string,
    track: RemoteVideoTrack,
    source: VoiceVideoSource,
  ): void {
    this.clearRemoteVisualForUser(userId, source);
    const trackMap =
      source === 'screen-share' ? this.remoteScreenShareTracks : this.remoteVideoTracks;
    const streamMap =
      source === 'screen-share'
        ? this.remoteScreenShareStreamsByUserId
        : this.remoteVideoStreamsByUserId;

    trackMap.set(userId, track);
    streamMap.set(userId, mediaStreamForTrack(track));
    this.syncRemoteVisualParticipantMappings(source);

    track.mediaStreamTrack.onended = () => {
      if (trackMap.get(userId)?.sid === track.sid) {
        this.clearRemoteVisualForUser(userId, source);
      }
    };

    // Network mute can mean adaptive video was paused. Keep the stream and slot;
    // only publication mute/unpublish indicates that the camera was disabled.
  }

  private syncRemoteVideoParticipantMappings(): void {
    this.syncRemoteVisualParticipantMappings('camera');
  }

  private syncRemoteScreenShareParticipantMappings(): void {
    this.syncRemoteVisualParticipantMappings('screen-share');
  }

  private syncRemoteVisualParticipantMappings(source: VoiceVideoSource): void {
    const nextStreams: Record<string, MediaStream | null> = {};
    const streamMap =
      source === 'screen-share'
        ? this.remoteScreenShareStreamsByUserId
        : this.remoteVideoStreamsByUserId;

    for (const [participantId, userId] of this.participantUserIds.entries()) {
      const stream = streamMap.get(userId);
      const tracks =
        source === 'screen-share' ? this.remoteScreenShareTracks : this.remoteVideoTracks;
      if (stream && !tracks.get(userId)?.isMuted) {
        nextStreams[participantId] = stream;
      }
    }

    if (source === 'screen-share') {
      this.remoteScreenShareStreams.set(nextStreams);
      return;
    }

    this.remoteVideoStreams.set(nextStreams);
  }

  private clearRemoteMediaForUser(userId: string): void {
    this.clearRemoteAudioForUser(userId);
    this.clearRemoteVideoForUser(userId);
    this.clearRemoteScreenShareForUser(userId);
  }

  private clearRemoteAudioForUser(userId: string): void {
    this.remoteAudioTracks.delete(userId);
    const remoteAudioOutput = this.remoteAudioOutputs.get(userId);
    if (!remoteAudioOutput) {
      return;
    }

    remoteAudioOutput.playback?.dispose();
    if (remoteAudioOutput.audioElement !== this.audioMixer?.element) {
      remoteAudioOutput.audioElement.srcObject = null;
      remoteAudioOutput.audioElement.remove();
    }
    this.remoteAudioOutputs.delete(userId);
    if (!this.remoteAudioOutputs.size) {
      this.audioMixer?.dispose();
      this.audioMixer = null;
    }
    this.pendingPlaybackUnlock.delete(userId);
    if (!this.pendingPlaybackUnlock.size) {
      this.detachUserGestureUnlock();
    }
  }

  private clearRemoteVideoForUser(userId: string): void {
    this.clearRemoteVisualForUser(userId, 'camera');
  }

  private clearRemoteScreenShareForUser(userId: string): void {
    this.clearRemoteVisualForUser(userId, 'screen-share');
  }

  private clearRemoteVisualForUser(userId: string, source: VoiceVideoSource): void {
    const trackMap =
      source === 'screen-share' ? this.remoteScreenShareTracks : this.remoteVideoTracks;
    const streamMap =
      source === 'screen-share'
        ? this.remoteScreenShareStreamsByUserId
        : this.remoteVideoStreamsByUserId;
    const track = trackMap.get(userId);
    if (track) {
      track.mediaStreamTrack.onended = null;
      track.mediaStreamTrack.onmute = null;
      track.mediaStreamTrack.onunmute = null;
      trackMap.delete(userId);
    }

    streamMap.delete(userId);
    this.syncRemoteVisualParticipantMappings(source);
  }

  private async createProcessedLocalStream(rawLocalStream: MediaStream): Promise<MediaStream> {
    if (!this.usesProcessedLocalStream()) {
      this.disposeLocalAudioPipeline();
      return rawLocalStream;
    }

    const audioContext = await this.ensureAudioContext();
    if (!audioContext) {
      this.disposeLocalAudioPipeline();
      return rawLocalStream;
    }

    this.disposeLocalAudioPipeline();

    const source = audioContext.createMediaStreamSource(rawLocalStream);
    const gainNode = audioContext.createGain();
    const destination = audioContext.createMediaStreamDestination();

    source.connect(gainNode);
    gainNode.connect(destination);

    this.localAudioPipeline = {
      source,
      gainNode,
      destination,
    };
    this.applyLocalMicrophoneGain();

    return destination.stream;
  }

  private createLocalAudioTrack(stream: MediaStream): LocalAudioTrack | null {
    const track = stream.getAudioTracks()[0] ?? null;
    if (!track) {
      return null;
    }

    return new this.sdk.LocalAudioTrack(track, undefined, true);
  }

  private applyLocalMicrophoneGain(): void {
    if (!this.localAudioPipeline || !this.audioContext) {
      return;
    }

    this.localAudioPipeline.gainNode.gain.setValueAtTime(
      this.getMicrophoneGainMultiplier(),
      this.audioContext.currentTime,
    );
  }

  private getMicrophoneGainMultiplier(): number {
    return clamp(this.settings().microphoneGain / 100, 0, 2);
  }

  private usesProcessedLocalStream(): boolean {
    return this.settings().microphoneGain !== 100;
  }

  private async openLocalStream(): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Браузер не поддерживает доступ к микрофону');
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      throw new Error(
        'На телефоне микрофон и голосовой канал работают только через HTTPS или localhost. Откройте Altgramm по защищённому домену.',
      );
    }

    const settings = this.settings();
    const withSelectedDevice: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };

    if (settings.inputDeviceId) {
      withSelectedDevice.deviceId = {
        exact: settings.inputDeviceId,
      };
    }

    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: withSelectedDevice,
      });
    } catch {
      if (settings.inputDeviceId) {
        this.settingsNotice.set(
          'Выбранный микрофон недоступен, подключаемся через устройство по умолчанию',
        );
      }

      return navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    }
  }

  private async cleanupCurrentSession(clearJoinContext = false): Promise<void> {
    this.clearReconnectTimer();
    this.reconnectMode = null;
    this.stopSocketKeepAlive();
    this.teardownControlSocket();
    await this.disconnectRoom();
    this.clearRemoteMedia();
    this.stopLocalStream();
    this.selfId = null;
    this.activeSpeakerUserIds.clear();
    this.participantUserIds.clear();
    this.pendingPlaybackUnlock.clear();
    this.detachUserGestureUnlock();
    this.remoteVideoStreams.set({});
    this.remoteScreenShareStreams.set({});

    if (clearJoinContext) {
      this.lastJoinContext = null;
    }
  }

  private clearRemoteMedia(): void {
    for (const userId of [...this.remoteAudioOutputs.keys()]) {
      this.clearRemoteAudioForUser(userId);
    }

    for (const userId of [...this.remoteVideoTracks.keys()]) {
      this.clearRemoteVideoForUser(userId);
    }

    for (const userId of [...this.remoteScreenShareTracks.keys()]) {
      this.clearRemoteScreenShareForUser(userId);
    }
  }

  private async disconnectRoom(): Promise<void> {
    this.reactions.clear();
    this.encryption()?.close();
    this.encryption.set(null);
    this.stopTelemetry?.();
    this.stopTelemetry = null;
    const room = this.room;
    if (!room) {
      return;
    }

    this.detachRoomListeners();
    this.room = null;
    await room.disconnect(false).catch(() => undefined);
  }

  private teardownControlSocket(): void {
    if (!this.controlSocket) {
      return;
    }

    this.controlSocket.onclose = null;
    this.controlSocket.onerror = null;
    this.controlSocket.onmessage = null;
    this.controlSocket.close();
    this.controlSocket = null;
  }

  private stopLocalStream(): void {
    this.clearLocalCamera();
    this.clearLocalScreenShare();
    for (const track of this.rawLocalStream?.getTracks() ?? []) {
      track.stop();
    }
    if (this.localStream && this.localStream !== this.rawLocalStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
    }

    this.localAudioTrack = null;
    this.disposeLocalAudioPipeline();
    this.rawLocalStream = null;
    this.localStream = null;

    if (this.audioContext) {
      void this.audioContext.close().catch(() => undefined);
      this.audioContext = null;
    }
  }

  private clearLocalCamera(): void {
    if (this.localVideoTrackMedia) {
      this.localVideoTrackMedia.onended = null;
      this.localVideoTrackMedia.stop();
      this.localVideoTrackMedia = null;
    }

    if (this.localVideoStreamInternal) {
      for (const track of this.localVideoStreamInternal.getTracks()) {
        track.stop();
      }
      this.localVideoStreamInternal = null;
    }

    this.localVideoTrack = null;
    this.localVideoStream.set(null);
  }

  private clearLocalScreenShare(): void {
    if (this.localScreenShareTrackMedia) {
      this.localScreenShareTrackMedia.onended = null;
      this.localScreenShareTrackMedia.stop();
      this.localScreenShareTrackMedia = null;
    }

    if (this.localScreenShareStreamInternal) {
      for (const track of this.localScreenShareStreamInternal.getTracks()) {
        track.stop();
      }
      this.localScreenShareStreamInternal = null;
    }

    this.localScreenShareTrack = null;
    this.localScreenShareStream.set(null);
  }

  private disposeLocalAudioPipeline(): void {
    if (!this.localAudioPipeline) {
      return;
    }

    try {
      this.localAudioPipeline.source.disconnect();
    } catch {
      // ignore disconnect errors for already disposed graphs
    }

    try {
      this.localAudioPipeline.gainNode.disconnect();
    } catch {
      // ignore disconnect errors for already disposed graphs
    }

    this.localAudioPipeline = null;
  }

  private async failSession(message: string): Promise<void> {
    await this.cleanupCurrentSession();
    this.state.set('error');
    this.error.set(message);
    this.activeChannelId.set(null);
    this.participants.set([]);
    this.localMuted.set(false);
    this.remoteVideoStreams.set({});
    this.remoteScreenShareStreams.set({});
    this.clearTransientNotice();
  }

  private updateOperationalState(): void {
    if (!this.activeChannelId()) {
      return;
    }

    const roomConnected = this.room?.state === 'connected';
    const socketConnected = this.controlSocket?.readyState === WebSocket.OPEN;

    if (roomConnected && socketConnected) {
      this.state.set('connected');
      this.error.set(null);
      return;
    }

    if (this.state() !== 'error') {
      this.state.set('connecting');
    }
  }

  private clearReconnectNoticeIfReady(): void {
    if (this.room?.state !== 'connected' || this.controlSocket?.readyState !== WebSocket.OPEN) {
      return;
    }

    if (
      this.settingsNotice() === CONTROL_RECONNECT_NOTICE ||
      this.settingsNotice() === MEDIA_RECONNECT_NOTICE ||
      this.settingsNotice() === RECONNECT_RETRY_NOTICE
    ) {
      this.settingsNotice.set(null);
    }
  }

  private clearTransientNotice(): void {
    if (TRANSIENT_NOTICES.has(this.settingsNotice() ?? '')) {
      this.settingsNotice.set(null);
    }
  }

  private startSocketKeepAlive(): void {
    this.stopSocketKeepAlive();

    this.controlSocketPingIntervalId = window.setInterval(() => {
      this.sendControlMessage({
        type: 'ping',
      });
    }, VOICE_SOCKET_PING_INTERVAL_MS);
  }

  private stopSocketKeepAlive(): void {
    if (this.controlSocketPingIntervalId === null) {
      return;
    }

    window.clearInterval(this.controlSocketPingIntervalId);
    this.controlSocketPingIntervalId = null;
  }

  private scheduleReconnect(mode: ReconnectMode): void {
    if (typeof window === 'undefined' || !this.lastJoinContext) {
      return;
    }

    if (this.reconnectTimerId !== null) {
      if (mode === 'full' && this.reconnectMode === 'socket') {
        window.clearTimeout(this.reconnectTimerId);
        this.reconnectTimerId = null;
      } else {
        return;
      }
    }

    const delay = Math.min(
      VOICE_RECONNECT_BASE_MS * 2 ** this.reconnectAttempt,
      VOICE_RECONNECT_MAX_MS,
    );
    this.reconnectAttempt += 1;
    this.reconnectMode = mode;

    this.reconnectTimerId = window.setTimeout(() => {
      this.reconnectTimerId = null;
      if (mode === 'socket') {
        void this.reconnectControlSocket();
        return;
      }

      void this.performFullReconnect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimerId === null) {
      return;
    }

    window.clearTimeout(this.reconnectTimerId);
    this.reconnectTimerId = null;
  }

  private async reconnectControlSocket(): Promise<void> {
    const joinContext = this.lastJoinContext;
    if (!joinContext || this.controlSocket) {
      return;
    }

    try {
      await this.openControlSocket(joinContext.channelId, joinContext.token);
      this.reconnectAttempt = 0;
      this.reconnectMode = null;
      this.clearReconnectNoticeIfReady();
      this.updateOperationalState();
    } catch (error) {
      const message = this.describeError(error, 'Соединение голосового канала прервано');
      if (this.isFatalControlSocketMessage(message)) {
        await this.failSession(message);
        return;
      }

      this.settingsNotice.set(RECONNECT_RETRY_NOTICE);
      this.scheduleReconnect('socket');
    }
  }

  private async performFullReconnect(): Promise<void> {
    const joinContext = this.lastJoinContext;
    if (!joinContext) {
      return;
    }

    this.settingsNotice.set(RECONNECT_RETRY_NOTICE);
    await this.join(joinContext.channelId, joinContext.token, joinContext.currentUser, true);
  }

  private ensureAudioContext(): Promise<AudioContext | null> {
    return (async () => {
      if (typeof window === 'undefined') {
        return null;
      }

      const audioContext = this.audioContext ?? this.createAudioContext();
      if (!audioContext) {
        return null;
      }

      this.audioContext = audioContext;

      if (audioContext.state === 'suspended') {
        try {
          await audioContext.resume();
        } catch {
          return null;
        }
      }

      return audioContext;
    })();
  }

  private createAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') {
      return null;
    }

    const AudioContextCtor =
      window.AudioContext ??
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

    return AudioContextCtor ? new AudioContextCtor() : null;
  }

  private attachUserGestureUnlock(): void {
    if (typeof window === 'undefined' || this.userGestureUnlockHandler) {
      return;
    }

    this.userGestureUnlockHandler = () => {
      void this.retryPendingAudioPlayback();
    };

    window.addEventListener('touchstart', this.userGestureUnlockHandler, { passive: true });
    window.addEventListener('pointerdown', this.userGestureUnlockHandler, { passive: true });
    window.addEventListener('click', this.userGestureUnlockHandler);
  }

  private detachUserGestureUnlock(): void {
    if (typeof window === 'undefined' || !this.userGestureUnlockHandler) {
      return;
    }

    window.removeEventListener('touchstart', this.userGestureUnlockHandler);
    window.removeEventListener('pointerdown', this.userGestureUnlockHandler);
    window.removeEventListener('click', this.userGestureUnlockHandler);
    this.userGestureUnlockHandler = null;
  }

  private async retryPendingAudioPlayback(): Promise<void> {
    await this.ensureAudioContext().catch(() => null);
    await this.room?.startAudio().catch(() => undefined);

    for (const userId of [...this.pendingPlaybackUnlock]) {
      if (userId === '__room__') {
        this.pendingPlaybackUnlock.delete(userId);
        continue;
      }

      const audioElement = this.remoteAudioOutputs.get(userId)?.audioElement;
      if (!audioElement) {
        this.pendingPlaybackUnlock.delete(userId);
        continue;
      }

      try {
        const playback = this.remoteAudioOutputs.get(userId)?.playback;
        if (playback) await playback.play();
        else await audioElement.play();
        this.pendingPlaybackUnlock.delete(userId);
      } catch {
        return;
      }
    }

    if (!this.pendingPlaybackUnlock.size) {
      if (this.settingsNotice() === AUDIO_UNLOCK_NOTICE) {
        this.settingsNotice.set(null);
      }
      this.detachUserGestureUnlock();
    }
  }

  private describeError(error: unknown, fallback: string): string {
    if (error instanceof HttpErrorResponse) {
      const detail = error.error?.detail;
      if (typeof detail === 'string' && detail.trim()) {
        return detail;
      }
      if (detail && typeof detail.message === 'string' && detail.message.trim()) {
        return detail.message;
      }
      if (typeof error.error?.message === 'string' && error.error.message.trim()) {
        return error.error.message;
      }
    }

    if (error instanceof Error && error.message) {
      return error.message;
    }

    return fallback;
  }

  private isFatalControlSocketCloseCode(code: number): boolean {
    return (
      code === 4003 ||
      code === 4401 ||
      code === 4403 ||
      code === 4404 ||
      code === 4409 ||
      code === 4429
    );
  }

  private isFatalControlSocketMessage(message: string): boolean {
    return (
      message === this.getControlSocketFailureMessage(4429) ||
      message === this.getControlSocketFailureMessage(4409) ||
      message === 'Владелец закрыл вам доступ к голосовому каналу' ||
      message === 'Сессия голосового канала истекла, подключитесь заново' ||
      message === 'У вас больше нет доступа к голосовому каналу' ||
      message === 'Голосовой канал больше недоступен'
    );
  }

  private getControlSocketFailureMessage(code: number): string {
    if (code === 4429)
      return 'В голосовой комнате уже 30 участников. Подключитесь, когда освободится место';
    if (code === 4409)
      return 'Вы уже подключены к этой комнате в другой вкладке или на другом устройстве';
    if (code === 4003) {
      return 'Владелец закрыл вам доступ к голосовому каналу';
    }

    if (code === 4401) {
      return 'Сессия голосового канала истекла, подключитесь заново';
    }

    if (code === 4403) {
      return 'У вас больше нет доступа к голосовому каналу';
    }

    if (code === 4404) {
      return 'Голосовой канал больше недоступен';
    }

    return 'Не удалось установить signaling-соединение для голосового канала';
  }

  private getParticipant(participantId: string): VoiceParticipant | undefined {
    return this.participants().find((participant) => participant.id === participantId);
  }
}
import { CallEncryption } from './call-encryption';
