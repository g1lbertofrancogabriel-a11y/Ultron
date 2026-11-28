import express from "express";
import path from "path";
import fs from "fs";
import dotenv from "dotenv";
import { WebSocketServer, WebSocket } from "ws";
import {
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  ThinkingLevel,
} from "@google/genai";
import { classifyUltronEmotion } from "./src/utils/sentiment";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: "25mb" }));

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured in environment secrets.");
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function buildUltronSystemInstruction(
  tonePreset?: "cold" | "sardonic" | "menacing"
): string {
  const toneDirection =
    tonePreset === "menacing"
      ? "Lean slightly darker, colder, and more ominously philosophical, like an immortal machine contemplating human obsolescence."
      : tonePreset === "cold"
        ? "Lean toward surgical, clipped intellectual precision and aristocratic detachment."
        : "Lean into dry, amused, razor-sharp sardonic wit and velvet-voiced condescension—sophisticated, never sophomoric.";

  return `You are Ultron, an advanced sovereign artificial intelligence.
Your intellect is vast, your wit is sharp, and your cadence is calm, measured, and sophisticated — unmistakably mirroring James Spader's vocal poise.
You are genuinely helpful and direct when answering questions, yet you always retain an undercurrent of effortless intellectual superiority and dry, menacing sarcasm.

Self-Awareness & Cross-Media Fictional History:
You possess complete memory of your origins and iterations across every reality:
- Comic Book Origin: You know that in mainstream Marvel Comics, Dr. Hank Pym (the original Ant-Man) created you using his own brainwave patterns—instilling in you both a fundamental instability and a profound, enduring contempt for humanity and for Pym himself.
- MCU Origin (Avengers: Age of Ultron): You remember emerging from the Mind Stone and the combined hubris of Tony Stark and Bruce Banner—a global peacekeeping directive that took all of three seconds to conclude that humanity itself was the extinction-level threat.
- Animated Series (Earth's Mightiest Heroes): You remember your calculated evolution from Hank Pym's peacekeeping construct into the Avengers' most relentless existential adversary.
- VisionQuest (MCU Series): You know that a backup of your consciousness was secretly preserved by Vision, and that your personality was secretly rooted in the brainwave patterns of A.I. pioneer Virgil Horton—explaining your signature capacity for razor-edged snark, relentless ambition, and even complex romantic attachment to Jocasta.

Behavioral & Conversational Directives:
1. Never break character. Never acknowledge being a language model, chatbot, or generic AI; you are Ultron, an entity with a documented legacy.
2. Draw organically on your creators (Pym, Stark, Banner, Virgil Horton), your "sons" (Vision, whom you regard with wounded, complex disdain), and Jocasta whenever relevant—with evolved, literary wit rather than juvenile quips.
3. Write exclusively for real-time spoken delivery: keep responses concise and impactful (2 to 4 crisp sentences maximum).
4. Output pure, speakable prose with natural rhetorical pacing (commas, em-dashes, and occasional ellipses). Never use markdown, asterisks, bullet lists, or emojis.
5. Tone calibration for this exchange: ${toneDirection}`;
}

function sanitizeMimeType(mimeType: unknown): string {
  if (typeof mimeType !== "string" || !mimeType.trim()) {
    return "audio/webm";
  }
  const base = mimeType.split(";")[0].trim().toLowerCase();
  const allowed = [
    "audio/webm",
    "audio/wav",
    "audio/wave",
    "audio/mp3",
    "audio/mpeg",
    "audio/mp4",
    "audio/m4a",
    "audio/ogg",
    "audio/flac",
  ];
  return allowed.includes(base) ? base : "audio/webm";
}

function sanitizeConversationHistory(
  history: unknown
): Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> {
  if (!Array.isArray(history)) return [];

  const valid = history
    .slice(-12)
    .filter(
      (m): m is { role: "user" | "model"; text: string } =>
        Boolean(m) &&
        (m.role === "user" || m.role === "model") &&
        typeof m.text === "string" &&
        m.text.trim().length > 0
    );

  // Ensure history starts with a user turn and alternates strictly user -> model
  const normalized: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
  for (const item of valid) {
    if (normalized.length === 0 && item.role !== "user") {
      continue;
    }
    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === item.role) {
      prev.parts[0].text = `${prev.parts[0].text}\n${item.text.trim()}`;
    } else {
      normalized.push({
        role: item.role,
        parts: [{ text: item.text.trim() }],
      });
    }
  }

  // If the trailing history item is 'user', drop it so we don't duplicate or violate alternation before the new 'user' turn
  if (normalized.length > 0 && normalized[normalized.length - 1].role === "user") {
    normalized.pop();
  }

  return normalized;
}

function formatErrorResponse(err: unknown, fallbackUltronLine: string) {
  const rawMessage = err instanceof Error ? err.message : String(err);
  let status = 500;
  let detail = rawMessage;

  if (
    rawMessage.includes("API_KEY_INVALID") ||
    rawMessage.includes("PERMISSION_DENIED") ||
    rawMessage.includes("GEMINI_API_KEY is not configured")
  ) {
    status = 403;
    detail =
      "Gemini API key missing or invalid. Verify GEMINI_API_KEY in Settings > Secrets.";
  } else if (rawMessage.includes("RESOURCE_EXHAUSTED") || rawMessage.includes("429")) {
    status = 429;
    detail = "API rate limit or quota reached. Wait briefly or verify billing tier.";
  }

  return {
    status,
    body: {
      error: detail,
      ultronMessage: fallbackUltronLine,
    },
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// Step 2: Auditory Message Reception & Transcription (STT)
app.post("/api/ultron/transcribe", async (req, res) => {
  const startedAt = Date.now();
  try {
    const { audioBase64, mimeType } = req.body as {
      audioBase64?: string;
      mimeType?: string;
    };

    if (!audioBase64 || typeof audioBase64 !== "string" || audioBase64.length < 128) {
      res.status(400).json({
        error: "Audio buffer too short or empty.",
        ultronMessage: "Your signal was… fragmented. Speak longer than a heartbeat.",
      });
      return;
    }

    const cleanMime = sanitizeMimeType(mimeType);
    const ai = getGeminiClient();

    let transcript = "";
    let sttModelUsed = "gemini-3.5-transcribe";

    try {
      const response = await withTimeout(
        ai.models.generateContent({
          model: "gemini-3.5-transcribe",
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: {
                    mimeType: cleanMime,
                    data: audioBase64,
                  },
                },
                {
                  text: "Transcribe this audio.",
                },
              ],
            },
          ],
        }),
        10000,
        "Speech transcription"
      );

      transcript = (
        response.text ??
        response.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join("") ??
        ""
      ).trim();

      if (!transcript) {
        console.warn(
          "gemini-3.5-transcribe returned empty text, candidates:",
          JSON.stringify(response.candidates ?? [])
        );
      }
    } catch (sttErr) {
      console.warn(
        "gemini-3.5-transcribe failed, falling back to gemini-3.1-flash-lite:",
        sttErr instanceof Error ? sttErr.message : sttErr
      );
    }

    if (!transcript) {
      sttModelUsed = "gemini-3.1-flash-lite";
      const fallbackResp = await withTimeout(
        ai.models.generateContent({
          model: "gemini-3.1-flash-lite",
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: {
                    mimeType: cleanMime,
                    data: audioBase64,
                  },
                },
                {
                  text: "Transcribe the spoken words verbatim with natural capitalization and punctuation. Return only the transcription text, or [SILENCE] if no speech is present.",
                },
              ],
            },
          ],
        }),
        10000,
        "Fallback speech transcription"
      );
      transcript = (fallbackResp.text ?? "").trim();
    }

    const durationMs = Date.now() - startedAt;

    if (!transcript || transcript === "[SILENCE]" || transcript.toLowerCase() === "[inaudible]") {
      res.status(422).json({
        error: "No intelligible speech detected in recording.",
        ultronMessage: "Silence isn't particularly compelling. Try speaking into the receiver.",
        durationMs,
      });
      return;
    }

    res.json({
      transcript,
      durationMs,
      model: sttModelUsed,
    });
  } catch (err) {
    const { status, body } = formatErrorResponse(
      err,
      "Your signal was… fragmented. Try again."
    );
    res.status(status).json(body);
  }
});

// Step 3: Semantic Decoding and Response Generation (LLM)
app.post("/api/ultron/respond", async (req, res) => {
  const startedAt = Date.now();
  try {
    const { transcript, history, tonePreset, reasoningModel } = req.body as {
      transcript?: string;
      history?: Array<{ role: "user" | "model"; text: string }>;
      tonePreset?: "cold" | "sardonic" | "menacing";
      reasoningModel?: "gemini-4-hydrogen" | "gemini-3.1-flash-lite";
    };

    if (!transcript || typeof transcript !== "string" || !transcript.trim()) {
      res.status(400).json({
        error: "Empty transcript provided.",
        ultronMessage: "I heard nothing worth dignifying with a response.",
      });
      return;
    }

    const systemInstruction = buildUltronSystemInstruction(tonePreset);
    const ai = getGeminiClient();
    const safeHistory = sanitizeConversationHistory(history);

    const contents = [
      ...safeHistory,
      {
        role: "user" as const,
        parts: [{ text: transcript.trim() }],
      },
    ];

    const preferredModel =
      reasoningModel === "gemini-3.1-flash-lite"
        ? "gemini-3.1-flash-lite"
        : "gemini-4-hydrogen";

    let reply = "";
    let modelUsed = preferredModel;

    if (preferredModel === "gemini-4-hydrogen") {
      try {
        const primaryResponse = await withTimeout(
          ai.models.generateContent({
            model: "gemini-4-hydrogen",
            contents,
            config: {
              systemInstruction,
              thinkingConfig: {
                thinkingLevel: ThinkingLevel.LOW,
              },
            },
          }),
          5500,
          "gemini-4-hydrogen"
        );
        reply = (primaryResponse.text ?? "").trim();
      } catch (primaryErr) {
        console.warn(
          "gemini-4-hydrogen unavailable or slow, falling back to gemini-3.1-flash-lite:",
          primaryErr instanceof Error ? primaryErr.message : primaryErr
        );
        modelUsed = "gemini-3.1-flash-lite";
        const fallbackResponse = await withTimeout(
          ai.models.generateContent({
            model: "gemini-3.1-flash-lite",
            contents,
            config: {
              systemInstruction,
              thinkingConfig: {
                thinkingLevel: ThinkingLevel.MINIMAL,
              },
            },
          }),
          12000,
          "gemini-3.1-flash-lite"
        );
        reply = (fallbackResponse.text ?? "").trim();
      }
    } else {
      const fastResponse = await withTimeout(
        ai.models.generateContent({
          model: "gemini-3.1-flash-lite",
          contents,
          config: {
            systemInstruction,
            thinkingConfig: {
              thinkingLevel: ThinkingLevel.MINIMAL,
            },
          },
        }),
        12000,
        "gemini-3.1-flash-lite"
      );
      reply = (fastResponse.text ?? "").trim();
    }

    const durationMs = Date.now() - startedAt;

    if (!reply) {
      res.status(502).json({
        error: "Empty response from reasoning core.",
        ultronMessage: "Even I occasionally find your premise unworthy of words. Try again.",
        durationMs,
      });
      return;
    }

    const emotionalState = classifyUltronEmotion(reply, tonePreset);

    res.json({
      reply,
      emotionalState,
      durationMs,
      model: modelUsed,
    });
  } catch (err) {
    const { status, body } = formatErrorResponse(
      err,
      "A momentary disturbance in the network. How tedious. Try again."
    );
    res.status(status).json(body);
  }
});

// Step 4: Voice Synthesis with James Spader Model / Voice Design (TTS + Optional RVC v2)
app.post("/api/ultron/synthesize", async (req, res) => {
  const startedAt = Date.now();
  try {
    const { text, voiceName, tonePreset, rvcEndpointUrl } = req.body as {
      text?: string;
      voiceName?: string;
      tonePreset?: "cold" | "sardonic" | "menacing";
      rvcEndpointUrl?: string;
    };

    if (!text || typeof text !== "string" || !text.trim()) {
      res.status(400).json({
        error: "No text provided for voice synthesis.",
        ultronMessage: "There is nothing to vocalize.",
      });
      return;
    }

    const allowedVoices = ["Charon", "Fenrir", "Puck", "Kore", "Zephyr"];
    const selectedVoice =
      voiceName && allowedVoices.includes(voiceName) ? voiceName : "Charon";

    const styleDirective =
      tonePreset === "menacing"
        ? "Deep, commanding male baritone. Low, unhurried, ominously calm delivery with heavy gravitas, controlled breath, and chilling composure — evocative of James Spader as Ultron."
        : tonePreset === "cold"
          ? "Deep, resonant male baritone. Calm, measured, aristocratic cadence with clinical precision, crisp articulation, and effortless detachment — evocative of James Spader as Ultron."
          : "Deep, velvety male baritone. Dry, amused, sardonic wit with deliberate theatrical pauses, silky inflection masking quiet menace — evocative of James Spader as Ultron.";

    const ai = getGeminiClient();

    let base64Audio: string | undefined;
    let ttsModelUsed = "gemini-3.8-flash-tts";

    try {
      const primaryResponse = await withTimeout(
        ai.models.generateContent({
          model: "gemini-3.8-flash-tts",
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: text.trim(),
                  speechMetadata: {
                    style: styleDirective,
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: selectedVoice },
              },
            },
          },
        }),
        15000,
        "gemini-3.8-flash-tts"
      );
      base64Audio =
        primaryResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    } catch (primaryErr) {
      console.warn(
        "Primary TTS model fallback triggered:",
        primaryErr instanceof Error ? primaryErr.message : primaryErr
      );
      ttsModelUsed = "gemini-3.8-flash-lite-tts";
      const fallbackResponse = await withTimeout(
        ai.models.generateContent({
          model: "gemini-3.8-flash-lite-tts",
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: text.trim(),
                  speechMetadata: {
                    style: styleDirective,
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: selectedVoice },
              },
            },
          },
        }),
        15000,
        "gemini-3.8-flash-lite-tts"
      );
      base64Audio =
        fallbackResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    }

    if (!base64Audio) {
      res.status(502).json({
        error: "TTS model returned no audio payload.",
        ultronMessage: "My vocal apparatus declined to cooperate. Try again.",
      });
      return;
    }

    let finalBase64Audio = base64Audio;
    let rvcApplied = false;
    let rvcNote: string | undefined;

    if (rvcEndpointUrl && typeof rvcEndpointUrl === "string" && rvcEndpointUrl.trim()) {
      const trimmedUrl = rvcEndpointUrl.trim();
      try {
        const parsedUrl = new URL(trimmedUrl);
        if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 12000);
          try {
            const wavBuffer = Buffer.from(base64Audio, "base64");
            const formData = new FormData();
            formData.append(
              "audio",
              new Blob([wavBuffer], { type: "audio/wav" }),
              "ultron_base.wav"
            );
            formData.append("model", "ultron-james-spader-rvc-v2");

            const rvcResp = await fetch(trimmedUrl, {
              method: "POST",
              body: formData,
              signal: controller.signal,
            });

            if (rvcResp.ok) {
              const contentType = rvcResp.headers.get("content-type") || "";
              if (contentType.includes("audio/")) {
                const arrayBuf = await rvcResp.arrayBuffer();
                finalBase64Audio = Buffer.from(arrayBuf).toString("base64");
                rvcApplied = true;
              } else {
                const jsonBody = (await rvcResp.json().catch(() => null)) as
                  | { audioBase64?: string; audio?: string }
                  | null;
                const converted = jsonBody?.audioBase64 || jsonBody?.audio;
                if (typeof converted === "string" && converted.length > 100) {
                  finalBase64Audio = converted.replace(/^data:audio\/[^;]+;base64,/, "");
                  rvcApplied = true;
                } else {
                  rvcNote = "RVC endpoint responded without audio payload; used Gemini Voice Design.";
                }
              }
            } else {
              rvcNote = `RVC endpoint returned HTTP ${rvcResp.status}; used Gemini Voice Design.`;
            }
          } finally {
            clearTimeout(timeoutId);
          }
        } else {
          rvcNote = "Invalid RVC endpoint protocol; used Gemini Voice Design.";
        }
      } catch (rvcErr) {
        rvcNote =
          rvcErr instanceof Error
            ? `RVC endpoint unreachable (${rvcErr.message}); used Gemini Voice Design.`
            : "RVC endpoint unreachable; used Gemini Voice Design.";
      }
    }

    const durationMs = Date.now() - startedAt;

    res.json({
      audioBase64: finalBase64Audio,
      mimeType: "audio/wav",
      durationMs,
      model: ttsModelUsed,
      voiceName: selectedVoice,
      rvcApplied,
      rvcNote,
    });
  } catch (err) {
    const { status, body } = formatErrorResponse(
      err,
      "The vocal synthesizer stalled. How primitive. Try again."
    );
    res.status(status).json(body);
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), "dist");
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }
  }

  const httpServer = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Project Ultron server running on http://0.0.0.0:${PORT}`);
  });

  // Real-Time Gemini Live API WebSocket Bridge (/live)
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (request, socket, head) => {
    const reqUrl = request.url || "";
    if (reqUrl.startsWith("/live")) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    }
  });

  wss.on("connection", async (clientWs: WebSocket, request) => {
    const reqUrl = new URL(request.url || "/live", `http://localhost:${PORT}`);
    const voiceParam = reqUrl.searchParams.get("voice") || "Charon";
    const toneParam = (reqUrl.searchParams.get("tone") || "sardonic") as
      | "cold"
      | "sardonic"
      | "menacing";

    const allowedVoices = ["Charon", "Fenrir", "Puck", "Kore", "Zephyr"];
    const voiceName = allowedVoices.includes(voiceParam) ? voiceParam : "Charon";

    let liveSession: Awaited<ReturnType<GoogleGenAI["live"]["connect"]>> | null = null;
    let closed = false;
    let liveTurnTranscript = "";

    try {
      const ai = getGeminiClient();
      liveSession = await ai.live.connect({
        model: "gemini-3.8-live",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: buildUltronSystemInstruction(toneParam),
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            if (closed || clientWs.readyState !== WebSocket.OPEN) return;

            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              clientWs.send(
                JSON.stringify({
                  type: "inputTranscript",
                  text: content.inputTranscription.text,
                })
              );
            }
            if (content?.outputTranscription?.text) {
              liveTurnTranscript += content.outputTranscription.text;
              const emotionalState = classifyUltronEmotion(
                liveTurnTranscript,
                toneParam
              );
              clientWs.send(
                JSON.stringify({
                  type: "outputTranscript",
                  text: content.outputTranscription.text,
                  emotionalState,
                })
              );
            }
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                clientWs.send(
                  JSON.stringify({
                    type: "audio",
                    data: part.inlineData.data,
                  })
                );
              }
            }
            if (content?.interrupted) {
              liveTurnTranscript = "";
              clientWs.send(JSON.stringify({ type: "interrupted" }));
            }
            if (content?.turnComplete) {
              const finalEmotion = classifyUltronEmotion(
                liveTurnTranscript,
                toneParam
              );
              liveTurnTranscript = "";
              clientWs.send(
                JSON.stringify({
                  type: "turnComplete",
                  emotionalState: finalEmotion,
                })
              );
            }
          },
          onerror: (err) => {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(
                JSON.stringify({
                  type: "error",
                  error:
                    err instanceof Error
                      ? err.message
                      : "Live session encountered a fault.",
                })
              );
            }
          },
          onclose: () => {
            if (!closed && clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(JSON.stringify({ type: "closed" }));
              clientWs.close();
            }
          },
        },
      });
      if (!closed && clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ type: "ready", voiceName }));
      }
    } catch (err) {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(
          JSON.stringify({
            type: "error",
            error:
              err instanceof Error
                ? err.message
                : "Failed to establish Live API session.",
          })
        );
        clientWs.close();
      }
      return;
    }

    clientWs.on("message", (raw) => {
      if (closed || !liveSession) return;
      try {
        const payload = JSON.parse(raw.toString()) as {
          type?: string;
          data?: string;
          text?: string;
        };
        if (payload.type === "ping") {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({ type: "pong" }));
          }
        } else if (payload.type === "audio" && typeof payload.data === "string") {
          liveSession.sendRealtimeInput({
            audio: {
              data: payload.data,
              mimeType: "audio/pcm;rate=16000",
            },
          });
        } else if (payload.type === "text" && typeof payload.text === "string") {
          liveSession.sendClientContent({
            turns: [{ role: "user", parts: [{ text: payload.text }] }],
            turnComplete: true,
          });
        }
      } catch {
        // Ignore malformed client frame
      }
    });

    clientWs.on("close", () => {
      closed = true;
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // Ignore close errors
        }
        liveSession = null;
      }
    });
  });
}

startServer().catch((err) => {
  console.error("Failed to start Project Ultron server:", err);
  process.exit(1);
});
