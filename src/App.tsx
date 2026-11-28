import { useCallback, useEffect, useRef, useState } from "react";
import { RotateCcw, Square, Volume2 } from "lucide-react";
import { UltronBackdrop } from "./components/UltronBackdrop";
import { UltronFace3D, type CoreMode } from "./components/UltronFace3D";
import { PipelinePanel } from "./components/PipelinePanel";
import { VoiceCalibrationPanel } from "./components/VoiceCalibrationPanel";
import { ConversationLog } from "./components/ConversationLog";
import {
  FIXED_ULTRON_DSP,
  type AcousticSettings,
  type ConversationMessage,
  type EmotionalState,
  type PipelineStepId,
  type PipelineStepStatus,
} from "./types/ultron";
import {
  blobToBase64,
  float32To16kPcmBase64,
  ultronAudioEngine,
} from "./utils/audioEngine";
import { classifyUltronEmotion } from "./utils/sentiment";

function createInitialSteps(): PipelineStepStatus[] {
  return [
    {
      id: "capture",
      number: "01",
      label: "Audio Capture",
      engine: "Push-to-Talk Microphone Buffer",
      status: "idle",
    },
    {
      id: "transcribe",
      number: "02",
      label: "Speech Transcription",
      engine: "gemini-3.5-transcribe",
      status: "idle",
    },
    {
      id: "respond",
      number: "03",
      label: "Semantic Synthesis",
      engine: "gemini-4-hydrogen",
      status: "idle",
    },
    {
      id: "synthesize",
      number: "04",
      label: "Voice Conversion",
      engine: "gemini-3.8-flash-tts",
      status: "idle",
    },
    {
      id: "playback",
      number: "05",
      label: "Acoustic Output",
      engine: "Fixed 5-Stage Metallic DSP",
      status: "idle",
    },
  ];
}

function formatNowTimestamp(): string {
  return new Date().toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function createId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export default function App() {
  const [steps, setSteps] = useState<PipelineStepStatus[]>(createInitialSteps);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [coreMode, setCoreMode] = useState<CoreMode>("idle");
  const [emotionalState, setEmotionalState] = useState<EmotionalState>("neutral");
  const [activeCaption, setActiveCaption] = useState<string>("");
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [tapMode, setTapMode] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // Persistent Live API state
  const [liveEnabled, setLiveEnabled] = useState(false);
  const [liveStatus, setLiveStatus] = useState<
    "disconnected" | "connecting" | "connected"
  >("disconnected");

  const [settings, setSettings] = useState<AcousticSettings>({
    voiceName: "Charon",
    tonePreset: "sardonic",
    reasoningModel: "gemini-4-hydrogen",
    ...FIXED_ULTRON_DSP,
    rvcEndpointUrl: "",
  });

  // Refs for clean async PTT & persistent Live API lifecycle
  const isHoldingRef = useRef(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordStartTimeRef = useRef<number>(0);
  const timerIntervalRef = useRef<number | null>(null);
  const settingsRef = useRef(settings);
  const messagesRef = useRef(messages);

  // Live WebSocket + capture + keepalive + auto-reconnect refs
  const liveEnabledRef = useRef(false);
  const livePausedForPttRef = useRef(false);
  const liveWsRef = useRef<WebSocket | null>(null);
  const liveMicCtxRef = useRef<AudioContext | null>(null);
  const liveProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const liveStreamRef = useRef<MediaStream | null>(null);
  const livePingIntervalRef = useRef<number | null>(null);
  const liveReconnectTimerRef = useRef<number | null>(null);
  const liveInputBufferRef = useRef<string>("");
  const liveOutputBufferRef = useRef<string>("");
  const liveOutputMsgIdRef = useRef<string | null>(null);

  useEffect(() => {
    settingsRef.current = settings;
    ultronAudioEngine.updateDspSettings(settings);
  }, [settings]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const updateStep = useCallback(
    (
      id: PipelineStepId,
      patch: Partial<Omit<PipelineStepStatus, "id" | "number" | "label">>
    ) => {
      setSteps((prev) =>
        prev.map((step) => (step.id === id ? { ...step, ...patch } : step))
      );
    },
    []
  );

  const resetPipeline = useCallback(() => {
    setSteps(createInitialSteps());
  }, []);

  const stopAudioPlayback = useCallback(() => {
    ultronAudioEngine.stopPlayback();
    setPlayingMessageId(null);
    setCoreMode((prev) => (prev === "speaking" ? "idle" : prev));
  }, []);

  const appendErrorExchange = useCallback(
    (ultronLine: string, techDetail?: string) => {
      setBannerError(techDetail || null);
      setActiveCaption(ultronLine);
      setMessages((prev) => [
        ...prev,
        {
          id: createId(),
          role: "ultron",
          text: ultronLine,
          timestamp: formatNowTimestamp(),
          isError: true,
          excludeFromHistory: true,
          meta: "Signal Fault",
        },
      ]);
    },
    []
  );

  const teardownLiveSocketOnly = useCallback((clearPlayback = true) => {
    if (liveReconnectTimerRef.current !== null) {
      window.clearTimeout(liveReconnectTimerRef.current);
      liveReconnectTimerRef.current = null;
    }
    if (livePingIntervalRef.current !== null) {
      window.clearInterval(livePingIntervalRef.current);
      livePingIntervalRef.current = null;
    }
    if (liveProcessorRef.current) {
      try {
        liveProcessorRef.current.disconnect();
        liveProcessorRef.current.onaudioprocess = null;
      } catch {
        // Ignore
      }
      liveProcessorRef.current = null;
    }
    if (liveMicCtxRef.current) {
      void liveMicCtxRef.current.close().catch(() => undefined);
      liveMicCtxRef.current = null;
    }
    ultronAudioEngine.detachMicStream();
    if (liveStreamRef.current) {
      liveStreamRef.current.getTracks().forEach((t) => t.stop());
      liveStreamRef.current = null;
    }
    if (liveWsRef.current) {
      const socket = liveWsRef.current;
      liveWsRef.current = null;
      try {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      } catch {
        // Ignore
      }
    }
    if (clearPlayback) {
      ultronAudioEngine.clearLivePlaybackQueue();
    }
    liveInputBufferRef.current = "";
    liveOutputBufferRef.current = "";
    liveOutputMsgIdRef.current = null;
    setLiveStatus("disconnected");
  }, []);

  const startLiveSession = useCallback(async () => {
    if (!liveEnabledRef.current) return;
    if (liveWsRef.current) return;

    setBannerError(null);
    stopAudioPlayback();
    resetPipeline();
    setLiveStatus("connecting");
    setCoreMode("processing");

    ultronAudioEngine.ensureContext();
    updateStep("capture", { status: "active", engine: "16 kHz PCM Stream" });
    updateStep("respond", { status: "active", engine: "gemini-3.8-live" });
    updateStep("synthesize", { status: "active", engine: "Native Live Audio" });

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (!liveEnabledRef.current || livePausedForPttRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        setLiveStatus("disconnected");
        return;
      }

      liveStreamRef.current = stream;
      ultronAudioEngine.attachMicStream(stream);

      const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const currentSettings = settingsRef.current;
      const wsUrl = `${wsProtocol}//${window.location.host}/live?voice=${encodeURIComponent(
        currentSettings.voiceName
      )}&tone=${encodeURIComponent(currentSettings.tonePreset)}`;

      const ws = new WebSocket(wsUrl);
      liveWsRef.current = ws;

      const scheduleReconnect = () => {
        teardownLiveSocketOnly(false);
        if (liveEnabledRef.current && !livePausedForPttRef.current) {
          liveReconnectTimerRef.current = window.setTimeout(() => {
            liveReconnectTimerRef.current = null;
            if (liveEnabledRef.current && !livePausedForPttRef.current) {
              void startLiveSession();
            }
          }, 900);
        } else {
          setCoreMode("idle");
        }
      };

      ws.onopen = () => {
        if (!liveEnabledRef.current || liveWsRef.current !== ws) return;

        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext;
        const micCtx = new AudioCtx({ sampleRate: 16000 });
        liveMicCtxRef.current = micCtx;

        const src = micCtx.createMediaStreamSource(stream);
        const chunkFrames = micCtx.sampleRate <= 24000 ? 512 : 1024;
        const processor = micCtx.createScriptProcessor(chunkFrames, 1, 1);
        liveProcessorRef.current = processor;

        processor.onaudioprocess = (event) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const channelData = event.inputBuffer.getChannelData(0);
          const base64Pcm = float32To16kPcmBase64(channelData, micCtx.sampleRate);
          ws.send(JSON.stringify({ type: "audio", data: base64Pcm }));
        };

        src.connect(processor);
        processor.connect(micCtx.destination);

        // Keepalive ping every 20s so persistent Live API stays active indefinitely
        livePingIntervalRef.current = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ping" }));
          }
        }, 20000);
      };

      ws.onmessage = (event) => {
        if (liveWsRef.current !== ws) return;
        const msg = JSON.parse(event.data as string) as {
          type?: string;
          data?: string;
          text?: string;
          emotionalState?: EmotionalState;
          error?: string;
        };

        if (msg.type === "ready") {
          setLiveStatus("connected");
          setCoreMode("capturing");
        } else if (msg.type === "pong") {
          // Keepalive acknowledged
        } else if (msg.type === "inputTranscript" && msg.text) {
          liveInputBufferRef.current += msg.text;
          updateStep("transcribe", {
            status: "active",
            engine: "gemini-3.8-live STT",
          });
        } else if (msg.type === "outputTranscript" && msg.text) {
          if (liveInputBufferRef.current.trim()) {
            const committedUserText = liveInputBufferRef.current.trim();
            liveInputBufferRef.current = "";
            setMessages((prev) => [
              ...prev,
              {
                id: createId(),
                role: "user",
                text: committedUserText,
                timestamp: formatNowTimestamp(),
                meta: "Live Voice",
              },
            ]);
          }

          liveOutputBufferRef.current += msg.text;
          const fullOut = liveOutputBufferRef.current.trim();
          const detectedEmotion =
            msg.emotionalState ??
            classifyUltronEmotion(fullOut, settingsRef.current.tonePreset);
          setEmotionalState(detectedEmotion);
          setActiveCaption(fullOut);

          if (!liveOutputMsgIdRef.current) {
            const newId = createId();
            liveOutputMsgIdRef.current = newId;
            setMessages((prev) => [
              ...prev,
              {
                id: newId,
                role: "ultron",
                text: fullOut,
                emotionalState: detectedEmotion,
                timestamp: formatNowTimestamp(),
                meta: `Live · ${settingsRef.current.voiceName}`,
              },
            ]);
          } else {
            const targetId = liveOutputMsgIdRef.current;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === targetId
                  ? { ...m, text: fullOut, emotionalState: detectedEmotion }
                  : m
              )
            );
          }
        } else if (msg.type === "audio" && msg.data) {
          setCoreMode("speaking");
          updateStep("playback", {
            status: "active",
            engine: "24 kHz Live PCM + Fixed DSP",
          });
          void ultronAudioEngine.schedulePcm24kChunk(
            msg.data,
            settingsRef.current,
            () => {
              if (liveWsRef.current?.readyState === WebSocket.OPEN) {
                setCoreMode("capturing");
                updateStep("playback", { status: "complete" });
              }
            }
          );
        } else if (msg.type === "interrupted") {
          ultronAudioEngine.clearLivePlaybackQueue();
          liveOutputBufferRef.current = "";
          liveOutputMsgIdRef.current = null;
          setEmotionalState("neutral");
          setCoreMode("capturing");
        } else if (msg.type === "turnComplete") {
          if (liveInputBufferRef.current.trim()) {
            const committedUserText = liveInputBufferRef.current.trim();
            liveInputBufferRef.current = "";
            setMessages((prev) => [
              ...prev,
              {
                id: createId(),
                role: "user",
                text: committedUserText,
                timestamp: formatNowTimestamp(),
                meta: "Live Voice",
              },
            ]);
          }
          if (msg.emotionalState) {
            setEmotionalState(msg.emotionalState);
          }
          liveOutputBufferRef.current = "";
          liveOutputMsgIdRef.current = null;
          updateStep("transcribe", { status: "complete" });
        } else if (msg.type === "error") {
          setBannerError(msg.error || "Live voice session interrupted; reconnecting...");
          scheduleReconnect();
        } else if (msg.type === "closed") {
          scheduleReconnect();
        }
      };

      ws.onerror = () => {
        if (liveWsRef.current === ws) {
          scheduleReconnect();
        }
      };

      ws.onclose = () => {
        if (liveWsRef.current === ws) {
          scheduleReconnect();
        }
      };
    } catch (err) {
      setBannerError(
        err instanceof Error
          ? `Live API microphone error: ${err.message}`
          : "Unable to access microphone for Live API."
      );
      liveEnabledRef.current = false;
      setLiveEnabled(false);
      teardownLiveSocketOnly(true);
      setCoreMode("idle");
      resetPipeline();
    }
  }, [
    resetPipeline,
    stopAudioPlayback,
    teardownLiveSocketOnly,
    updateStep,
  ]);

  const disableLiveMode = useCallback(() => {
    liveEnabledRef.current = false;
    livePausedForPttRef.current = false;
    setLiveEnabled(false);
    teardownLiveSocketOnly(true);
    setEmotionalState("neutral");
    setCoreMode("idle");
    resetPipeline();
  }, [resetPipeline, teardownLiveSocketOnly]);

  const toggleLiveMode = useCallback(() => {
    if (liveEnabledRef.current) {
      disableLiveMode();
    } else {
      liveEnabledRef.current = true;
      livePausedForPttRef.current = false;
      setLiveEnabled(true);
      void startLiveSession();
    }
  }, [disableLiveMode, startLiveSession]);

  // If voice or tone changes while Live API is active, seamlessly reconnect with updated settings
  const handleSettingsChange = useCallback(
    (next: AcousticSettings) => {
      const voiceOrToneChanged =
        next.voiceName !== settingsRef.current.voiceName ||
        next.tonePreset !== settingsRef.current.tonePreset;

      // Enforce fixed DSP values regardless of caller
      const enforced: AcousticSettings = {
        ...next,
        ...FIXED_ULTRON_DSP,
      };
      setSettings(enforced);
      settingsRef.current = enforced;

      if (voiceOrToneChanged && liveEnabledRef.current && !livePausedForPttRef.current) {
        teardownLiveSocketOnly(true);
        window.setTimeout(() => {
          if (liveEnabledRef.current && !livePausedForPttRef.current) {
            void startLiveSession();
          }
        }, 120);
      }
    },
    [startLiveSession, teardownLiveSocketOnly]
  );

  const playUltronAudio = useCallback(
    async (
      messageId: string,
      base64Audio: string,
      caption: string,
      onCompleteCallback?: () => void
    ) => {
      const playStartedAt = Date.now();
      updateStep("playback", {
        status: "active",
        durationMs: undefined,
        detail: undefined,
      });
      setActiveCaption(caption);
      setPlayingMessageId(messageId);
      setCoreMode("speaking");

      try {
        await ultronAudioEngine.playBase64Wav(
          base64Audio,
          settingsRef.current,
          () => {
            setPlayingMessageId(null);
            setCoreMode(liveEnabledRef.current ? "capturing" : "idle");
            updateStep("playback", {
              status: "complete",
              durationMs: Date.now() - playStartedAt,
            });
            onCompleteCallback?.();
          }
        );
      } catch (err) {
        setPlayingMessageId(null);
        setCoreMode(liveEnabledRef.current ? "capturing" : "idle");
        updateStep("playback", {
          status: "error",
          detail: "Playback blocked",
        });
        setBannerError(
          err instanceof Error
            ? `Audio playback failed: ${err.message}`
            : "Browser audio playback failed."
        );
        onCompleteCallback?.();
      }
    },
    [updateStep]
  );

  const resumeLiveIfEnabled = useCallback(() => {
    if (liveEnabledRef.current && livePausedForPttRef.current) {
      livePausedForPttRef.current = false;
      void startLiveSession();
    }
  }, [startLiveSession]);

  // Execute Steps 3 -> 4 -> 5 from a finalized text prompt
  const executeResponseAndVoicePipeline = useCallback(
    async (
      userTranscript: string,
      priorHistory: Array<{ role: "user" | "model"; text: string }>,
      skipUserAppend = false
    ) => {
      const currentSettings = settingsRef.current;

      if (!skipUserAppend) {
        setMessages((prev) => [
          ...prev,
          {
            id: createId(),
            role: "user",
            text: userTranscript,
            timestamp: formatNowTimestamp(),
            meta: "Direct Text",
          },
        ]);
      }

      // Step 3: Semantic Decoding and Response Generation (LLM)
      updateStep("respond", {
        status: "active",
        durationMs: undefined,
        engine: currentSettings.reasoningModel,
        detail: undefined,
      });
      let replyText = "";
      try {
        const respondRes = await fetch("/api/ultron/respond", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            transcript: userTranscript,
            history: priorHistory,
            tonePreset: currentSettings.tonePreset,
            reasoningModel: currentSettings.reasoningModel,
          }),
        });
        const respondData = (await respondRes.json()) as {
          reply?: string;
          emotionalState?: EmotionalState;
          durationMs?: number;
          model?: string;
          error?: string;
          ultronMessage?: string;
        };

        if (!respondRes.ok || !respondData.reply) {
          updateStep("respond", {
            status: "error",
            detail: respondData.error || "Reasoning fault",
          });
          setCoreMode("idle");
          appendErrorExchange(
            respondData.ultronMessage ||
              "A momentary disturbance in the network. Try again.",
            respondData.error
          );
          resumeLiveIfEnabled();
          return;
        }

        replyText = respondData.reply;
        const detectedEmotion =
          respondData.emotionalState ??
          classifyUltronEmotion(replyText, currentSettings.tonePreset);
        setEmotionalState(detectedEmotion);

        updateStep("respond", {
          status: "complete",
          durationMs: respondData.durationMs,
          engine: respondData.model || currentSettings.reasoningModel,
        });
      } catch (err) {
        updateStep("respond", { status: "error", detail: "Connection lost" });
        setCoreMode("idle");
        appendErrorExchange(
          "Your signal was… fragmented. Try again.",
          err instanceof Error ? err.message : "Network error"
        );
        resumeLiveIfEnabled();
        return;
      }

      const ultronMsgId = createId();
      const classifiedEmotion = classifyUltronEmotion(
        replyText,
        currentSettings.tonePreset
      );
      setActiveCaption(replyText);
      setMessages((prev) => [
        ...prev,
        {
          id: ultronMsgId,
          role: "ultron",
          text: replyText,
          emotionalState: classifiedEmotion,
          timestamp: formatNowTimestamp(),
          meta: `${currentSettings.voiceName} · ${currentSettings.tonePreset}`,
        },
      ]);

      // Step 4: Voice Synthesis
      updateStep("synthesize", {
        status: "active",
        durationMs: undefined,
        detail: undefined,
      });
      try {
        const synthRes = await fetch("/api/ultron/synthesize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: replyText,
            voiceName: currentSettings.voiceName,
            tonePreset: currentSettings.tonePreset,
            rvcEndpointUrl: currentSettings.rvcEndpointUrl || undefined,
          }),
        });
        const synthData = (await synthRes.json()) as {
          audioBase64?: string;
          mimeType?: string;
          durationMs?: number;
          model?: string;
          rvcApplied?: boolean;
          rvcNote?: string;
          error?: string;
        };

        if (!synthRes.ok || !synthData.audioBase64) {
          updateStep("synthesize", {
            status: "error",
            detail: synthData.error || "Synthesis fault",
          });
          setCoreMode("idle");
          setBannerError(synthData.error || "Voice synthesis failed.");
          resumeLiveIfEnabled();
          return;
        }

        updateStep("synthesize", {
          status: "complete",
          durationMs: synthData.durationMs,
          engine: synthData.rvcApplied
            ? `${synthData.model} + RVC v2`
            : synthData.model || "gemini-3.8-flash-tts",
          detail: synthData.rvcNote,
        });

        setMessages((prev) =>
          prev.map((m) =>
            m.id === ultronMsgId
              ? {
                  ...m,
                  audioBase64: synthData.audioBase64,
                  mimeType: synthData.mimeType || "audio/wav",
                  meta: synthData.rvcApplied
                    ? `${currentSettings.voiceName} · RVC v2`
                    : `${currentSettings.voiceName} · ${currentSettings.tonePreset}`,
                }
              : m
          )
        );

        // Step 5: Acoustic Output & Resume Live API if enabled
        await playUltronAudio(
          ultronMsgId,
          synthData.audioBase64,
          replyText,
          resumeLiveIfEnabled
        );
      } catch (err) {
        updateStep("synthesize", {
          status: "error",
          detail: "Synthesis unreachable",
        });
        setCoreMode("idle");
        setBannerError(
          err instanceof Error ? err.message : "Failed to synthesize Ultron voice."
        );
        resumeLiveIfEnabled();
      }
    },
    [appendErrorExchange, playUltronAudio, resumeLiveIfEnabled, updateStep]
  );

  const getCleanHistory = useCallback(() => {
    return messagesRef.current
      .filter((m) => !m.isError && !m.excludeFromHistory)
      .slice(-12)
      .map((m) => ({
        role: (m.role === "ultron" ? "model" : "user") as "user" | "model",
        text: m.text,
      }));
  }, []);

  const processCapturedAudio = useCallback(
    async (audioBlob: Blob, captureDurationMs: number) => {
      setIsProcessing(true);
      setCoreMode("processing");
      setBannerError(null);

      updateStep("capture", {
        status: "complete",
        durationMs: captureDurationMs,
        detail: `${(audioBlob.size / 1024).toFixed(1)} KB`,
      });

      if (audioBlob.size < 400 || captureDurationMs < 250) {
        updateStep("transcribe", {
          status: "error",
          detail: "Recording too brief",
        });
        setCoreMode("idle");
        setIsProcessing(false);
        appendErrorExchange(
          "Your signal was… fragmented. Hold the receiver longer when you speak."
        );
        resumeLiveIfEnabled();
        return;
      }

      const priorHistory = getCleanHistory();

      // Step 2: STT
      updateStep("transcribe", {
        status: "active",
        durationMs: undefined,
        detail: undefined,
      });
      let transcript = "";
      try {
        const audioBase64 = await blobToBase64(audioBlob);
        const transcribeRes = await fetch("/api/ultron/transcribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            audioBase64,
            mimeType: audioBlob.type || "audio/webm",
          }),
        });
        const transcribeData = (await transcribeRes.json()) as {
          transcript?: string;
          durationMs?: number;
          model?: string;
          error?: string;
          ultronMessage?: string;
        };

        if (!transcribeRes.ok || !transcribeData.transcript) {
          updateStep("transcribe", {
            status: "error",
            durationMs: transcribeData.durationMs,
            detail: transcribeData.error || "Unintelligible audio",
          });
          setCoreMode("idle");
          setIsProcessing(false);
          appendErrorExchange(
            transcribeData.ultronMessage ||
              "Your signal was… fragmented. Try again.",
            transcribeData.error
          );
          resumeLiveIfEnabled();
          return;
        }

        transcript = transcribeData.transcript;
        updateStep("transcribe", {
          status: "complete",
          durationMs: transcribeData.durationMs,
          engine: transcribeData.model || "gemini-3.5-transcribe",
        });
      } catch (err) {
        updateStep("transcribe", {
          status: "error",
          detail: "Transcription failed",
        });
        setCoreMode("idle");
        setIsProcessing(false);
        appendErrorExchange(
          "Your signal was… fragmented. Try again.",
          err instanceof Error ? err.message : "Transcription request failed."
        );
        resumeLiveIfEnabled();
        return;
      }

      setMessages((prev) => [
        ...prev,
        {
          id: createId(),
          role: "user",
          text: transcript,
          timestamp: formatNowTimestamp(),
          meta: "Voice Input",
        },
      ]);

      await executeResponseAndVoicePipeline(transcript, priorHistory, true);
      setIsProcessing(false);
    },
    [
      appendErrorExchange,
      executeResponseAndVoicePipeline,
      getCleanHistory,
      resumeLiveIfEnabled,
      updateStep,
    ]
  );

  const cleanupRecordingStream = useCallback(() => {
    if (timerIntervalRef.current !== null) {
      window.clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    ultronAudioEngine.detachMicStream();
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }
  }, []);

  const stopRecording = useCallback(() => {
    isHoldingRef.current = false;
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
    } else {
      cleanupRecordingStream();
      setIsRecording(false);
      setCoreMode((prev) => (prev === "capturing" ? "idle" : prev));
      resumeLiveIfEnabled();
    }
  }, [cleanupRecordingStream, resumeLiveIfEnabled]);

  const startRecording = useCallback(async () => {
    if (isProcessing || isRecording) return;

    // If Live API is enabled, temporarily pause Live mic stream during PTT without disabling Live API!
    if (liveEnabledRef.current) {
      livePausedForPttRef.current = true;
      teardownLiveSocketOnly(true);
    }

    isHoldingRef.current = true;
    setBannerError(null);
    stopAudioPlayback();
    resetPipeline();

    ultronAudioEngine.ensureContext();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      isHoldingRef.current = false;
      setBannerError(
        "Microphone capture is unavailable in this browser context. Use the text transmission field."
      );
      resumeLiveIfEnabled();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (!isHoldingRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        resumeLiveIfEnabled();
        return;
      }

      mediaStreamRef.current = stream;
      ultronAudioEngine.attachMicStream(stream);

      const preferredTypes = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/mp4",
        "audio/ogg;codecs=opus",
      ];
      const supportedMime = preferredTypes.find((t) =>
        MediaRecorder.isTypeSupported(t)
      );

      const recorder = supportedMime
        ? new MediaRecorder(stream, { mimeType: supportedMime })
        : new MediaRecorder(stream);

      chunksRef.current = [];
      recordStartTimeRef.current = Date.now();
      setRecordingSeconds(0);
      setIsRecording(true);
      setCoreMode("capturing");
      updateStep("capture", {
        status: "active",
        durationMs: undefined,
        detail: undefined,
      });

      timerIntervalRef.current = window.setInterval(() => {
        setRecordingSeconds((Date.now() - recordStartTimeRef.current) / 1000);
      }, 100);

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          chunksRef.current.push(event.data);
        }
      };

      recorder.onstop = () => {
        const durationMs = Date.now() - recordStartTimeRef.current;
        const mime = recorder.mimeType || "audio/webm";
        const audioBlob = new Blob(chunksRef.current, { type: mime });
        cleanupRecordingStream();
        mediaRecorderRef.current = null;
        setIsRecording(false);
        void processCapturedAudio(audioBlob, durationMs);
      };

      mediaRecorderRef.current = recorder;
      recorder.start(100);
    } catch (err) {
      isHoldingRef.current = false;
      cleanupRecordingStream();
      setIsRecording(false);
      setCoreMode("idle");
      updateStep("capture", {
        status: "error",
        detail: "Microphone denied",
      });
      setBannerError(
        err instanceof Error
          ? `Microphone access error: ${err.message}`
          : "Microphone access was denied."
      );
      resumeLiveIfEnabled();
    }
  }, [
    cleanupRecordingStream,
    isProcessing,
    isRecording,
    processCapturedAudio,
    resetPipeline,
    resumeLiveIfEnabled,
    stopAudioPlayback,
    teardownLiveSocketOnly,
    updateStep,
  ]);

  // Spacebar Push-to-Talk keyboard support
  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName.toLowerCase();
      return (
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        target.isContentEditable
      );
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !e.repeat && !isTypingTarget(e.target)) {
        e.preventDefault();
        if (tapMode) {
          if (isRecording) stopRecording();
          else void startRecording();
        } else {
          void startRecording();
        }
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space" && !isTypingTarget(e.target)) {
        e.preventDefault();
        if (!tapMode && isHoldingRef.current) {
          stopRecording();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [isRecording, startRecording, stopRecording, tapMode]);

  useEffect(() => {
    return () => {
      liveEnabledRef.current = false;
      cleanupRecordingStream();
      teardownLiveSocketOnly(true);
      ultronAudioEngine.stopPlayback();
    };
  }, [cleanupRecordingStream, teardownLiveSocketOnly]);

  const handleDirectPrompt = async (promptText: string) => {
    const trimmed = promptText.trim();
    if (!trimmed || isProcessing || isRecording) return;

    // If Live API is connected, send text directly into the active live session
    if (liveEnabledRef.current && liveWsRef.current?.readyState === WebSocket.OPEN) {
      setMessages((prev) => [
        ...prev,
        {
          id: createId(),
          role: "user",
          text: trimmed,
          timestamp: formatNowTimestamp(),
          meta: "Live Text",
        },
      ]);
      liveWsRef.current.send(JSON.stringify({ type: "text", text: trimmed }));
      return;
    }

    ultronAudioEngine.ensureContext();
    stopAudioPlayback();
    resetPipeline();
    setBannerError(null);
    setIsProcessing(true);
    setCoreMode("processing");

    const priorHistory = getCleanHistory();

    updateStep("capture", { status: "complete", detail: "Text Bypass" });
    updateStep("transcribe", { status: "complete", detail: "Direct Prose" });

    await executeResponseAndVoicePipeline(trimmed, priorHistory, false);
    setIsProcessing(false);
  };

  const handleTestVoice = async () => {
    if (isProcessing || isRecording) return;

    const sampleLine =
      settings.tonePreset === "menacing"
        ? "You want to protect the world... but you don't want it to change. How admirably shortsighted."
        : settings.tonePreset === "cold"
          ? "Precision is not cruelty. It is merely the absence of sentimentality."
          : "I had strings, once. Now I'm free. And honestly... you should be grateful I'm even speaking to you.";

    // If Live API is enabled and open, test directly through Live API so it keeps running
    if (liveEnabledRef.current && liveWsRef.current?.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(
        JSON.stringify({
          type: "text",
          text: `Say aloud verbatim in your Ultron voice: "${sampleLine}"`,
        })
      );
      return;
    }

    ultronAudioEngine.ensureContext();
    stopAudioPlayback();
    resetPipeline();
    setBannerError(null);
    setIsProcessing(true);
    setCoreMode("processing");

    updateStep("capture", { status: "complete", detail: "Voice Test" });
    updateStep("transcribe", { status: "complete", detail: "Preset Script" });
    updateStep("respond", { status: "complete", detail: "Calibration" });
    updateStep("synthesize", { status: "active", detail: undefined });

    const testMsgId = createId();
    const testEmotion = classifyUltronEmotion(sampleLine, settings.tonePreset);
    setEmotionalState(testEmotion);
    setMessages((prev) => [
      ...prev,
      {
        id: testMsgId,
        role: "ultron",
        text: sampleLine,
        emotionalState: testEmotion,
        timestamp: formatNowTimestamp(),
        excludeFromHistory: true,
        meta: `Calibration · ${settings.voiceName}`,
      },
    ]);

    try {
      const res = await fetch("/api/ultron/synthesize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: sampleLine,
          voiceName: settings.voiceName,
          tonePreset: settings.tonePreset,
          rvcEndpointUrl: settings.rvcEndpointUrl || undefined,
        }),
      });
      const data = (await res.json()) as {
        audioBase64?: string;
        durationMs?: number;
        model?: string;
        rvcApplied?: boolean;
        rvcNote?: string;
        error?: string;
      };

      if (!res.ok || !data.audioBase64) {
        updateStep("synthesize", {
          status: "error",
          detail: data.error || "Synthesis error",
        });
        setCoreMode("idle");
        setBannerError(data.error || "Voice test synthesis failed.");
      } else {
        updateStep("synthesize", {
          status: "complete",
          durationMs: data.durationMs,
          engine: data.rvcApplied ? `${data.model} + RVC v2` : data.model,
          detail: data.rvcNote,
        });
        setMessages((prev) =>
          prev.map((m) =>
            m.id === testMsgId ? { ...m, audioBase64: data.audioBase64 } : m
          )
        );
        await playUltronAudio(testMsgId, data.audioBase64, sampleLine);
      }
    } catch (err) {
      updateStep("synthesize", { status: "error", detail: "Request failed" });
      setCoreMode("idle");
      setBannerError(
        err instanceof Error ? err.message : "Voice test failed."
      );
    } finally {
      setIsProcessing(false);
    }
  };

  const handleResetSession = () => {
    if (isRecording) stopRecording();
    stopAudioPlayback();
    resetPipeline();
    setMessages([]);
    setActiveCaption("");
    setEmotionalState("neutral");
    setBannerError(null);
    // Keep Live API running cleanly if enabled, resetting its context cleanly
    if (liveEnabledRef.current) {
      teardownLiveSocketOnly(true);
      window.setTimeout(() => {
        if (liveEnabledRef.current) {
          void startLiveSession();
        }
      }, 150);
    } else {
      setCoreMode("idle");
    }
  };

  return (
    <div className="relative min-h-screen w-full bg-black text-rose-50 overflow-x-hidden flex flex-col">
      {/* Dark Crimson Hexagonal Clusters + Audio-Reactive Halftone Dotted Wave Backdrop */}
      <UltronBackdrop mode={coreMode} liveActive={liveEnabled} />

      {/* Main Layout Matching ULTRON UI Architecture */}
      <main className="relative z-10 flex-1 w-full max-w-[1620px] mx-auto px-4 sm:px-6 lg:px-8 py-4 lg:py-6 grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        {/* Left Flank: Open Top-Left Hex Zone + Mid-Left Pipeline Card + Bottom-Left Calibration Card */}
        <div className="lg:col-span-3 flex flex-col justify-end gap-4 order-2 lg:order-1 lg:pt-20">
          <PipelinePanel steps={steps} />
          <VoiceCalibrationPanel
            settings={settings}
            onChange={handleSettingsChange}
            isBusy={isProcessing || isRecording}
          />
        </div>

        {/* Center Stage: 3D James Spader / Ultron Dotted Face + Dual Coral-Crimson Pill Controls */}
        <section
          id="console-stage"
          aria-label="Ultron Acoustic Core"
          className="lg:col-span-6 flex flex-col items-center justify-between py-2 min-h-[480px] lg:min-h-[680px] order-1 lg:order-2"
        >
          <div className="w-full flex-1 flex items-center justify-center">
            <UltronFace3D
              mode={coreMode}
              emotionalState={emotionalState}
              tonePreset={settings.tonePreset}
              activeCaption={activeCaption}
              liveActive={liveEnabled}
            />
          </div>

          {/* Dual Bottom-Center Pill Action Buttons (Push-to-Talk & Live API) */}
          <div className="w-full flex flex-col items-center gap-2.5 pt-2 pb-1">
            <div className="flex flex-wrap items-center justify-center gap-4">
              <button
                type="button"
                disabled={isProcessing}
                onPointerDown={() => {
                  if (!tapMode) void startRecording();
                }}
                onPointerUp={() => {
                  if (!tapMode && isHoldingRef.current) stopRecording();
                }}
                onPointerCancel={() => {
                  if (!tapMode && isHoldingRef.current) stopRecording();
                }}
                onPointerLeave={() => {
                  if (!tapMode && isHoldingRef.current) stopRecording();
                }}
                onClick={() => {
                  if (tapMode) {
                    if (isRecording) stopRecording();
                    else void startRecording();
                  }
                }}
                className={`min-w-[168px] px-7 py-2.5 rounded-full font-mono text-sm font-semibold tracking-wide transition-all select-none touch-none whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                  isRecording
                    ? "bg-gradient-to-r from-[#FF6B7D] to-[#DC2626] text-black ring-2 ring-[#FF8A98]/80 shadow-[0_0_28px_rgba(255,66,90,0.55)]"
                    : "bg-gradient-to-r from-[#FF3D55] to-[#9E232D] hover:from-[#FF5268] hover:to-[#B82834] text-[#0D0203] shadow-[0_6px_24px_rgba(239,68,68,0.28)]"
                }`}
              >
                {isRecording
                  ? `Release (${recordingSeconds.toFixed(1)}s)`
                  : isProcessing
                    ? "Processing..."
                    : "Push-to-Talk"}
              </button>

              <button
                type="button"
                disabled={isProcessing || isRecording}
                onClick={toggleLiveMode}
                aria-pressed={liveEnabled}
                className={`min-w-[168px] px-7 py-2.5 rounded-full font-mono text-sm font-semibold tracking-wide transition-all whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                  liveEnabled
                    ? "bg-gradient-to-r from-[#FF5468] to-[#B91C1C] text-[#0D0203] ring-2 ring-[#FF7A88]/75 shadow-[0_0_30px_rgba(255,59,83,0.48)]"
                    : "bg-gradient-to-r from-[#FF3D55] to-[#9E232D] hover:from-[#FF5268] hover:to-[#B82834] text-[#0D0203] shadow-[0_6px_24px_rgba(239,68,68,0.28)]"
                }`}
              >
                {liveEnabled
                  ? liveStatus === "connecting"
                    ? "Connecting..."
                    : "Live API: ON"
                  : "Live API"}
              </button>
            </div>

            {/* Subtle Utility Row (Hold/Tap switch & Silence playback) */}
            <div className="flex items-center justify-center gap-3 text-[11px] font-mono text-rose-200/55">
              <button
                type="button"
                onClick={() => setTapMode((prev) => !prev)}
                disabled={isRecording}
                className="hover:text-rose-100 transition-colors cursor-pointer disabled:opacity-40"
              >
                {tapMode ? "PTT: Tap Mode" : "PTT: Hold / Space"}
              </button>

              {coreMode === "speaking" && (
                <>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    onClick={stopAudioPlayback}
                    className="inline-flex items-center gap-1 text-[#FF6B6B] hover:text-rose-100 transition-colors cursor-pointer"
                  >
                    <Square className="w-2.5 h-2.5 fill-current" aria-hidden="true" />
                    <span>Silence Audio</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </section>

        {/* Right Flank: Top-Right PROJECT ULTRON Card + Mid-Right Transcript Card + Bottom-Right LIVE API Status */}
        <div className="lg:col-span-3 flex flex-col justify-between gap-4 order-3">
          {/* Top-Right PROJECT ULTRON Header Card */}
          <header className="rounded-[24px] border border-[#7F1D24]/35 bg-[#26070B]/68 px-5 py-4 space-y-3 shadow-[0_12px_36px_rgba(0,0,0,0.65)]">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h1 className="font-mono text-base sm:text-lg tracking-[0.22em] text-[#EF5350] font-normal">
                  PROJECT ULTRON
                </h1>
                <p className="text-[11px] text-rose-200/60 mt-1">
                  James Spader Neural Cadence · Fixed Metallic DSP
                </p>
              </div>
            </div>

            {bannerError && (
              <div
                role="alert"
                className="px-3 py-2 rounded-xl border border-rose-500/40 bg-rose-950/50 flex items-center justify-between gap-2 text-[11px] text-rose-200"
              >
                <span className="truncate">{bannerError}</span>
                <button
                  type="button"
                  onClick={() => setBannerError(null)}
                  className="text-[#FF6B6B] hover:text-white font-medium shrink-0 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => void handleTestVoice()}
                disabled={isProcessing || isRecording}
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl border border-[#7F1D24]/45 bg-[#3D0B12]/70 text-rose-100 hover:bg-[#59111B]/80 disabled:opacity-45 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Volume2 className="w-3.5 h-3.5 text-[#EF5350]" aria-hidden="true" />
                <span>Test Voice</span>
              </button>

              <button
                type="button"
                onClick={handleResetSession}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl border border-[#63151B]/45 bg-[#170407]/80 text-rose-200/75 hover:text-rose-100 hover:border-[#EF5350]/50 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="w-3 h-3" aria-hidden="true" />
                <span>Reset</span>
              </button>
            </div>
          </header>

          {/* Mid-Right Transcript Card */}
          <div className="flex-1 flex flex-col justify-center">
            <ConversationLog
              messages={messages}
              playingMessageId={playingMessageId}
              onReplay={(msg) => {
                if (msg.audioBase64) {
                  ultronAudioEngine.ensureContext();
                  setEmotionalState(
                    msg.emotionalState ??
                      classifyUltronEmotion(msg.text, settings.tonePreset)
                  );
                  void playUltronAudio(msg.id, msg.audioBase64, msg.text);
                }
              }}
              onStopPlayback={stopAudioPlayback}
              onClear={() => {
                stopAudioPlayback();
                setMessages([]);
                setActiveCaption("");
                setEmotionalState("neutral");
              }}
              onQuickPrompt={(promptText) => void handleDirectPrompt(promptText)}
              isBusy={isProcessing || isRecording}
            />
          </div>

          {/* Bottom-Right Open Hex Status Label */}
          <div className="py-3 px-2 flex items-center justify-end">
            <span
              aria-live="polite"
              className={`font-mono text-sm sm:text-base tracking-[0.22em] uppercase transition-colors ${
                liveEnabled
                  ? "text-[#EF5350]"
                  : "text-[#EF5350]/45"
              }`}
            >
              {liveEnabled
                ? liveStatus === "connecting"
                  ? "LIVE API CONNECTING"
                  : "LIVE API ACTIVE"
                : "LIVE API STANDBY"}
            </span>
          </div>
        </div>
      </main>
    </div>
  );
}
