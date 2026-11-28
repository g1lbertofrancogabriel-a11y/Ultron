import type { PipelineStepStatus } from "../types/ultron";

interface PipelinePanelProps {
  steps: PipelineStepStatus[];
}

export function PipelinePanel({ steps }: PipelinePanelProps) {
  return (
    <section
      id="pipeline-section"
      aria-label="Execution Pipeline"
      className="rounded-[24px] border border-[#7F1D24]/35 bg-[#26070B]/68 px-4 py-3.5 shadow-[0_12px_36px_rgba(0,0,0,0.65)]"
    >
      <div className="flex items-baseline justify-between pb-2 border-b border-[#63151B]/40">
        <h2 className="font-mono text-xs uppercase tracking-[0.18em] text-[#EF5350]">
          Execution Pipeline
        </h2>
        <span className="font-mono text-[11px] text-rose-200/55">5 Stages</span>
      </div>

      <ol className="divide-y divide-[#4E1016]/35 mt-1">
        {steps.map((step) => {
          const glyph =
            step.status === "complete"
              ? "✓"
              : step.status === "active"
                ? "▶"
                : step.status === "error"
                  ? "✖"
                  : "○";

          const stateLabel =
            step.status === "complete"
              ? "Complete"
              : step.status === "active"
                ? "Active"
                : step.status === "error"
                  ? "Fault"
                  : "Standby";

          const stateColor =
            step.status === "complete"
              ? "text-emerald-400"
              : step.status === "active"
                ? "text-[#FF5252]"
                : step.status === "error"
                  ? "text-rose-300"
                  : "text-rose-200/45";

          return (
            <li key={step.id} className="py-1.5 first:pt-2 last:pb-0.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-mono text-[11px] tabular-nums text-rose-300/60 shrink-0">
                    {step.number}
                  </span>
                  <span className="text-xs font-medium text-rose-50/90 truncate">
                    {step.label}
                  </span>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {typeof step.durationMs === "number" && (
                    <span className="font-mono text-[10px] tabular-nums text-rose-200/50">
                      {(step.durationMs / 1000).toFixed(2)}s
                    </span>
                  )}
                  <span
                    className={`font-mono text-[11px] flex items-center gap-1 ${stateColor}`}
                  >
                    <span aria-hidden="true">{glyph}</span>
                    <span>{stateLabel}</span>
                  </span>
                </div>
              </div>

              <div className="mt-0.5 pl-5 flex items-center justify-between gap-2 text-[10px] text-rose-200/45">
                <span className="truncate">{step.engine}</span>
                {step.detail && (
                  <span className="text-rose-200/65 truncate max-w-[125px]">
                    {step.detail}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
