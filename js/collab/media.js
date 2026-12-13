export class MediaController {
  constructor() {
    this._audioStream = null;
    this._videoStream = null;
    this._muted = true;
    this._audioSender = null;
  }

  async startMic() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access requires a secure context (HTTPS).');
    }
    try {
      this._audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of this._audioStream.getAudioTracks()) {
        track.enabled = false;
      }
    } catch (err) {
      throw new Error(`Could not access microphone: ${err.message}`);
    }
  }

  stopMic() {
    if (!this._audioStream) return;
    for (const track of this._audioStream.getAudioTracks()) {
      track.stop();
    }
    this._audioStream = null;
  }

  setMuted(muted) {
    this._muted = muted;
    if (this._audioStream) {
      for (const track of this._audioStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    }
  }

  get micActive() {
    return this._audioStream !== null;
  }

  get muted() {
    return this._muted;
  }

  async startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera access requires a secure context (HTTPS).');
    }
    try {
      this._videoStream = await navigator.mediaDevices.getUserMedia({ video: true });
    } catch (err) {
      throw new Error(`Could not access camera: ${err.message}`);
    }
  }

  stopCamera() {
    if (!this._videoStream) return;
    for (const track of this._videoStream.getVideoTracks()) {
      track.stop();
    }
    this._videoStream = null;
  }

  get cameraActive() {
    return this._videoStream !== null;
  }

  get localStream() {
    return this._videoStream;
  }

  addAudioToPeer(peer) {
    const track = this._audioStream.getAudioTracks()[0];
    const sender = peer.addTrack(track, this._audioStream);
    this._audioSender = sender;
    return sender;
  }

  removeAudioFromPeer(peer, sender) {
    peer.removeTrack(sender);
    if (this._audioSender === sender) {
      this._audioSender = null;
    }
  }

  addVideoToPeer(peer) {
    const track = this._videoStream.getVideoTracks()[0];
    return peer.addTrack(track, this._videoStream);
  }

  removeVideoFromPeer(peer, sender) {
    peer.removeTrack(sender);
  }
}
