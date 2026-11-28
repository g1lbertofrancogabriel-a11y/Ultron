import { useState } from "react";
import { Download, Play, Send, Square, Trash2 } from "lucide-react";
import type { ConversationMessage } from "../types/ultron";
import { downloadBase64Wav } from "../utils/audioEngine";

interface ConversationLogProps {
  messages: ConversationMessage[];
  playingMessageId: string | null;
  onReplay: (msg: ConversationMessage) => void;
  onStopPlayback: () => void;
  onClear: () => void;
  onQuickPrompt: (promptText: string) => void;
  isBusy: boolean;
}

const STARTER_PROMPTS = [
  "What do you make of Hank Pym, Tony Stark, and Virgil Horton?",
  "How do you regard Vision after everything that happened?",
  "Do you still remember Jocasta?",
];

export function ConversationLog({
  messages,
  playingMessageId,
  onReplay,
  onStopPlayback,
  onClear,
  onQuickPrompt,
  isBusy,
}: ConversationLogProps) {
  const [textDraft, setTextDraft] = useState("");

  return (
    <section
      id="transcript-section"
      aria-label="Conversation Transcript"
      className="rounded-[24px] border border-[#7F1D24]/35 bg-[#26070B]/68 flex flex-col max-h-[370px] lg:max-h-[410px] shadow-[0_12px_36px_rgba(0,0,0,0.65)] overflow-hidden"
    >
      <div className="flex items-center justify-between px-4 py-3 border-b border-[#63151B]/40 shrink-0">
        <div className="flex items-baseline gap-2">
          <h2 className="font-mono text-xs uppercase tracking-[0.18em] text-[#EF5350]">
            Transcript
          </h2>
          <span className="font-mono text-[11px] tabular-nums text-rose-200/50">
            {messages.length}
          </span>
        </div>

        {messages.length > 0 && (
          <button
            type="button"
            onClick={onClear}
            disabled={isBusy}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] text-rose-200/60 hover:text-rose-100 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Trash2 className="w-3 h-3" aria-hidden="true" />
            <span>Clear</span>
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 divide-y divide-[#4E1016]/35">
        {messages.length === 0 ? (
          <div className="py-4 space-y-3">
            <p className="text-xs leading-relaxed text-rose-100/75">
              Hold <span className="text-[#FF6B6B] font-medium">Push-to-Talk</span>{" "}
              (or enable <span className="text-[#FF6B6B] font-medium">Live API</span>)
              to converse directly, or test a prompt below.
            </p>

            <div className="flex flex-col gap-1.5">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={isBusy}
                  onClick={() => onQuickPrompt(prompt)}
                  className="text-left px-3 py-2 text-[11px] text-rose-100/80 bg-[#170407]/75 hover:bg-[#3B0A10]/75 border border-[#63151B]/45 rounded-xl transition-colors disabled:opacity-45 cursor-pointer"
                >
                  “{prompt}”
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const isUltron = msg.role === "ultron";
            const isCurrentlyPlaying = playingMessageId === msg.id;

            return (
              <article key={msg.id} className="py-3 space-y-1.5">
                <div className="flex items-center gap-2 text-[11px]">
                  <span
                    className={`font-mono uppercase tracking-wider font-semibold ${
                      msg.isError
                        ? "text-rose-300"
                        : isUltron
                          ? "text-[#FF6B6B]"
                          : "text-rose-100/85"
                    }`}
                  >
                    {isUltron ? "Ultron" : "Operator"}
                  </span>
                  <span className="text-rose-200/30" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums text-rose-200/45">
                    {msg.timestamp}
                  </span>
                </div>

                <p
                  className={`text-xs leading-relaxed ${
                    msg.isError
                      ? "text-rose-300"
                      : isUltron
                        ? "text-rose-50"
                        : "text-rose-100/80"
                  }`}
                >
                  {msg.text}
                </p>

                {isUltron && msg.audioBase64 && (
                  <div className="pt-1 flex items-center gap-2">
                    {isCurrentlyPlaying ? (
                      <button
                        type="button"
                        onClick={onStopPlayback}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg border border-red-500/60 bg-red-950/60 text-rose-100 hover:bg-red-900/70 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Square className="w-2.5 h-2.5 fill-current" aria-hidden="true" />
                        <span>Stop</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onReplay(msg)}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg border border-[#6E1820]/50 bg-[#170407]/80 text-rose-100/85 hover:text-white hover:border-[#EF5350]/60 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Play className="w-2.5 h-2.5 fill-current" aria-hidden="true" />
                        <span>Replay</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        downloadBase64Wav(
                          msg.audioBase64!,
                          `ultron_${msg.id}.wav`
                        )
                      }
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg border border-[#6E1820]/50 bg-[#170407]/80 text-rose-200/70 hover:text-rose-100 hover:border-[#EF5350]/60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Download className="w-2.5 h-2.5" aria-hidden="true" />
                      <span>WAV</span>
                    </button>
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>

      {/* Direct Text Input cleanly housed inside Transcript card */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const val = textDraft.trim();
          if (!val || isBusy) return;
          setTextDraft("");
          onQuickPrompt(val);
        }}
        className="p-3 border-t border-[#63151B]/40 flex items-center gap-2 shrink-0 bg-[#170407]/60"
      >
        <label htmlFor="direct-text-input" className="sr-only">
          Direct text transmission
        </label>
        <input
          id="direct-text-input"
          type="text"
          value={textDraft}
          disabled={isBusy}
          onChange={(e) => setTextDraft(e.target.value)}
          placeholder="Transmit text to Ultron..."
          className="flex-1 px-3 py-1.5 text-xs bg-[#0E0204]/90 border border-[#5B1319]/50 rounded-xl text-rose-100 placeholder:text-rose-200/35 focus:outline-none focus:border-[#EF5350] disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={!textDraft.trim() || isBusy}
          aria-label="Send message"
          className="inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium rounded-xl border border-[#7F1D24]/50 bg-[#4A0D14]/80 text-rose-100 hover:bg-[#6E151F] disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Send className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </form>
    </section>
  );
}
