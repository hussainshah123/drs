/**
 * Host-camera capture source.
 *
 * Unlike the screen (MediaProjection), the device camera is a plain
 * getUserMedia capture, so it works the same on Android and iOS and needs no
 * foreground service of its own. The agent exposes two logical cameras —
 * "front" and "back" — mapped to getUserMedia's facingMode, since a phone's
 * physical camera ids aren't meaningful to the operator. One capture runs at a
 * time; it is shared across every viewer that has the camera open (the desktop
 * agent likewise streams one camera to all live viewers).
 */
import {
  mediaDevices,
  type MediaStream,
  type MediaStreamTrack,
} from 'react-native-webrtc';
import { log } from '../core/log';

export type CameraId = 'front' | 'back';

export const CAMERA_DEVICES: { id: CameraId; name: string }[] = [
  { id: 'front', name: 'Front camera' },
  { id: 'back', name: 'Back camera' },
];

/** Normalizes any viewer-sent id to one of our two logical cameras. */
export function normalizeCameraId(id?: string): CameraId {
  const v = (id || '').toLowerCase();
  if (v === 'back' || v === 'rear' || v === 'environment') {
    return 'back';
  }
  return 'front';
}

export class CameraShare {
  private stream: MediaStream | null = null;
  private current: CameraId | null = null;
  private starting: Promise<MediaStreamTrack> | null = null;

  get activeId(): CameraId | null {
    return this.current;
  }

  get active(): boolean {
    return this.stream != null;
  }

  /**
   * open starts (or switches to) the requested camera and returns its live
   * video track. Switching re-acquires rather than using track._switchCamera(),
   * so the reported facing is always correct and a device that only exposes one
   * camera fails cleanly instead of silently keeping the old one.
   */
  async open(id: CameraId): Promise<MediaStreamTrack> {
    if (this.stream && this.current === id) {
      const t = this.stream.getVideoTracks()[0];
      if (t) {
        return t;
      }
    }
    if (this.starting) {
      await this.starting.catch(() => undefined);
    }
    this.starting = this.begin(id);
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async begin(id: CameraId): Promise<MediaStreamTrack> {
    // Replace any running capture (a switch, or a stale stream).
    this.stop();
    const facingMode = id === 'back' ? 'environment' : 'user';
    log.info('camera', `opening ${id} camera (facingMode=${facingMode})`);
    const stream = (await (mediaDevices as any).getUserMedia({
      audio: false,
      video: {
        facingMode,
        // Keep the camera light on CPU/bandwidth; the desktop agent caps its
        // webcam at ~640x360/24fps for the same reason.
        width: { ideal: 640 },
        height: { ideal: 360 },
        frameRate: { ideal: 24, max: 30 },
      },
    })) as MediaStream;
    const track = stream.getVideoTracks()[0];
    if (!track) {
      try {
        stream.getTracks().forEach((t: MediaStreamTrack) => t.stop());
      } catch {}
      throw new Error('camera produced no video track');
    }
    this.stream = stream;
    this.current = id;
    const s = (track as any).getSettings?.() || {};
    log.info(
      'camera',
      `camera ${id} started: ${s.width || '?'}x${s.height || '?'} fps=${
        s.frameRate || '?'
      }`,
    );
    return track;
  }

  /** stop fully releases the camera (stop() then native release(), like screen). */
  stop(): void {
    if (!this.stream) {
      this.current = null;
      return;
    }
    this.stream.getTracks().forEach((t: MediaStreamTrack) => {
      try {
        t.stop();
      } catch {}
      try {
        (t as any).release?.();
      } catch {}
    });
    this.stream = null;
    this.current = null;
    log.info('camera', 'camera stopped');
  }
}
