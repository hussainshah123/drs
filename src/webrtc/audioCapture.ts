/**
 * Audio capture sources for the agent's outbound audio.
 *
 * Two sources feed the single outbound Opus track the viewer offered:
 *   - the device MICROPHONE, via getUserMedia (cross-platform), and
 *   - the device's SYSTEM AUDIO (what's playing out of the speakers), which on
 *     Android is captured with AudioPlaybackCapture tied to the live
 *     MediaProjection and exposed here through the SystemAudio native bridge.
 *
 * The capture is shared across every viewer currently listening (the controller
 * ref-counts open/close per participant); the inbound direction (the viewer's
 * microphone played on the device) is just the received WebRTC audio track and
 * needs nothing here.
 */
import {
  mediaDevices,
  type MediaStream,
  type MediaStreamTrack,
} from 'react-native-webrtc';
import { log } from '../core/log';

export class AudioCapture {
  private micStream: MediaStream | null = null;
  private starting: Promise<MediaStreamTrack> | null = null;

  get micActive(): boolean {
    return this.micStream != null;
  }

  /**
   * openMic starts (once) the device microphone and returns its live track,
   * with the usual voice processing enabled so the operator hears clean audio.
   */
  async openMic(): Promise<MediaStreamTrack> {
    const existing = this.micStream?.getAudioTracks()[0];
    if (existing) {
      return existing;
    }
    if (this.starting) {
      return this.starting;
    }
    this.starting = this.beginMic();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async beginMic(): Promise<MediaStreamTrack> {
    log.info('audio', 'opening device microphone');
    const stream = (await (mediaDevices as any).getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    })) as MediaStream;
    const track = stream.getAudioTracks()[0];
    if (!track) {
      try {
        stream.getTracks().forEach((t: MediaStreamTrack) => t.stop());
      } catch {}
      throw new Error('microphone produced no audio track');
    }
    this.micStream = stream;
    log.info('audio', 'microphone started');
    return track;
  }

  stopMic(): void {
    if (!this.micStream) {
      return;
    }
    this.micStream.getTracks().forEach((t: MediaStreamTrack) => {
      try {
        t.stop();
      } catch {}
      try {
        (t as any).release?.();
      } catch {}
    });
    this.micStream = null;
    log.info('audio', 'microphone stopped');
  }

  stopAll(): void {
    this.stopMic();
  }
}
