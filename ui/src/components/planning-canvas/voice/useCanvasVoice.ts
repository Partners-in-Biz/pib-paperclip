import { useCallback, useEffect, useRef, useState } from "react";
import type { PlanningCanvasIceServer } from "@paperclipai/shared";
import type {
  PresencePeer,
  ServerMessage,
  VoicePresenceState,
  VoiceSignalKind,
} from "@/components/planning-canvas/realtime/realtime-protocol";

export interface UseCanvasVoiceOptions {
  enabled: boolean;
  clientId: string | null;
  peers: PresencePeer[];
  iceServers: PlanningCanvasIceServer[];
  sendSignal: (toClientId: string, kind: VoiceSignalKind, payload: unknown) => boolean;
  subscribeSignal: (listener: (msg: Extract<ServerMessage, { type: "voice.signal" }>) => void) => () => void;
  setVoicePresence: (voice: VoicePresenceState | undefined) => void;
  onError?: (message: string) => void;
}

interface PeerLink {
  pc: RTCPeerConnection;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pendingIce: RTCIceCandidateInit[];
  audioEl: HTMLAudioElement | null;
  remoteStream: MediaStream | null;
  mixerSource: MediaStreamAudioSourceNode | null;
}

/** Deterministic glare tie-breaker: the lexicographically smaller clientId is polite. */
export function isPolitePeer(localClientId: string, remoteClientId: string): boolean {
  return localClientId < remoteClientId;
}

/**
 * Full-mesh WebRTC voice huddle over the Planning Canvas WebSocket.
 * Works identically for organization members and external invited guests.
 * Also maintains a mixed AudioContext destination stream (local mic + all remote
 * peers) so the session screen recorder captures every voice cleanly.
 */
export function useCanvasVoice({
  enabled,
  clientId,
  peers,
  iceServers,
  sendSignal,
  subscribeSignal,
  setVoicePresence,
  onError,
}: UseCanvasVoiceOptions) {
  const [joined, setJoined] = useState(false);
  const [joining, setJoining] = useState(false);
  const [muted, setMuted] = useState(false);
  const [speaking, setSpeaking] = useState(false);

  const localStreamRef = useRef<MediaStream | null>(null);
  const peerLinksRef = useRef<Map<string, PeerLink>>(new Map());
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mixerDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const localMixerSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const meterTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const joinedRef = useRef(joined);
  joinedRef.current = joined;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const speakingRef = useRef(speaking);
  speakingRef.current = speaking;
  const clientIdRef = useRef(clientId);
  clientIdRef.current = clientId;
  const iceServersRef = useRef(iceServers);
  iceServersRef.current = iceServers;
  const sendSignalRef = useRef(sendSignal);
  sendSignalRef.current = sendSignal;

  const ensureMixer = useCallback(() => {
    if (typeof window === "undefined") return null;
    if (!audioCtxRef.current) {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return null;
      audioCtxRef.current = new Ctx();
    }
    if (audioCtxRef.current.state === "suspended") {
      void audioCtxRef.current.resume().catch(() => undefined);
    }
    if (!mixerDestRef.current) {
      mixerDestRef.current = audioCtxRef.current.createMediaStreamDestination();
    }
    return { ctx: audioCtxRef.current, dest: mixerDestRef.current };
  }, []);

  const closePeer = useCallback((remoteId: string) => {
    const link = peerLinksRef.current.get(remoteId);
    if (!link) return;
    peerLinksRef.current.delete(remoteId);
    try {
      link.mixerSource?.disconnect();
    } catch {
      // ignore
    }
    if (link.audioEl) {
      link.audioEl.pause();
      link.audioEl.srcObject = null;
      link.audioEl.remove();
    }
    try {
      link.pc.close();
    } catch {
      // ignore
    }
  }, []);

  const ensurePeer = useCallback(
    (remoteId: string): PeerLink | null => {
      const existing = peerLinksRef.current.get(remoteId);
      if (existing) return existing;
      if (typeof RTCPeerConnection === "undefined") return null;

      const pc = new RTCPeerConnection({
        iceServers:
          iceServersRef.current.length > 0
            ? (iceServersRef.current as RTCIceServer[])
            : [{ urls: ["stun:stun.l.google.com:19302"] }],
      });

      const link: PeerLink = {
        pc,
        makingOffer: false,
        ignoreOffer: false,
        pendingIce: [],
        audioEl: null,
        remoteStream: null,
        mixerSource: null,
      };
      peerLinksRef.current.set(remoteId, link);

      const localStream = localStreamRef.current;
      if (localStream) {
        for (const track of localStream.getAudioTracks()) {
          pc.addTrack(track, localStream);
        }
      }

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          sendSignalRef.current(remoteId, "ice", event.candidate.toJSON());
        }
      };

      pc.onnegotiationneeded = async () => {
        if (!joinedRef.current) return;
        try {
          link.makingOffer = true;
          await pc.setLocalDescription();
          if (pc.localDescription) {
            sendSignalRef.current(remoteId, "offer", pc.localDescription.toJSON());
          }
        } catch {
          // Glare or closed peer; safe to ignore.
        } finally {
          link.makingOffer = false;
        }
      };

      pc.ontrack = (event) => {
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        link.remoteStream = stream;
        if (typeof document !== "undefined") {
          if (!link.audioEl) {
            const audio = document.createElement("audio");
            audio.autoplay = true;
            audio.setAttribute("playsinline", "true");
            audio.style.display = "none";
            document.body.appendChild(audio);
            link.audioEl = audio;
          }
          link.audioEl.srcObject = stream;
          void link.audioEl.play().catch(() => undefined);
        }
        const mixer = ensureMixer();
        if (mixer && !link.mixerSource) {
          try {
            const source = mixer.ctx.createMediaStreamSource(stream);
            source.connect(mixer.dest);
            link.mixerSource = source;
          } catch {
            // Stream may not have audio tracks yet.
          }
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          closePeer(remoteId);
        }
      };

      return link;
    },
    [closePeer, ensureMixer],
  );

  // Sync peer connections whenever the set of voice-joined peers changes.
  useEffect(() => {
    if (!joined || !clientId) {
      for (const remoteId of [...peerLinksRef.current.keys()]) closePeer(remoteId);
      return;
    }
    const activeVoiceIds = new Set(
      peers
        .filter((p) => p.clientId !== clientId && p.voice?.joined)
        .map((p) => p.clientId),
    );
    for (const remoteId of [...peerLinksRef.current.keys()]) {
      if (!activeVoiceIds.has(remoteId)) closePeer(remoteId);
    }
    for (const remoteId of activeVoiceIds) {
      // Only the impolite side proactively creates an offer; polite waits for incoming offer (or creates PC on demand).
      if (!peerLinksRef.current.has(remoteId) && !isPolitePeer(clientId, remoteId)) {
        ensurePeer(remoteId);
      }
    }
  }, [joined, clientId, peers, closePeer, ensurePeer]);

  // Handle incoming WebRTC signaling frames.
  useEffect(() => {
    return subscribeSignal((msg) => {
      if (!joinedRef.current) return;
      const myId = clientIdRef.current;
      if (!myId || msg.fromClientId === myId) return;

      void (async () => {
        const link = ensurePeer(msg.fromClientId);
        if (!link) return;
        const { pc } = link;
        const polite = isPolitePeer(myId, msg.fromClientId);

        try {
          if (msg.kind === "offer" || msg.kind === "answer") {
            const desc = msg.payload as RTCSessionDescriptionInit;
            const offerCollision =
              msg.kind === "offer" && (link.makingOffer || pc.signalingState !== "stable");
            link.ignoreOffer = !polite && offerCollision;
            if (link.ignoreOffer) return;

            await pc.setRemoteDescription(desc);
            if (msg.kind === "offer") {
              await pc.setLocalDescription();
              if (pc.localDescription) {
                sendSignalRef.current(msg.fromClientId, "answer", pc.localDescription.toJSON());
              }
            }
            for (const candidate of link.pendingIce.splice(0)) {
              await pc.addIceCandidate(candidate).catch(() => undefined);
            }
          } else if (msg.kind === "ice") {
            const candidate = msg.payload as RTCIceCandidateInit;
            if (!pc.remoteDescription) {
              link.pendingIce.push(candidate);
            } else {
              await pc.addIceCandidate(candidate).catch(() => undefined);
            }
          }
        } catch {
          // Ignore transient signaling errors; peer reconnects naturally.
        }
      })();
    });
  }, [subscribeSignal, ensurePeer]);

  // Push local voice state into canvas presence.
  useEffect(() => {
    if (!joined) {
      setVoicePresence(undefined);
      return;
    }
    setVoicePresence({ joined: true, muted, speaking: !muted && speaking });
  }, [joined, muted, speaking, setVoicePresence]);

  const leaveVoice = useCallback(() => {
    if (meterTimerRef.current) {
      clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    for (const remoteId of [...peerLinksRef.current.keys()]) closePeer(remoteId);
    try {
      localMixerSourceRef.current?.disconnect();
    } catch {
      // ignore
    }
    localMixerSourceRef.current = null;
    if (localStreamRef.current) {
      for (const track of localStreamRef.current.getTracks()) track.stop();
      localStreamRef.current = null;
    }
    setJoined(false);
    setMuted(false);
    setSpeaking(false);
    setVoicePresence(undefined);
  }, [closePeer, setVoicePresence]);

  const joinVoice = useCallback(async () => {
    if (!enabled || joinedRef.current || joining) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      onError?.("Microphone capture is not supported in this browser.");
      return;
    }
    setJoining(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      localStreamRef.current = stream;

      // Connect local mic into shared audio mixer + speaking detector.
      const mixer = ensureMixer();
      if (mixer) {
        const source = mixer.ctx.createMediaStreamSource(stream);
        source.connect(mixer.dest);
        localMixerSourceRef.current = source;

        const analyser = mixer.ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const samples = new Uint8Array(analyser.fftSize);
        let quietTicks = 0;

        meterTimerRef.current = setInterval(() => {
          if (mutedRef.current) {
            if (speakingRef.current) setSpeaking(false);
            return;
          }
          analyser.getByteTimeDomainData(samples);
          let sumSq = 0;
          for (let i = 0; i < samples.length; i += 1) {
            const centered = (samples[i]! - 128) / 128;
            sumSq += centered * centered;
          }
          const rms = Math.sqrt(sumSq / samples.length);
          if (rms > 0.03) {
            quietTicks = 0;
            if (!speakingRef.current) setSpeaking(true);
          } else {
            quietTicks += 1;
            if (quietTicks >= 4 && speakingRef.current) setSpeaking(false);
          }
        }, 120);
      }

      setMuted(false);
      setJoined(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not access microphone";
      onError?.(msg.includes("Permission") || msg.includes("NotAllowed") ? "Microphone permission was denied." : msg);
    } finally {
      setJoining(false);
    }
  }, [enabled, joining, ensureMixer, onError]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      const stream = localStreamRef.current;
      if (stream) {
        for (const track of stream.getAudioTracks()) track.enabled = !next;
      }
      if (next) setSpeaking(false);
      return next;
    });
  }, []);

  /** Returns the mixed audio stream (local mic + all remote voice peers) for session recording. */
  const getMixedAudioStream = useCallback((): MediaStream | null => {
    if (!joinedRef.current) return null;
    const mixer = ensureMixer();
    return mixer?.dest.stream ?? localStreamRef.current;
  }, [ensureMixer]);

  // Cleanup on unmount or when disabled.
  useEffect(() => {
    if (!enabled && joinedRef.current) leaveVoice();
  }, [enabled, leaveVoice]);

  useEffect(() => {
    return () => {
      leaveVoice();
      if (audioCtxRef.current) {
        void audioCtxRef.current.close().catch(() => undefined);
        audioCtxRef.current = null;
        mixerDestRef.current = null;
      }
    };
  }, [leaveVoice]);

  const voicePeers = peers.filter((p) => p.voice?.joined);

  return {
    joined,
    joining,
    muted,
    speaking,
    voicePeers,
    joinVoice,
    leaveVoice,
    toggleMute,
    getMixedAudioStream,
  };
}

export type CanvasVoiceController = ReturnType<typeof useCanvasVoice>;
