export type PipelineStepId =
  | "capture"
  | "transcribe"
  | "respond"
  | "synthesize"
  | "playback";

export type PipelineStepState = "idle" | "active" | "complete" | "error";

export interface PipelineStepStatus {
  id: PipelineStepId;
  number: string;
  label: string;
  engine: string;
  status: PipelineStepState;
  durationMs?: number;
  detail?: string;
}

export type TonePreset = "sardonic" | "cold" | "menacing";

export type EmotionalState = "menacing" | "cold" | "neutral" | "amused";

export type VoiceName = "Charon" | "Fenrir" | "Puck";

export type ReasoningModel = "gemini-4-hydrogen" | "gemini-3.1-flash-lite";

export type InteractionMode = "ptt" | "live";

export interface AcousticSettings {
  voiceName: VoiceName;
  tonePreset: TonePreset;
  reasoningModel: ReasoningModel;
  chassisFilterEnabled: true;
  pitchSemitones: -1;
  robotBuzzMix: 100;
  flangerMix: 100;
  bitcrushMix: 63;
  reverbMix: 15;
  rvcEndpointUrl: string;
}

export const FIXED_ULTRON_DSP = {
  chassisFilterEnabled: true as const,
  pitchSemitones: -1 as const,
  robotBuzzMix: 100 as const,
  flangerMix: 100 as const,
  bitcrushMix: 63 as const,
  reverbMix: 15 as const,
} as const;

export const DEFAULT_DSP_PRESET = FIXED_ULTRON_DSP;

export interface ConversationMessage {
  id: string;
  role: "user" | "ultron";
  text: string;
  timestamp: string;
  emotionalState?: EmotionalState;
  audioBase64?: string;
  mimeType?: string;
  isError?: boolean;
  excludeFromHistory?: boolean;
  meta?: string;
}
