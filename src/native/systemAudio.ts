/**
 * Bridge to native capture of the device's SYSTEM audio — what is playing out
 * of the speakers — for the SPEAKERS / HOST_MIC audio modes (docs
 * session-protocol §2.4). On Android this is AudioPlaybackCapture bound to the
 * same MediaProjection the screen capture already holds (API 29+); iOS has no
 * equivalent outside a ReplayKit broadcast extension, so it reports unsupported
 * and the caller falls back to the microphone.
 *
 * The native module must expose the captured audio as a react-native-webrtc
 * MediaStreamTrack (shared with the WebRTC PeerConnectionFactory). Until that
 * native track plumbing is present, isSupported() resolves false and callers
 * fall back to mic capture — no behaviour regresses.
 */
import { NativeModules } from 'react-native';

type SystemAudioNative = {
  /** Whether this device/OS can capture system audio at all. */
  isSupported(): Promise<boolean>;
  /**
   * Starts capture and returns the id of a react-native-webrtc audio track, or
   * null if it could not start. requiresProjection is true when a live
   * MediaProjection (screen capture) is needed and present.
   */
  start(requiresProjection: boolean): Promise<string | null>;
  stop(): Promise<void>;
};

const Native = (NativeModules.SystemAudioModule ||
  null) as SystemAudioNative | null;

export const SystemAudio = {
  available(): boolean {
    return Native != null;
  },
  async isSupported(): Promise<boolean> {
    if (!Native) {
      return false;
    }
    try {
      return await Native.isSupported();
    } catch {
      return false;
    }
  },
  /**
   * Resolves to the captured system-audio MediaStreamTrack, or null when
   * capture is unavailable (the caller then uses the microphone). Returns null
   * for now whenever the native module is absent.
   */
  async start(_projectionActive: boolean): Promise<any | null> {
    // The native side must return a track wired into react-native-webrtc's
    // factory; until then there is nothing to hand back.
    return null;
  },
  stop(): Promise<void> {
    return Native ? Native.stop() : Promise.resolve();
  },
};
