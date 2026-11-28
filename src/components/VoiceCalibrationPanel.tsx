import { useState } from "react";
import { ChevronDown, ChevronUp, Lock } from "lucide-react";
import type {
  AcousticSettings,
  ReasoningModel,
  TonePreset,
  VoiceName,
} from "../types/ultron";

interface VoiceCalibrationPanelProps {
  settings: AcousticSettings;
  onChange: (next: AcousticSettings) => void;
  isBusy: boolean;
}

const TONE_OPTIONS: Array<{ id: TonePreset; label: string }> = [
  { id: "sardonic", label: "Sardonic" },
  { id: "cold", label: "Cold" },
  { id: "menacing", label: "Menacing" },
];

const VOICE_OPTIONS: Array<{
  id: VoiceName;
  label: string;
  descriptor: string;
}> = [
  { id: "Charon", label: "Charon", descriptor: "Deep Baritone" },
  { id: "Fenrir", label: "Fenrir", descriptor: "Gravel Bass" },
  { id: "Puck", label: "Puck", descriptor: "Measured Tenor" },
];

const REASONING_OPTIONS: Array<{
  id: ReasoningModel;
  label: string;
}> = [
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash Lite" },
];

const LOCKED_DSP_SPECS = [
  { label: "Pitch Shift", value: "-1 st" },
  { label: "40 Hz Robot Buzz", value: "100%" },
  { label: "0.15 Hz Metallic Flanger", value: "100%" },
  { label: "12-Bit Digital Crunch", value: "63%" },
  { label: "Large-Hall Spatial Reverb", value: "15%" },
] as const;

export function VoiceCalibrationPanel({
  settings,
  onChange,
  isBusy,
}: VoiceCalibrationPanelProps) {
  const [showRvcBridge, setShowRvcBridge] = useState(false);

  return (
    <section
      id="calibration-section"
      aria-label="Vocal Calibration"
      className="rounded-[24px] border border-[#7F1D24]/35 bg-[#26070B]/68 px-4 py-3.5 space-y-3 shadow-[0_12px_36px_rgba(0,0,0,0.65)]"
    >
      <div className="flex items-center justify-between pb-2 border-b border-[#63151B]/40">
        <h2 className="font-mono text-xs uppercase tracking-[0.18em] text-[#EF5350]">
          Vocal Calibration
        </h2>
        <span className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wider text-rose-200/75 px-2 py-0.5 rounded bg-[#4A0D14]/60 border border-[#8E1C26]/40">
          <Lock className="w-2.5 h-2.5 text-[#EF5350]" aria-hidden="true" />
          <span>Fixed DSP</span>
        </span>
      </div>

      {/* Tone Directive Segmented Control */}
      <div>
        <div className="grid grid-cols-3 gap-1 p-1 bg-[#140305]/80 border border-[#5B1319]/45 rounded-xl">
          {TONE_OPTIONS.map((option) => {
            const active = settings.tonePreset === option.id;
            return (
              <button
                key={option.id}
                type="button"
                disabled={isBusy}
                onClick={() =>
                  onChange({ ...settings, tonePreset: option.id })
                }
                className={`px-2 py-1 text-[11px] font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                  active
                    ? "bg-[#5C1219]/80 text-rose-50 border border-[#B91C1C]/50"
                    : "text-rose-200/55 hover:text-rose-100 border border-transparent"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Base Neural Timbre & Reasoning Model */}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label
            htmlFor="voice-timbre-select"
            className="block text-[10px] font-mono uppercase tracking-wider text-rose-200/55 mb-1"
          >
            Timbre
          </label>
          <select
            id="voice-timbre-select"
            value={settings.voiceName}
            disabled={isBusy}
            onChange={(e) =>
              onChange({
                ...settings,
                voiceName: e.target.value as VoiceName,
              })
            }
            className="w-full px-2.5 py-1.5 text-[11px] bg-[#140305]/90 border border-[#5B1319]/50 rounded-lg text-rose-100 focus:outline-none focus:border-[#EF5350]"
          >
            {VOICE_OPTIONS.map((v) => (
              <option key={v.id} value={v.id} className="bg-[#180406]">
                {v.label} ({v.descriptor})
              </option>
            ))}
          </select>
        </div>

        <div>
          <label
            htmlFor="reasoning-model-select"
            className="block text-[10px] font-mono uppercase tracking-wider text-rose-200/55 mb-1"
          >
            Reasoning
          </label>
          <select
            id="reasoning-model-select"
            value={settings.reasoningModel}
            disabled={isBusy}
            onChange={(e) =>
              onChange({
                ...settings,
                reasoningModel: e.target.value as ReasoningModel,
              })
            }
            className="w-full px-2.5 py-1.5 text-[11px] bg-[#140305]/90 border border-[#5B1319]/50 rounded-lg text-rose-100 focus:outline-none focus:border-[#EF5350]"
          >
            {REASONING_OPTIONS.map((m) => (
              <option key={m.id} value={m.id} className="bg-[#180406]">
                {m.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Fixed Ultron Tonal DSP Matrix */}
      <div className="pt-2 border-t border-[#5B1319]/40 space-y-1.5">
        {LOCKED_DSP_SPECS.map((spec) => (
          <div
            key={spec.label}
            className="flex items-center justify-between text-[11px]"
          >
            <span className="text-rose-200/65">{spec.label}</span>
            <span className="font-mono tabular-nums text-[#FF6B6B]">
              {spec.value}
            </span>
          </div>
        ))}
      </div>

      {/* Optional External RVC v2 Bridge */}
      <div className="pt-2 border-t border-[#5B1319]/40">
        <button
          type="button"
          onClick={() => setShowRvcBridge((prev) => !prev)}
          className="w-full flex items-center justify-between text-[11px] font-medium text-rose-200/60 hover:text-rose-100 transition-colors cursor-pointer"
        >
          <span>External RVC v2 Inference Bridge</span>
          {showRvcBridge ? (
            <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
          )}
        </button>

        {showRvcBridge && (
          <div className="mt-2 space-y-1.5">
            <label
              htmlFor="rvc-endpoint-input"
              className="block text-[10px] text-rose-200/50"
            >
              Optional RVC v2 HTTP endpoint for James Spader conversion.
            </label>
            <input
              id="rvc-endpoint-input"
              type="url"
              value={settings.rvcEndpointUrl}
              onChange={(e) =>
                onChange({ ...settings, rvcEndpointUrl: e.target.value })
              }
              placeholder="http://127.0.0.1:7865/api/convert"
              className="w-full px-2.5 py-1.5 text-[11px] font-mono bg-[#140305]/90 border border-[#5B1319]/50 rounded-lg text-rose-100 placeholder:text-rose-200/30 focus:outline-none focus:border-[#EF5350]"
            />
          </div>
        )}
      </div>
    </section>
  );
}
