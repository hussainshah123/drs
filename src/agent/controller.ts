/**
 * Agent controller — the brain that ties the signalling client, WebRTC peers,
 * screen capture, remote input and the device command queue together.
 *
 * Lifecycle per remote session:
 *   1. Operator's ParticipantJoin arrives → record their grant (permissions) and
 *      the session's control mode.
 *   2. (Attended or when required) ConsentRequest arrives → prompt the end user
 *      (or auto-accept per settings) → ConsentResponse.
 *   3. Operator sends a SessionOffer → the agent acquires the screen capture,
 *      attaches the track, answers, and trickles ICE.
 *   4. The operator's "control" data channel carries input events; the agent
 *      injects them through the AccessibilityService only when the participant
 *      holds control_input.
 *   5. ParticipantLeave / SessionEnded → tear down the peer; release the screen
 *      when the last viewer is gone.
 *
 * UI observes state via subscribe(); it never talks to the gateway directly.
 */
import { DeviceEventEmitter } from 'react-native';
import { Api, ApiError, type ApiMessage } from '../core/api';
import { log } from '../core/log';
import { makeTokenProvider, type DeviceToken } from '../core/token';
import type { AppConfig, Identity } from '../core/storage';
import {
  SignalClient,
  type AgentStateInput,
  type SignalStatus,
  type SignalEvents,
} from '../signal/client';
import {
  CommandAckState,
  CommandStatus,
  ControlMode,
  MessageKind,
  MessageStatus,
  type SignalMsg,
} from '../proto/signal';
import * as Inbox from '../messages/store';
import type { InboxKind, InboxStatus } from '../messages/store';
import { pushNotif } from '../notifications/store';
import { Peer } from '../webrtc/peer';
import { ScreenShare } from '../webrtc/screenShare';
import {
  CameraShare,
  CAMERA_DEVICES,
  normalizeCameraId,
} from '../webrtc/cameraShare';
import { AudioCapture } from '../webrtc/audioCapture';
import { SystemAudio } from '../native/systemAudio';
import { handleControlMessage } from '../webrtc/inputHandler';
import { applyInputEvent, forgetInput } from '../webrtc/sessionInput';
import { AudioModeKind, type SessionMsg } from '../proto/session';
import { RemoteControl } from '../native/remoteControl';
import {
  DeviceManagement,
  type DeviceOwnerStatus,
} from '../native/deviceManagement';
import { DeviceData } from '../native/deviceData';
import { Cap, can } from './capabilities';

/**
 * In-session features this Android agent implements, advertised in every
 * AgentHello (session.proto AgentHello.features). The viewer only enables a
 * feature's controls when it is listed here — "audio" gates the sound controls,
 * "camera" gates the host-camera toggle.
 */
const AGENT_FEATURES = ['audio', 'camera'];

export type PendingConsent = {
  requestId: string;
  sessionId: string;
  participantName: string;
  tenantName: string;
  requestedPermissions: number;
  expiresAt: number;
};

export type ParticipantView = {
  participantId: number;
  name: string;
  permissions: number;
  controlAllowed: boolean;
  connected: boolean;
};

export type ControllerState = {
  signal: SignalStatus;
  deviceId: string;
  screenActive: boolean;
  /** Video is paused for remote viewers while the OS capture remains active. */
  screenPaused: boolean;
  /** The owner has pre-started screen sharing so sessions reuse it. */
  sharing: boolean;
  accessibilityEnabled: boolean;
  /** DPC status: whether the app is a device admin / the Device Owner. */
  deviceAdminActive: boolean;
  deviceOwner: boolean;
  participants: ParticipantView[];
  pendingConsent: PendingConsent | null;
};

type SessionMeta = { controlMode: number };

/** Command kinds (mirror of CommandKind in the proto) the Android agent acts on. */
const CmdKind = {
  REFRESH_INFO: 3,
  REBOOT: 5,
  SHUTDOWN: 7,
  LOCK: 8,
  LOGOFF: 9,
  MDM_WIPE: 17,
  MDM_SELECTIVE_WIPE: 18,
  MDM_LOCK: 23,
  MDM_LOCATE: 24,
} as const;

const MESSAGE_KINDS: Record<number, InboxKind> = {
  [MessageKind.CHAT]: 'chat',
  [MessageKind.BANNER]: 'banner',
  [MessageKind.TRAY]: 'tray',
  [MessageKind.FULLSCREEN]: 'fullscreen',
};

const ACK_STATUS: Record<InboxStatus, number> = {
  delivered: MessageStatus.DELIVERED,
  read: MessageStatus.READ,
  acknowledged: MessageStatus.ACKNOWLEDGED,
  dismissed: MessageStatus.DISMISSED,
};

/**
 * messageText reads the display text from a message's body_json: {"text": …}
 * for chat and plain sends. A template body without text is shown raw, like
 * the desktop agents do.
 */
function messageText(bodyJson: unknown): string {
  let raw = '';
  try {
    const TD = (globalThis as any).TextDecoder;
    raw =
      bodyJson instanceof Uint8Array && TD
        ? new TD().decode(bodyJson)
        : typeof bodyJson === 'string'
        ? bodyJson
        : '';
  } catch {}
  if (!raw) {
    return 'New message';
  }
  try {
    return bodyText(JSON.parse(raw), raw);
  } catch {
    return raw; // plain-text body
  }
}

/** bodyText picks the display text out of a decoded message body. */
function bodyText(body: any, raw = JSON.stringify(body ?? {})): string {
  const text = body?.text ?? body?.body ?? body?.message;
  return typeof text === 'string' && text ? text : raw;
}

const HISTORY_STATUS: Record<ApiMessage['status'], InboxStatus | null> = {
  queued: null,
  expired: null,
  delivered: 'delivered',
  read: 'read',
  acknowledged: 'acknowledged',
  dismissed: 'dismissed',
};

/** historyRow maps a GET /v1/agent/messages row onto the inbox. */
function historyRow(m: ApiMessage): Inbox.HistoryRow {
  // sender_type 'agent' means this device sent it back to the operator.
  const outgoing = m.sender_type === 'agent';
  return {
    id: m.id,
    kind: m.kind,
    sender: outgoing ? 'You' : m.sender_name || 'Support',
    text: bodyText(m.body),
    templateId: m.template_id || undefined,
    receivedAt: Date.parse(m.created_at) || Date.now(),
    expiresAt: m.expires_at ? Date.parse(m.expires_at) : undefined,
    serverStatus: HISTORY_STATUS[m.status],
    expired: m.status === 'expired',
    outgoing,
  };
}

export class AgentController {
  private signal: SignalClient;
  private screen = new ScreenShare();
  private camera = new CameraShare();
  private audio = new AudioCapture();
  // Per-participant media state. audioModeOf tracks the effective AudioMode for
  // each viewer; cameraOpenBy is the set of participants currently viewing the
  // host camera (the capture is shared and stops when the set empties).
  private audioModeOf = new Map<number, number>();
  private cameraOpenBy = new Set<number>();
  private screenHeld = false;
  // True only while the owner explicitly holds sharing on via startSharing()
  // (the Permissions tab's Start/Stop button) — as opposed to screenHeld
  // being set by the auto-answer path below to bridge one session's capture
  // to the next. closePeer() uses this to tell the two apart: it must never
  // drop the owner's explicit hold, but it must drop the automatic one once
  // every viewer of that session is gone (see closePeer).
  private screenHeldByUser = false;
  private streamingWakeLock = false;
  /** Must match AgentService.HEARTBEAT_EVENT (android/.../remote/AgentService.kt). */
  private static readonly HEARTBEAT_TICK_EVENT = 'drs_heartbeat_tick';
  private heartbeatTickSub: {remove: () => void} | null = null;
  private peers = new Map<number, Peer>();
  private perms = new Map<number, number>(); // participantId -> permission bitmask
  private names = new Map<number, string>();
  private connected = new Set<number>();
  private localInputLocks = new Set<number>();
  private localInputLockQueue: Promise<void> = Promise.resolve();
  private sessionOf = new Map<number, string>(); // participantId -> sessionId
  private sessions = new Map<string, SessionMeta>();
  // Participants whose SessionOffer is currently being established (screen
  // capture / MediaProjection prompt pending, peer connection being built).
  // Guards against a retried/duplicate offer for the same participant tearing
  // down and restarting that in-flight work — e.g. the operator's browser
  // times out waiting for an answer (because the device owner hasn't tapped
  // the capture prompt yet) and resends the offer. Without this, the resend
  // used to closePeer() + re-run the whole capture/activity-launch sequence
  // while the first MediaProjection prompt was still on screen, which could
  // show as the capture prompt appearing twice in a row for one connect.
  private connectingPids = new Set<number>();
  // Participants holding one screen-capture reference. closePeer() releases
  // only for these: a viewer that left before its capture was acquired (a
  // Live Screens preview opened and closed quickly) used to release a
  // reference it never took — dropping the held one — and then the late
  // acquire left the capture running with no viewer.
  private capturePids = new Set<number>();
  private state: ControllerState;
  private listeners = new Set<(s: ControllerState) => void>();
  private api: Api;
  private deviceToken: () => Promise<DeviceToken>;
  private cachedToken: DeviceToken | null = null;
  private historyUnsupported = false;

  constructor(
    private config: AppConfig,
    private identity: Identity,
    private agentInfo: AgentStateInput,
    private autoAcceptConsent: boolean,
  ) {
    const api = new Api(config.apiBaseUrl);
    const baseProvider = makeTokenProvider(api, identity);
    this.api = api;
    this.deviceToken = baseProvider;
    // A gateway override in settings wins over the URL the API returns.
    const tokenProvider = async () => {
      const t = await baseProvider();
      return config.gatewayUrlOverride
        ? { ...t, gatewayUrl: config.gatewayUrlOverride }
        : t;
    };

    this.state = {
      signal: 'idle',
      deviceId: identity.deviceId,
      screenActive: false,
      screenPaused: false,
      sharing: false,
      accessibilityEnabled: false,
      deviceAdminActive: false,
      deviceOwner: false,
      participants: [],
      pendingConsent: null,
    };

    const events: SignalEvents = {
      onStatusChange: s => this.patch({ signal: s }),
      onRegistered: (deviceId, invReq) => this.onRegistered(deviceId, invReq),
      onParticipantJoin: j => this.onParticipantJoin(j),
      onParticipantLeave: l => this.onParticipantLeave(l),
      onParticipantRoleChange: c => this.onRoleChange(c),
      onPermissionGrant: g => this.onPermissionGrant(g),
      onSessionOffer: o => void this.onSessionOffer(o),
      onIceCandidate: c => void this.onIceCandidate(c),
      onConsentRequest: r => this.onConsentRequest(r),
      onSessionEnded: e => this.onSessionEnded(e),
      onRekeyRequest: r =>
        log.info('ctrl', `rekey requested: ${r?.reason || ''}`),
      onCommand: c => void this.onCommand(c),
      onCredentialDelivery: d => this.onCredentialDelivery(d),
      onMessage: m => void this.onMessage(m),
      onGatewayError: (code, msg) =>
        log.warn('ctrl', `gateway error ${code}: ${msg}`),
    };

    this.signal = new SignalClient(tokenProvider, agentInfo, events);

    // Rides the same native-driven tick the heartbeat uses (see
    // AgentService.kt / signal/client.ts) instead of a plain JS timer: this
    // device's OEM freezes a plain setInterval once the app is backgrounded
    // or killed from recents during a live session — exactly when a viewer
    // stuck on "temporarily unavailable" after a brief ICE blip most needs a
    // fresh liveness message to recover (see Peer.pingStats).
    this.heartbeatTickSub = DeviceEventEmitter.addListener(
      AgentController.HEARTBEAT_TICK_EVENT,
      () => {
        for (const peer of this.peers.values()) {
          void peer.pingStats();
        }
      },
    );

    // When capture fully stops (last viewer left, or the system ended it), drop
    // the persistent hold so the next session re-establishes it (and, if the OS
    // interrupted it, re-prompts once) instead of silently staying off.
    this.screen.onStopped = () => {
      if (this.screenHeld || this.state.sharing || this.state.screenActive) {
        this.screenHeld = false;
        this.screenHeldByUser = false;
        this.patch({
          sharing: false,
          screenActive: false,
          screenPaused: false,
        });
      }
    };
  }

  // -------------------------------------------------------------------------
  // Public API for the UI
  // -------------------------------------------------------------------------

  start(): void {
    log.info('ctrl', 'starting agent');
    this.signal.start();
    void this.refreshAccessibility();
    void this.refreshDeviceAdmin();
  }

  stop(): void {
    log.info('ctrl', 'stopping agent');
    this.heartbeatTickSub?.remove();
    this.heartbeatTickSub = null;
    this.signal.stop();
    this.teardownAll();
  }

  subscribe(fn: (s: ControllerState) => void): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  getState(): ControllerState {
    return this.state;
  }

  async refreshAccessibility(): Promise<void> {
    const enabled = await RemoteControl.isAccessibilityEnabled();
    this.patch({ accessibilityEnabled: enabled });
  }

  /** Refreshes the DPC status (device admin / Device Owner) into the state. */
  async refreshDeviceAdmin(): Promise<void> {
    const s: DeviceOwnerStatus = await DeviceManagement.getStatus();
    this.patch({
      deviceAdminActive: s.adminActive,
      deviceOwner: s.deviceOwner,
    });
  }

  /** Opens the system "add device admin" screen (dev / non-owner devices). */
  openDeviceAdminSettings(): Promise<void> {
    return DeviceManagement.openDeviceAdminSettings();
  }

  /**
   * startSharing captures the screen now and HOLDS it, so that when an operator
   * connects later the agent reuses this capture instead of prompting again.
   * The owner taps this once (with the app open) and grants the prompt; the
   * MediaProjection foreground service then keeps the capture alive even when the
   * app is backgrounded. Returns null on success or an error message.
   */
  async startSharing(): Promise<string | null> {
    if (this.screenHeld) {
      await this.resumeSharing();
      return null;
    }
    try {
      log.info(
        'ctrl',
        'starting screen sharing (grant the prompt on the device)',
      );
      await this.screen.acquire(this.config.captureFps, this.config.captureResolutionScale); // held reference; not released until stopSharing
      this.screenHeld = true;
      this.screenHeldByUser = true;
      this.patch({
        sharing: true,
        screenActive: this.screen.active,
        screenPaused: this.screen.paused,
      });
      log.info(
        'ctrl',
        'screen sharing active — operators can now view this device',
      );
      return null;
    } catch (e: any) {
      const msg =
        e?.name === 'NotAllowedError'
          ? 'Screen capture was denied. Tap "Start now" on the prompt (keep this app open).'
          : e?.message || String(e);
      log.error('ctrl', `start sharing failed: ${msg}`);
      return msg;
    }
  }

  /** stopSharing releases the held capture (sessions will prompt again). */
  stopSharing(): void {
    if (this.screenHeld) {
      this.screen.release();
      this.screenHeld = false;
      this.screenHeldByUser = false;
      log.info('ctrl', 'screen sharing stopped');
      this.patch({
        sharing: false,
        screenActive: this.screen.active,
        screenPaused: this.screen.paused,
      });
    }
  }

  async pauseSharing(): Promise<void> {
    if (!this.screen.active) {
      return;
    }
    if (!this.screenHeld) {
      await this.screen.acquire(this.config.captureFps, this.config.captureResolutionScale);
      this.screenHeld = true;
      this.screenHeldByUser = true;
    }
    this.screen.setPaused(true);
    await this.setPeersScreenPaused(true);
    this.patch({
      sharing: this.screenHeld,
      screenActive: this.screen.active,
      screenPaused: this.screen.paused,
    });
  }

  async resumeSharing(): Promise<void> {
    this.screen.setPaused(false);
    await this.setPeersScreenPaused(false);
    this.patch({
      sharing: this.screenHeld,
      screenActive: this.screen.active,
      screenPaused: this.screen.paused,
    });
  }

  private async setPeersScreenPaused(paused: boolean): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.peers.values(), peer => peer.setScreenPaused(paused)),
    );
    let firstError: unknown;
    results.forEach(result => {
      if (result.status === 'rejected') {
        log.error(
          'ctrl',
          `could not ${paused ? 'pause' : 'resume'} screen sender: ${
            result.reason?.message || result.reason
          }`,
        );
        firstError ??= result.reason;
      }
    });
    if (firstError) {
      throw firstError;
    }
  }

  /** Ends capture and closes current viewers; a later capture needs OS consent. */
  endScreenCapture(): void {
    for (const pid of Array.from(this.peers.keys())) {
      this.closePeer(pid);
    }
    this.screenHeld = false;
    this.screenHeldByUser = false;
    while (this.screen.active) {
      this.screen.release();
    }
    this.patch({ sharing: false, screenActive: false, screenPaused: false });
    log.info('ctrl', 'screen capture ended by user');
  }

  private setStreamingActive(active: boolean): void {
    if (!DeviceManagement.available() || this.streamingWakeLock === active) {
      return;
    }
    this.streamingWakeLock = active;
    DeviceManagement.setStreamingActive(active)
      .then(ok => {
        if (!ok && active) {
          log.warn(
            'ctrl',
            'could not keep the CPU awake during screen streaming',
          );
        }
      })
      .catch(e => {
        log.error(
          'ctrl',
          `screen streaming power management failed: ${e?.message || e}`,
        );
      });
  }

  respondConsent(granted: boolean): void {
    const c = this.state.pendingConsent;
    if (!c) {
      return;
    }
    this.signal.sendConsentResponse(c.requestId, granted, 0);
    log.info(
      'ctrl',
      `consent ${granted ? 'granted' : 'denied'} for ${c.participantName}`,
    );
    this.patch({ pendingConsent: null });
  }

  // -------------------------------------------------------------------------
  // Signalling handlers
  // -------------------------------------------------------------------------

  private onRegistered(deviceId: string, inventoryRequested: boolean) {
    this.patch({ deviceId });
    void this.flushMessageAcks();
    void this.refreshHistory();
    if (inventoryRequested) {
      this.signal.sendInventoryReport(
        1,
        {
          platform: 'android',
          os_version: this.agentInfo.osVersion,
          hostname: this.agentInfo.hostname,
        },
        [],
        [],
      );
    }
  }

  private onParticipantJoin(j: SignalMsg) {
    const p = j?.participant;
    if (!p) {
      return;
    }
    const pid = Number(p.participant_id);
    this.perms.set(pid, Number(p.permissions) || 0);
    this.names.set(pid, p.display_name || `participant ${pid}`);
    if (j.session_id) {
      this.sessionOf.set(pid, j.session_id);
    }
    const s = j?.session;
    if (s?.session_id) {
      this.sessions.set(s.session_id, {
        controlMode: Number(s.control_mode) || 0,
      });
    }
    log.info(
      'ctrl',
      `participant joined: ${this.names.get(pid)} perms=${this.perms.get(pid)}`,
    );
    this.publishParticipants();
  }

  private onRoleChange(c: SignalMsg) {
    const pid = Number(c.participant_id);
    if (c.permissions !== undefined) {
      this.perms.set(pid, Number(c.permissions) || 0);
      if (!can(this.perms.get(pid) || 0, Cap.CONTROL_INPUT)) {
        this.setParticipantLocalInputLock(pid, false);
      }
    }
    this.publishParticipants();
  }

  private onPermissionGrant(g: SignalMsg) {
    const pid = Number(g.participant_id);
    this.perms.set(pid, Number(g.permissions) || 0);
    if (!can(this.perms.get(pid) || 0, Cap.CONTROL_INPUT)) {
      this.setParticipantLocalInputLock(pid, false);
    }
    log.info('ctrl', `permissions updated for ${pid}: ${this.perms.get(pid)}`);
    this.publishParticipants();
  }

  private onConsentRequest(r: SignalMsg) {
    const p = r?.participant;
    const consent: PendingConsent = {
      requestId: r.request_id,
      sessionId: r.session_id,
      participantName: p?.display_name || 'A technician',
      tenantName: r.tenant_name || '',
      requestedPermissions: Number(r.requested_permissions) || 0,
      expiresAt: Date.now() + (Number(r.timeout_seconds) || 30) * 1000,
    };
    if (this.autoAcceptConsent) {
      log.info('ctrl', `auto-accepting consent for ${consent.participantName}`);
      this.signal.sendConsentResponse(consent.requestId, true, 0);
      return;
    }
    this.patch({ pendingConsent: consent });
  }

  private async onSessionOffer(o: SignalMsg) {
    const pid = Number(o?.from?.participant_id);
    const sessionId = o?.session_id;
    if (!pid || !sessionId) {
      return;
    }
    if (this.connectingPids.has(pid)) {
      // A connect for this participant is already being established (likely
      // the operator resending the offer because the device owner hasn't
      // responded to the capture prompt yet). Ignore the resend instead of
      // tearing down and restarting — that restart is what could show the
      // capture prompt a second time for what is really one connect attempt.
      log.info(
        'ctrl',
        `ignoring duplicate/overlapping session offer from participant ${pid} — a connect is already in progress`,
      );
      return;
    }
    this.connectingPids.add(pid);
    log.info('ctrl', `session offer from participant ${pid}`);

    if (this.screen.active && this.screen.paused) {
      log.info(
        'ctrl',
        'new operator session; resuming the retained screen capture',
      );
      this.screen.setPaused(false);
      await this.setPeersScreenPaused(false);
      this.patch({ screenActive: true, screenPaused: false });
    }

    // A new offer (reconnect / ICE restart) replaces any existing peer.
    this.closePeer(pid);
    this.sessionOf.set(pid, sessionId);
    this.signal.addSession(sessionId);

    const peer = new Peer(
      pid,
      sessionId,
      this.config.iceServers,
      this.config.forceRelay,
      {
        deviceId: this.identity.deviceId,
        agentVersion: this.agentInfo.agentVersion,
        permissions: this.perms.get(pid) || 0,
        // In-session features this agent implements. The viewer enables the
        // camera/audio controls only when they're advertised here; without them
        // it never sends CameraControl/AudioMode.
        features: AGENT_FEATURES,
        secretKey: this.identity.keyPair.secretKey,
      },
      {
        onLocalIce: cand =>
          this.signal.sendIceCandidate(
            sessionId,
            pid,
            cand
              ? {
                  candidate: cand.candidate,
                  sdpMid: cand.sdpMid,
                  sdpMLineIndex: cand.sdpMLineIndex,
                }
              : null,
          ),
        onControlData: data => this.onControlData(pid, data),
        onInput: input => this.onSessionInput(pid, input),
        onControl: control => this.onSessionControl(pid, control),
        onAudioMode: audio => void this.onAudioMode(pid, audio),
        onCameraControl: camera => void this.onCameraControl(pid, camera),
        onConnected: () => this.onPeerConnected(pid),
        onFailed: () => {
          // Was a no-op log before: a failed ICE/DTLS connection never
          // cleaned up this.peers or released the held screen capture
          // reference, so a later reconnect found a stale, closed Peer still
          // registered. Route it through the real teardown path instead —
          // the operator side already retries on its own (schedulePeerReconnect).
          log.warn('ctrl', `peer ${pid} failed`);
          this.closePeer(pid);
        },
      },
    );
    this.peers.set(pid, peer);
    this.setStreamingActive(true);

    try {
      // Screen capture (MediaProjection) needs a resumed Activity. A hidden /
      // background agent has none, so bring MainActivity to the foreground first
      // (a Device Owner may start it from the background) and give it a moment to
      // resume before capturing. Skipped once a capture is already held.
      if (!this.screen.active) {
        await DeviceManagement.launchAgentActivity();
        await new Promise<void>(resolve => setTimeout(() => resolve(), 800));
        // The system's own screen-capture prompt (MediaProjectionManager) is
        // about to appear — Android requires it every session on 14+, and it
        // cannot be skipped by app code. In managed/unattended mode there is
        // no one to tap it, so the accessibility service taps it instead;
        // this is the same "fully managed" intent autoShareScreen already
        // expresses for this app's own consent step, extended to the OS's.
        if (this.config.autoShareScreen) {
          await RemoteControl.armCaptureConsentAutoAccept();
        }
      }
      log.info('ctrl', 'acquiring screen capture for the session');
      if (this.peers.get(pid) !== peer) {
        log.info('ctrl', `participant ${pid} left before screen capture started`);
        return;
      }
      // acquire() takes its reference synchronously, so record it before awaiting:
      // a closePeer() during the await then releases exactly this reference.
      const acquiring = this.screen.acquire(this.config.captureFps, this.config.captureResolutionScale);
      this.capturePids.add(pid);
      const stream = await acquiring;
      if (this.peers.get(pid) !== peer) {
        log.info('ctrl', `participant ${pid} left while screen capture was starting`);
        return;
      }
      // Holds an extra reference so capture survives between this peer
      // disconnecting and the next one connecting, instead of releasing fully
      // the moment the last viewer leaves. This can skip the re-prompt on
      // pre-Android-14 devices. It does NOT on Android 14+: the OS itself
      // enforces a single-use MediaProjection grant there — every new capture
      // session gets a fresh system prompt regardless of anything this app
      // does, by design (a 2023 platform hardening change, not a bug here).
      if (this.config.autoShareScreen && !this.screenHeld) {
        await this.screen.acquire(this.config.captureFps, this.config.captureResolutionScale); // extra retained reference
        this.screenHeld = true;
        log.info(
          'ctrl',
          'holding screen capture for future sessions where the OS allows it',
        );
      }
      this.patch({
        screenActive: this.screen.active,
        screenPaused: this.screen.paused,
        sharing: this.screenHeld,
      });
      // The track is attached inside answer(), after setRemoteDescription. fps
      // also becomes the outbound RTP sender's maxFramerate (peer.ts).
      const answerSdp = await peer.answer(
        o.sdp,
        stream,
        this.screen.paused,
        this.config.captureFps,
        this.config.captureResolutionScale,
      );
      this.signal.sendSessionAnswer(sessionId, pid, answerSdp);
      log.info('ctrl', `answered participant ${pid}`);
    } catch (e: any) {
      if (e?.name === 'NotAllowedError') {
        log.error(
          'ctrl',
          'screen capture denied — keep this app in the foreground and tap "Start now" when the prompt appears',
        );
      } else {
        log.error('ctrl', `failed to answer ${pid}: ${e?.message || e}`);
      }
      this.closePeer(pid);
    } finally {
      this.connectingPids.delete(pid);
    }
  }

  private async onIceCandidate(c: SignalMsg) {
    const pid = Number(c?.from?.participant_id);
    const peer = this.peers.get(pid);
    if (!peer) {
      return;
    }
    if (c.end_of_candidates) {
      return;
    }
    await peer.addRemoteIce(
      c.candidate || '',
      c.sdp_mid || '',
      Number(c.sdp_mline_index) || 0,
    );
  }

  private onControlData(pid: number, data: string) {
    const perm = this.perms.get(pid) || 0;
    const sessionId = this.sessionOf.get(pid);
    const mode = sessionId
      ? this.sessions.get(sessionId)?.controlMode
      : undefined;
    const modeAllowsInput =
      mode === undefined ||
      mode === ControlMode.FULL ||
      mode === ControlMode.INPUT_LOCK ||
      mode === ControlMode.PARALLEL ||
      mode === ControlMode.BACKSTAGE;
    if (!can(perm, Cap.CONTROL_INPUT) || !modeAllowsInput) {
      return; // view-only participant: ignore input
    }
    const peer = this.peers.get(pid);
    void handleControlMessage(data, reply => peer?.sendControl(reply));
  }

  /** onSessionInput applies a decoded drs.session InputEvent, if the participant
   * holds control_input and the mode allows input. */
  private onSessionInput(pid: number, input: SessionMsg) {
    const perm = this.perms.get(pid) || 0;
    const sessionId = this.sessionOf.get(pid);
    const mode = sessionId
      ? this.sessions.get(sessionId)?.controlMode
      : undefined;
    const modeAllowsInput =
      mode === undefined ||
      mode === ControlMode.FULL ||
      mode === ControlMode.INPUT_LOCK ||
      mode === ControlMode.PARALLEL ||
      mode === ControlMode.BACKSTAGE;
    if (!can(perm, Cap.CONTROL_INPUT) || !modeAllowsInput) {
      return; // view-only participant: ignore input
    }
    void applyInputEvent(pid, input);
  }

  /** Applies the in-session physical-input lock only for an authorized controller. */
  private onSessionControl(pid: number, control: SessionMsg) {
    if (control.request_keyframe) {
      // Any verified, connected participant may ask for this — it only
      // refreshes their own decoder, not a control action requiring
      // Cap.CONTROL_INPUT like the rest of this handler.
      void this.peers.get(pid)?.requestKeyframe();
    }
    if (!can(this.perms.get(pid) || 0, Cap.CONTROL_INPUT)) {
      return;
    }
    if (control.lock_workstation) {
      void this.lockDeviceForSession(pid);
    }
    if (Object.prototype.hasOwnProperty.call(control, 'lock_local_input')) {
      this.setParticipantLocalInputLock(pid, Boolean(control.lock_local_input));
    }
    if (control.wake_screen) {
      void this.wakeDeviceForSession(pid);
    }
  }

  // -------------------------------------------------------------------------
  // Audio (AudioMode handshake, feature "audio" / Cap.AUDIO)
  // -------------------------------------------------------------------------

  /**
   * onAudioMode applies the sound mode a viewer requested and replies with the
   * mode now in effect (SILENT if the viewer lacks the audio permission). The
   * media rides the offer's audio transceiver; here we only pick the outbound
   * source (device mic, or system audio) and whether the viewer's mic plays on
   * the device.
   */
  private async onAudioMode(pid: number, audio: SessionMsg): Promise<void> {
    const peer = this.peers.get(pid);
    if (!peer || !peer.hasAudio()) {
      return; // no audio m-line in this offer
    }
    const requested = Number(audio?.mode) || AudioModeKind.SILENT;
    let effective = requested;
    if (
      requested !== AudioModeKind.SILENT &&
      !can(this.perms.get(pid) || 0, Cap.AUDIO)
    ) {
      effective = AudioModeKind.SILENT;
      peer.sendNotice('audio_denied', 'Audio is not permitted for this session.');
    }
    await this.applyAudioMode(peer, effective);
    this.audioModeOf.set(pid, effective);
    this.reconcileMicCapture();
    peer.sendAudioMode(effective);
    log.info('ctrl', `audio mode for ${pid}: requested=${requested} effective=${effective}`);
  }

  private async applyAudioMode(peer: Peer, mode: number): Promise<void> {
    // Inbound (viewer mic → device speaker) for the two talk-back modes.
    peer.setInboundAudioEnabled(
      mode === AudioModeKind.HOST_MIC || mode === AudioModeKind.ALL_MICS,
    );
    // Outbound (device → viewer): the device mic for ALL_MICS, the device's
    // system audio for SPEAKERS/HOST_MIC (falling back to the mic until native
    // system-audio capture is available), nothing for SILENT.
    let track: any = null;
    try {
      if (mode === AudioModeKind.ALL_MICS) {
        track = await this.audio.openMic();
      } else if (
        mode === AudioModeKind.SPEAKERS ||
        mode === AudioModeKind.HOST_MIC
      ) {
        track = await this.acquireDeviceAudioTrack();
      }
    } catch (e: any) {
      log.warn('ctrl', `audio capture failed: ${e?.message || e}`);
      track = null;
    }
    await peer.setOutgoingAudio(track);
  }

  /**
   * acquireDeviceAudioTrack returns the device's system-audio track when the
   * platform supports capturing it (Android AudioPlaybackCapture on the live
   * MediaProjection), else the microphone. The microphone fallback keeps
   * SPEAKERS/HOST_MIC audible on devices/platforms without system-audio capture.
   */
  private async acquireDeviceAudioTrack(): Promise<any> {
    if (await SystemAudio.isSupported()) {
      const track = await SystemAudio.start(this.screen.active);
      if (track) {
        return track;
      }
    }
    return this.audio.openMic();
  }

  /** Stops the shared mic capture once no viewer's effective mode still uses it. */
  private reconcileMicCapture(): void {
    for (const m of this.audioModeOf.values()) {
      if (m && m !== AudioModeKind.SILENT) {
        return;
      }
    }
    this.audio.stopAll();
  }

  // -------------------------------------------------------------------------
  // Host camera (CameraControl/CameraList, feature "camera" / Cap.CAMERA_VIEW)
  // -------------------------------------------------------------------------

  /**
   * onCameraControl opens, switches or closes the host camera for a viewer. One
   * capture is shared across every viewer that has it open; opening or switching
   * re-binds the (possibly new) track to all of them, then every viewer is told
   * the active camera via CameraList.
   */
  private async onCameraControl(pid: number, camera: SessionMsg): Promise<void> {
    const peer = this.peers.get(pid);
    if (!peer) {
      return;
    }
    log.info(
      'ctrl',
      `camera_control from ${pid}: open=${!!camera?.open} device=${camera?.device_id || '(default)'} hasCamera=${peer.hasCamera()}`,
    );
    if (!peer.hasCamera()) {
      return; // no camera m-line in this offer
    }
    // No CameraView capability gate here — the desktop agent
    // (session_host.cpp onCameraControl) gates the camera only on the "camera"
    // feature being supported, and lets the portal decide who sees the button.
    // An agent-side CameraView check wrongly refused operators whose role mask
    // omits that bit (e.g. Local Admin, perms 0x37FFFF).
    if (!camera?.open) {
      await this.closeCameraFor(pid);
      return;
    }
    const id = normalizeCameraId(camera?.device_id);
    try {
      const track = await this.camera.open(id);
      this.cameraOpenBy.add(pid);
      // Re-bind the shared (possibly newly switched) track to every viewer.
      for (const p of this.cameraOpenBy) {
        await this.peers.get(p)?.bindCamera(track);
      }
      this.broadcastCameraList();
      log.info('ctrl', `camera ${id} open for ${pid} (viewers: ${this.cameraOpenBy.size})`);
    } catch (e: any) {
      log.warn('ctrl', `camera open failed: ${e?.message || e}`);
      peer.sendCameraList(CAMERA_DEVICES, this.camera.activeId || '', `Could not open the ${id} camera.`);
      this.reconcileCamera();
    }
  }

  private async closeCameraFor(pid: number): Promise<void> {
    if (this.cameraOpenBy.delete(pid)) {
      await this.peers.get(pid)?.unbindCamera();
    }
    this.reconcileCamera();
    this.broadcastCameraList();
  }

  private reconcileCamera(): void {
    if (this.cameraOpenBy.size === 0) {
      this.camera.stop();
    }
  }

  private broadcastCameraList(error = ''): void {
    const active = this.camera.active ? this.camera.activeId || '' : '';
    for (const peer of this.peers.values()) {
      if (peer.hasCamera()) {
        peer.sendCameraList(CAMERA_DEVICES, active, error);
      }
    }
  }

  private async wakeDeviceForSession(pid: number): Promise<void> {
    try {
      const woke = await RemoteControl.wakeScreen();
      if (!woke) {
        this.peers
          .get(pid)
          ?.sendNotice('wake_screen_failed', 'Could not wake this device. A secure lock must be unlocked on the device.');
      }
    } catch (e: any) {
      log.warn('ctrl', `wake screen failed: ${e?.message || e}`);
    }
  }

  private async lockDeviceForSession(pid: number): Promise<void> {
    if (await this.lockDevice()) {
      return;
    }
    const message =
      'Could not lock this device. Enable device admin or the accessibility service.';
    log.warn('ctrl', 'lock_workstation_failed: Android could not lock the device');
    this.peers.get(pid)?.sendNotice('lock_workstation_failed', message);
  }

  private async lockDevice(): Promise<boolean> {
    try {
      if (await DeviceManagement.lockNow()) {
        return true;
      }
    } catch (e: any) {
      log.warn('ctrl', `DevicePolicyManager lock failed: ${e?.message || e}`);
    }
    try {
      return await RemoteControl.globalAction('GLOBAL_ACTION_LOCK_SCREEN');
    } catch (e: any) {
      log.warn('ctrl', `accessibility screen lock failed: ${e?.message || e}`);
      return false;
    }
  }

  private setParticipantLocalInputLock(
    pid: number,
    locked: boolean,
    reportFailure = true,
  ): void {
    this.localInputLockQueue = this.localInputLockQueue
      .then(async () => {
        const wasLocked = this.localInputLocks.has(pid);
        if (wasLocked === locked) {
          return;
        }
        const wasBlocking = this.localInputLocks.size > 0;
        if (locked) {
          this.localInputLocks.add(pid);
        } else {
          this.localInputLocks.delete(pid);
        }
        const shouldBlock = this.localInputLocks.size > 0;
        if (wasBlocking === shouldBlock) {
          return;
        }
        let applied = false;
        try {
          applied = await RemoteControl.setLocalInputBlocked(shouldBlock);
        } catch (e: any) {
          log.error('ctrl', `native local input update failed: ${e?.message || e}`);
        }
        if (applied) {
          return;
        }

        if (wasLocked) {
          this.localInputLocks.add(pid);
        } else {
          this.localInputLocks.delete(pid);
        }
        const code = locked
          ? 'local_input_block_failed'
          : 'local_input_unblock_failed';
        const message =
          'This mobile device cannot block physical input. The Android system build must grant the agent permission to disable input devices.';
        log.warn('ctrl', `${code}: privileged input-device access is unavailable`);
        if (reportFailure) {
          this.peers.get(pid)?.sendNotice(code, message);
        }
      })
      .catch(e => {
        log.error('ctrl', `local input lock update failed: ${e?.message || e}`);
      });
  }

  private async onPeerConnected(pid: number) {
    this.connected.add(pid);
    this.publishParticipants();
    const peer = this.peers.get(pid);
    const sessionId = this.sessionOf.get(pid);
    // Advertise the host cameras so the viewer can offer the PiP toggle. active_id
    // reflects any camera already streaming to other viewers. Not gated on the
    // CameraView bit (see onCameraControl) — the portal shows the toggle per role.
    if (peer?.hasCamera()) {
      peer.sendCameraList(
        CAMERA_DEVICES,
        this.camera.active ? this.camera.activeId || '' : '',
      );
    }
    if (
      sessionId &&
      this.sessions.get(sessionId)?.controlMode === ControlMode.INPUT_LOCK &&
      can(this.perms.get(pid) || 0, Cap.CONTROL_INPUT)
    ) {
      this.setParticipantLocalInputLock(pid, true);
    }
    if (peer && sessionId) {
      const pair = await peer.selectedPair();
      if (pair) {
        const relay = pair.local === 'relay' || pair.remote === 'relay';
        const name = this.names.get(pid) || `participant ${pid}`;
        log.info(
          'ctrl',
          `screen now streaming to ${name} via ${
            relay ? 'TURN relay' : 'direct P2P'
          } (${pair.local}/${pair.remote})`,
        );
        // Note: TransportReport is a participant→gateway message; the gateway
        // rejects it from agents, so we only log the path here.
      }
      // Confirm the agent is actually encoding + sending screen frames.
      void peer.logSenderStats();
    }
  }

  private onParticipantLeave(l: SignalMsg) {
    const pid = Number(l.participant_id);
    log.info('ctrl', `participant ${pid} left (${l.reason})`);
    this.closePeer(pid);
    this.perms.delete(pid);
    this.names.delete(pid);
    this.sessionOf.delete(pid);
    this.publishParticipants();
  }

  private onSessionEnded(e: SignalMsg) {
    const sessionId = e?.session_id;
    log.info('ctrl', `session ${sessionId} ended: ${e?.reason || ''}`);
    for (const [pid, sid] of Array.from(this.sessionOf.entries())) {
      if (sid === sessionId) {
        this.closePeer(pid);
        this.perms.delete(pid);
        this.names.delete(pid);
        this.sessionOf.delete(pid);
      }
    }
    if (sessionId) {
      this.sessions.delete(sessionId);
      this.signal.removeSession(sessionId);
    }
    this.publishParticipants();
  }

  /**
   * onMessage handles an out-of-session message (docs/gateway.md C6). The
   * gateway redelivers every still-queued message on each connect, so it is
   * deduped on message_id; a redelivery only re-sends the current status.
   */
  private async onMessage(m: SignalMsg) {
    const id = String(m?.message_id ?? '');
    if (!id || id === '0') {
      return;
    }
    await Inbox.loadInbox();
    const kind = MESSAGE_KINDS[Number(m.kind)] || 'chat';
    const sender = m.sender_name ? String(m.sender_name) : 'Support';
    const text = messageText(m.body_json);
    const expiresAt =
      m.expires_at?.seconds !== undefined
        ? Number(m.expires_at.seconds) * 1000
        : undefined;

    const isNew = Inbox.receive({
      id,
      kind,
      sender,
      text,
      templateId: m.template_id || undefined,
      receivedAt: Date.now(),
      expiresAt,
    });
    if (!isNew) {
      log.info('ctrl', `message ${id} redelivered`);
      this.syncMessage(id);
      return;
    }
    log.info('ctrl', `message ${id} (${kind}) from ${sender}`);
    this.syncMessage(id);

    void DeviceData.notify(sender, text);
    pushNotif({
      id: `msg_${id}`,
      kind: 'message',
      title: kind === 'chat' ? `Message from ${sender}` : sender,
      body: text,
      ts: Date.now(),
    });
  }

  /**
   * updateMessage records what the person at the device did with a message
   * (read, acknowledged, dismissed) and reports it to the operator.
   */
  updateMessage(
    id: string,
    status: 'read' | 'acknowledged' | 'dismissed',
  ): void {
    if (Inbox.advance(id, status)) {
      this.syncMessage(id);
    }
  }

  /** syncMessage sends a message's status if the gateway has not been told it yet. */
  private syncMessage(id: string) {
    const msg = Inbox.getInboxMessage(id);
    if (!msg || msg.synced === msg.status) {
      return;
    }
    if (this.signal.sendMessageAck(Number(id), ACK_STATUS[msg.status])) {
      Inbox.markSynced(id, msg.status);
    }
  }

  /**
   * refreshHistory loads the newest page of this device's message history
   * (GET /v1/agent/messages) so messages sent before this install, or that
   * the device missed, appear in the inbox.
   */
  async refreshHistory(): Promise<void> {
    await this.loadHistory(undefined);
  }

  /** loadOlderHistory loads the next older page, if there is one. */
  async loadOlderHistory(): Promise<void> {
    const { cursor } = Inbox.getHistoryState();
    if (cursor) {
      await this.loadHistory(cursor);
    }
  }

  private async loadHistory(cursor: string | undefined) {
    // An API without GET /v1/agent/messages (older deploy) is asked once per run.
    if (Inbox.getHistoryState().loading || this.historyUnsupported) {
      return;
    }
    Inbox.setHistoryState({ loading: true, error: null });
    try {
      await Inbox.loadInbox();
      const page = await this.api.messages(await this.jwt(), cursor);
      Inbox.mergeHistory(page.data.map(historyRow));
      // A refresh only moves the cursor before the first load; after that the
      // older pages already reached stay reachable.
      const prev = Inbox.getHistoryState().cursor;
      Inbox.setHistoryState({
        loading: false,
        cursor: cursor || prev === undefined ? page.next_cursor : prev,
      });
      // Rows the server still holds as queued need their delivered ack.
      void this.flushMessageAcks();
    } catch (e: any) {
      if (
        e instanceof ApiError &&
        e.status === 404 &&
        e.message === 'no such endpoint'
      ) {
        this.historyUnsupported = true;
        log.warn(
          'ctrl',
          'message history is not available on this server; showing live messages only',
        );
        Inbox.setHistoryState({ loading: false, cursor: null, error: null });
        return;
      }
      log.warn('ctrl', `message history failed: ${e?.message || e}`);
      Inbox.setHistoryState({
        loading: false,
        error: 'Could not load message history',
      });
    }
  }

  /**
   * sendToOperator sends a chat message from this device to its operators over
   * the signalling socket (SignalMessage.message_send) and echoes it into the
   * inbox as an outgoing bubble. The gateway assigns the real id and persists
   * it; the echo is reconciled when history next loads. Throws if the socket is
   * not connected so the UI can surface it.
   */
  async sendToOperator(text: string, to?: string): Promise<void> {
    const body = text.trim();
    if (!body) {
      return;
    }
    if (!this.signal.sendMessage(body)) {
      throw new Error(
        'Not connected — your message will send once you are back online.',
      );
    }
    await Inbox.loadInbox();
    Inbox.addOutgoing({
      kind: 'chat',
      sender: 'You',
      text: body,
      receivedAt: Date.now(),
      to,
    });
  }

  /** jwt returns a device JWT for the agent API, reusing one with time left. */
  private async jwt(): Promise<string> {
    const t = this.cachedToken;
    if (t && t.expiresAt - Date.now() > 120000) {
      return t.token;
    }
    this.cachedToken = await this.deviceToken();
    return this.cachedToken.token;
  }

  /** flushMessageAcks re-sends statuses that changed while the socket was down. */
  private async flushMessageAcks() {
    await Inbox.loadInbox();
    for (const msg of Inbox.unsynced()) {
      this.syncMessage(msg.id);
    }
  }

  private async onCommand(c: SignalMsg) {
    const id = Number(c.command_id);
    const key = c.idempotency_key || '';
    const kind = Number(c.kind);
    log.info('ctrl', `command ${id} kind=${kind}`);
    this.signal.sendCommandAck(id, key, CommandAckState.RUNNING);

    const ok = (output: string) =>
      this.signal.sendCommandResult({
        command_id: id,
        idempotency_key: key,
        status: CommandStatus.SUCCEEDED,
        output,
      });
    const fail = (detail: string) =>
      this.signal.sendCommandResult({
        command_id: id,
        idempotency_key: key,
        status: CommandStatus.FAILED,
        error_detail: detail,
      });

    try {
      switch (kind) {
        case CmdKind.LOCK:
        case CmdKind.MDM_LOCK: {
          const locked = await this.lockDevice();
          locked
            ? ok('screen locked')
            : fail(
                'cannot lock: enable device admin or the accessibility service',
              );
          return;
        }
        case CmdKind.REBOOT: {
          await DeviceManagement.reboot();
          ok('reboot initiated');
          return;
        }
        case CmdKind.MDM_WIPE: {
          const external = this.parseBool(c.payload_json, 'external');
          await DeviceManagement.wipeDevice(external);
          ok('device wipe initiated');
          return;
        }
        case CmdKind.REFRESH_INFO: {
          await this.refreshDeviceAdmin();
          this.signal.sendInventoryReport(
            1,
            {
              platform: 'android',
              os_version: this.agentInfo.osVersion,
              hostname: this.agentInfo.hostname,
            },
            [],
            [],
          );
          ok('inventory refreshed');
          return;
        }
        // Not applicable on Android (no user session logoff / power-off / work
        // profile to selectively wipe; locate needs location services not wired).
        case CmdKind.SHUTDOWN:
        case CmdKind.LOGOFF:
        case CmdKind.MDM_SELECTIVE_WIPE:
        case CmdKind.MDM_LOCATE:
          fail(`command kind ${kind} not applicable on android agent`);
          return;
        default:
          fail(`command kind ${kind} not supported on android agent`);
          return;
      }
    } catch (e: any) {
      fail(e?.message || String(e));
    }
  }

  /** parseBool reads a boolean field from a protobuf `bytes` payload_json blob. */
  private parseBool(payloadJson: unknown, field: string): boolean {
    try {
      if (!payloadJson) {
        return false;
      }
      // TextDecoder is installed as a global by src/polyfills (Hermes lacks it).
      const TD = (globalThis as any).TextDecoder;
      const text =
        payloadJson instanceof Uint8Array && TD
          ? new TD().decode(payloadJson)
          : String(payloadJson);
      const obj = JSON.parse(text);
      return obj?.[field] === true;
    } catch {
      return false;
    }
  }

  /**
   * Credential delivery (logon/UAC/run-as) is a Windows concept: Android has no
   * equivalent injection target for a sealed OS credential, so the agent acks the
   * delivery as not performed with a clear reason rather than leaving the
   * operator waiting. (The sealed blob is never unsealed here.)
   */
  private onCredentialDelivery(d: SignalMsg) {
    const deliveryId = d?.delivery_id || '';
    log.info(
      'ctrl',
      `credential delivery ${deliveryId} — not applicable on android`,
    );
    this.signal.sendCredentialDeliveryAck(
      deliveryId,
      false,
      'credential injection not applicable on android',
    );
  }

  // -------------------------------------------------------------------------
  // Teardown + state publishing
  // -------------------------------------------------------------------------

  private closePeer(pid: number) {
    this.setParticipantLocalInputLock(pid, false, false);
    const peer = this.peers.get(pid);
    if (peer) {
      peer.close();
      this.peers.delete(pid);
      this.setStreamingActive(this.peers.size > 0);
    }
    if (this.capturePids.delete(pid)) {
      this.screen.release();
    }
    // The auto-answer path (see the autoShareScreen branch above) takes one
    // extra reference per session so a same-session reconnect can reuse the
    // capture without re-prompting — on Android 14+ the OS forces a fresh
    // prompt per session regardless, so that reference ends up never
    // released and the system's screen-recording indicator stays up forever
    // with nobody watching. Drop it once this session's last viewer is gone,
    // unless the owner explicitly holds sharing on (startSharing/pauseSharing).
    if (this.peers.size === 0 && this.screenHeld && !this.screenHeldByUser) {
      this.screen.release();
      this.screenHeld = false;
      this.patch({ sharing: false, screenActive: this.screen.active, screenPaused: this.screen.paused });
    }
    this.connected.delete(pid);
    forgetInput(pid);
    // Drop this participant's audio/camera usage and stop the shared captures
    // once no one is left using them.
    this.audioModeOf.delete(pid);
    this.reconcileMicCapture();
    if (this.cameraOpenBy.delete(pid)) {
      this.reconcileCamera();
      this.broadcastCameraList();
    }
    this.patch({
      screenActive: this.screen.active,
      screenPaused: this.screen.paused,
    });
  }

  private teardownAll() {
    for (const pid of Array.from(this.localInputLocks)) {
      this.setParticipantLocalInputLock(pid, false, false);
    }
    for (const peer of this.peers.values()) {
      peer.close();
    }
    this.peers.clear();
    this.capturePids.clear(); // the loop below releases every reference
    this.audioModeOf.clear();
    this.cameraOpenBy.clear();
    this.camera.stop();
    this.audio.stopAll();
    this.connected.clear();
    this.perms.clear();
    this.names.clear();
    this.sessionOf.clear();
    this.sessions.clear();
    this.setStreamingActive(false);
    // Fully release the screen, including any held sharing reference.
    this.screenHeld = false;
    this.screenHeldByUser = false;
    while (this.screen.active) {
      this.screen.release();
    }
    this.patch({
      screenActive: false,
      screenPaused: false,
      sharing: false,
      participants: [],
    });
  }

  private publishParticipants() {
    const participants: ParticipantView[] = [];
    for (const [pid, name] of this.names.entries()) {
      const perm = this.perms.get(pid) || 0;
      participants.push({
        participantId: pid,
        name,
        permissions: perm,
        controlAllowed: can(perm, Cap.CONTROL_INPUT),
        connected: this.connected.has(pid),
      });
    }
    this.patch({ participants });
  }

  private patch(p: Partial<ControllerState>) {
    this.state = { ...this.state, ...p };
    this.listeners.forEach(l => l(this.state));
  }
}
