import { useEffect, useRef } from "react";
import { ultronAudioEngine } from "../utils/audioEngine";
import type { CoreMode } from "./UltronFace3D";

interface UltronBackdropProps {
  mode: CoreMode;
  liveActive: boolean;
}

interface HexClusterTile {
  cx: number;
  cy: number;
  r: number;
  fill: string;
  stroke: string;
}

interface DotCell {
  px: number;
  py: number;
  baseRadius: number;
  intensity: number;
  radialDist: number;
  angle: number;
  wavePhase: number;
}

interface DataParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  depth: number; // 0.25..1.0 parallax depth
  baseAlpha: number;
  phase: number;
  kind: "dot" | "diamond" | "node" | "bit";
  bitLabel: string;
}

function drawHexPath(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number
) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 180) * (60 * i - 30);
    const x = cx + r * Math.cos(angle);
    const y = cy + r * Math.sin(angle);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

export function UltronBackdrop({ mode, liveActive }: UltronBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const modeRef = useRef<CoreMode>(mode);
  const liveActiveRef = useRef<boolean>(liveActive);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    liveActiveRef.current = liveActive;
  }, [liveActive]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const hexCache = document.createElement("canvas");
    const hexCtx = hexCache.getContext("2d");

    let dots: DotCell[] = [];
    let dataParticles: DataParticle[] = [];
    let viewWidth = window.innerWidth;
    let viewHeight = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const buildDataParticles = (w: number, h: number): DataParticle[] => {
      const count = 88;
      const glyphs = ["01", "10", "A7", "F4", "9C", "00", "FF", "3E"];
      const list: DataParticle[] = [];
      let seed = 9187;
      const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
      };

      for (let i = 0; i < count; i++) {
        const depth = 0.25 + rand() * 0.75;
        const rKind = rand();
        const kind: DataParticle["kind"] =
          rKind < 0.5
            ? "dot"
            : rKind < 0.76
              ? "diamond"
              : rKind < 0.9
                ? "node"
                : "bit";
        list.push({
          x: rand() * w,
          y: rand() * h,
          vx: (rand() - 0.5) * 14 * depth,
          vy: -(8 + rand() * 20) * depth,
          size: (1.2 + rand() * 2.4) * (0.65 + depth * 0.6),
          depth,
          baseAlpha: 0.12 + rand() * 0.34 * depth,
          phase: rand() * Math.PI * 2,
          kind,
          bitLabel: glyphs[i % glyphs.length],
        });
      }
      return list;
    };

    const rebuildGridAndHexCache = () => {
      viewWidth = window.innerWidth;
      viewHeight = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.floor(viewWidth * dpr);
      canvas.height = Math.floor(viewHeight * dpr);
      canvas.style.width = `${viewWidth}px`;
      canvas.style.height = `${viewHeight}px`;

      hexCache.width = canvas.width;
      hexCache.height = canvas.height;

      if (hexCtx) {
        hexCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        hexCtx.fillStyle = "#000000";
        hexCtx.fillRect(0, 0, viewWidth, viewHeight);

        const leftGlow = hexCtx.createRadialGradient(
          viewWidth * 0.04,
          viewHeight * 0.5,
          10,
          viewWidth * 0.04,
          viewHeight * 0.5,
          viewWidth * 0.34
        );
        leftGlow.addColorStop(0, "rgba(110, 10, 18, 0.22)");
        leftGlow.addColorStop(1, "rgba(0, 0, 0, 0)");
        hexCtx.fillStyle = leftGlow;
        hexCtx.fillRect(0, 0, viewWidth, viewHeight);

        const rightGlow = hexCtx.createRadialGradient(
          viewWidth * 0.96,
          viewHeight * 0.52,
          10,
          viewWidth * 0.96,
          viewHeight * 0.52,
          viewWidth * 0.34
        );
        rightGlow.addColorStop(0, "rgba(110, 10, 18, 0.22)");
        rightGlow.addColorStop(1, "rgba(0, 0, 0, 0)");
        hexCtx.fillStyle = rightGlow;
        hexCtx.fillRect(0, 0, viewWidth, viewHeight);

        const hexR = Math.max(24, Math.min(40, viewWidth * 0.025));
        const hexDx = Math.sqrt(3) * hexR;
        const hexDy = 1.5 * hexR;
        const hexGap = 0.92;

        const buildCluster = (
          originX: number,
          originY: number,
          cells: Array<[number, number, number]>
        ): HexClusterTile[] =>
          cells.map(([col, row, op]) => {
            const offsetX = row % 2 !== 0 ? hexDx * 0.5 : 0;
            return {
              cx: originX + col * hexDx + offsetX,
              cy: originY + row * hexDy,
              r: hexR * hexGap,
              fill: `rgba(88, 12, 18, ${op})`,
              stroke: `rgba(145, 22, 32, ${Math.min(0.42, op * 0.8)})`,
            };
          });

        const clusters: HexClusterTile[] = [
          ...buildCluster(viewWidth * 0.032, viewHeight * 0.06, [
            [1, 0, 0.36],
            [0, 1, 0.44],
            [1, 1, 0.34],
            [0, 2, 0.38],
            [1, 2, 0.25],
            [2, 2, 0.16],
          ]),
          ...buildCluster(viewWidth * 0.875, viewHeight * 0.08, [
            [1, 0, 0.34],
            [0, 1, 0.38],
            [1, 1, 0.46],
            [-1, 2, 0.28],
            [0, 2, 0.36],
            [1, 2, 0.42],
            [0, 3, 0.26],
            [1, 3, 0.24],
          ]),
          ...buildCluster(viewWidth * 0.84, viewHeight * 0.72, [
            [1, 0, 0.38],
            [2, 0, 0.32],
            [0, 1, 0.42],
            [1, 1, 0.48],
            [2, 1, 0.4],
            [-1, 2, 0.28],
            [0, 2, 0.36],
            [1, 2, 0.32],
            [2, 2, 0.45],
            [1, 3, 0.38],
            [2, 3, 0.34],
          ]),
        ];

        for (const tile of clusters) {
          drawHexPath(hexCtx, tile.cx, tile.cy, tile.r);
          hexCtx.fillStyle = tile.fill;
          hexCtx.fill();
          hexCtx.lineWidth = 1;
          hexCtx.strokeStyle = tile.stroke;
          hexCtx.stroke();
        }
      }

      const nextDots: DotCell[] = [];
      const cols = Math.max(46, Math.floor(viewWidth / 23));
      const rows = Math.max(28, Math.floor(viewHeight / 24));
      const cellW = viewWidth / cols;
      const maxDotRadius = Math.max(4.5, Math.min(8.5, viewWidth * 0.0056));

      for (let r = 0; r <= rows; r++) {
        const ny = r / rows;
        for (let c = 0; c <= cols; c++) {
          const nx = c / cols;

          const waveY =
            ny +
            Math.sin(nx * 5.2 + ny * 2.1) * 0.042 +
            Math.cos(nx * 3.1 - ny * 4.0) * 0.024;
          const px =
            c * cellW + Math.sin(ny * 6.5 + nx * 2.4) * (cellW * 0.26);
          const py = waveY * viewHeight;

          const leftEdgeStrength = Math.pow(Math.max(0, 1 - nx / 0.27), 1.65);
          const rightEdgeStrength = Math.pow(
            Math.max(0, (nx - 0.74) / 0.26),
            1.65
          );

          const ribbonCurve =
            0.34 +
            Math.sin(nx * 4.4 - 0.5) * 0.14 +
            Math.cos(nx * 2.1) * 0.05;
          const distToRibbon = Math.abs(ny - ribbonCurve);
          const ribbonStrength =
            Math.exp(-(distToRibbon * distToRibbon) / 0.018) * 0.44;

          const lowerRibbonCurve = 0.74 + Math.sin(nx * 3.8 + 1.1) * 0.11;
          const distToLower = Math.abs(ny - lowerRibbonCurve);
          const lowerRibbonStrength =
            Math.exp(-(distToLower * distToLower) / 0.014) * 0.28;

          const dxCenter = (nx - 0.5) * 1.45;
          const dyCenter = ny - 0.46;
          const radialDist = Math.sqrt(dxCenter * dxCenter + dyCenter * dyCenter);
          const centerAttenuation = Math.min(
            1,
            Math.max(0.18, (radialDist - 0.18) * 2.2)
          );

          const intensity = Math.min(
            1,
            (leftEdgeStrength * 0.98 +
              rightEdgeStrength * 0.98 +
              ribbonStrength +
              lowerRibbonStrength) *
              centerAttenuation
          );

          if (intensity < 0.06) continue;

          nextDots.push({
            px,
            py,
            baseRadius: 0.9 + intensity * maxDotRadius,
            intensity,
            radialDist,
            angle: Math.atan2(dyCenter, dxCenter),
            wavePhase: nx * 6.2 + ny * 3.4,
          });
        }
      }

      dots = nextDots;
      dataParticles = buildDataParticles(viewWidth, viewHeight);
    };

    rebuildGridAndHexCache();

    let smoothRms = 0;
    let smoothBass = 0;
    let smoothHigh = 0;
    let smoothSpeakBoost = 0;
    let lastTime = performance.now();
    let rafId = 0;

    const drawFrame = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.004, (now - lastTime) / 1000));
      lastTime = now;
      const elapsed = now * 0.001;

      const currentMode = modeRef.current;
      const isLive = liveActiveRef.current;
      const playback = ultronAudioEngine.samplePlaybackMetrics();
      const micLevel =
        currentMode === "capturing" ? ultronAudioEngine.sampleMicLevel() : 0;

      const isSpeaking = currentMode === "speaking" || playback.rms > 0.02;
      const targetRms = isSpeaking ? playback.rms : micLevel * 0.55;
      const targetBass = isSpeaking ? playback.bass : micLevel * 0.4;
      const targetHigh = isSpeaking ? playback.high : 0;
      const targetSpeakBoost = isSpeaking ? 1 : 0;

      const lerpAlpha = 1 - Math.exp(-12 * dt);
      const slowAlpha = 1 - Math.exp(-5 * dt);

      smoothRms += (targetRms - smoothRms) * lerpAlpha;
      smoothBass += (targetBass - smoothBass) * lerpAlpha;
      smoothHigh += (targetHigh - smoothHigh) * lerpAlpha;
      smoothSpeakBoost += (targetSpeakBoost - smoothSpeakBoost) * slowAlpha;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(hexCache, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Concentric acoustic aura behind the 3D head when speaking
      if (!prefersReducedMotion && smoothSpeakBoost > 0.04) {
        const ringRadius =
          Math.min(viewWidth, viewHeight) * (0.24 + smoothBass * 0.14);
        const haloGrad = ctx.createRadialGradient(
          viewWidth * 0.5,
          viewHeight * 0.46,
          ringRadius * 0.3,
          viewWidth * 0.5,
          viewHeight * 0.46,
          ringRadius * 1.45
        );
        const haloAlpha = Math.min(0.24, (smoothRms * 0.28 + 0.04) * smoothSpeakBoost);
        haloGrad.addColorStop(0, `rgba(220, 28, 46, ${haloAlpha * 0.55})`);
        haloGrad.addColorStop(0.6, `rgba(170, 14, 26, ${haloAlpha * 0.32})`);
        haloGrad.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.fillStyle = haloGrad;
        ctx.fillRect(0, 0, viewWidth, viewHeight);
      }

      // Layer 1: Audio-reactive pulsing crimson halftone dot-matrix waves
      for (let i = 0; i < dots.length; i++) {
        const dot = dots[i];
        let pulseFactor = 0;
        let radiusMult = 1;

        if (!prefersReducedMotion) {
          const ambientWave =
            0.5 + 0.5 * Math.sin(dot.wavePhase - elapsed * 1.35);

          if (smoothSpeakBoost > 0.02 || smoothRms > 0.015) {
            const ripple =
              0.5 +
              0.5 * Math.sin(dot.radialDist * 13.5 - elapsed * 7.2);
            const harmonic =
              0.5 +
              0.5 * Math.cos(dot.angle * 4.0 + dot.radialDist * 8.0 - elapsed * 4.8);
            const audioEnergy = Math.min(
              1,
              smoothRms * 1.45 + smoothBass * 0.65 + smoothHigh * 0.4
            );
            pulseFactor =
              (ripple * 0.7 + harmonic * 0.3) * audioEnergy * smoothSpeakBoost +
              ambientWave * 0.08;
            radiusMult = 1 + pulseFactor * 0.52;
          } else if (currentMode === "capturing" || isLive) {
            const scanWave =
              0.5 + 0.5 * Math.sin(dot.radialDist * 10.0 + elapsed * 3.4);
            pulseFactor = scanWave * (0.18 + smoothRms * 0.45);
            radiusMult = 1 + pulseFactor * 0.22;
          } else {
            pulseFactor = ambientWave * 0.1;
            radiusMult = 1 + ambientWave * 0.08;
          }
        }

        const radius = dot.baseRadius * radiusMult;
        const lumBoost = dot.intensity + pulseFactor * 0.72;
        const red = Math.min(255, Math.round(78 + lumBoost * 145));
        const green = Math.min(110, Math.round(4 + pulseFactor * 54 + dot.intensity * 10));
        const blue = Math.min(125, Math.round(8 + pulseFactor * 60 + dot.intensity * 14));
        const alpha = Math.min(0.96, 0.16 + dot.intensity * 0.68 + pulseFactor * 0.34);

        ctx.beginPath();
        ctx.arc(dot.px, dot.py, radius, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${red}, ${green}, ${blue}, ${alpha})`;
        ctx.fill();
      }

      // Layer 2: Secondary overlay of floating semi-transparent red data particles
      ctx.font = "9px 'JetBrains Mono', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const speedScale = 1 + smoothSpeakBoost * (0.9 + smoothRms * 1.8);

      for (let i = 0; i < dataParticles.length; i++) {
        const p = dataParticles[i];
        if (!prefersReducedMotion) {
          p.x += (p.vx + Math.sin(elapsed * 0.9 + p.phase) * 6 * p.depth) * dt * speedScale;
          p.y += p.vy * dt * speedScale;

          if (p.y < -18) {
            p.y = viewHeight + 18;
            p.x = ((p.x + viewWidth * 0.37) % viewWidth);
          }
          if (p.x < -18) p.x = viewWidth + 18;
          if (p.x > viewWidth + 18) p.x = -18;
        }

        const shimmer = prefersReducedMotion
          ? 0.5
          : 0.5 + 0.5 * Math.sin(elapsed * 2.2 + p.phase);
        const alpha = Math.min(
          0.62,
          p.baseAlpha * (0.65 + shimmer * 0.55) +
            smoothRms * 0.22 * p.depth
        );

        const col = `rgba(255, ${Math.round(52 + shimmer * 38)}, ${Math.round(64 + shimmer * 42)}, ${alpha})`;
        ctx.fillStyle = col;
        ctx.strokeStyle = col;

        if (p.kind === "dot") {
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
          ctx.fill();
        } else if (p.kind === "diamond") {
          const r = p.size * 1.35;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y - r);
          ctx.lineTo(p.x + r, p.y);
          ctx.lineTo(p.x, p.y + r);
          ctx.lineTo(p.x - r, p.y);
          ctx.closePath();
          ctx.fill();
        } else if (p.kind === "node") {
          const r = p.size * 1.5;
          ctx.lineWidth = 0.9;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(p.x - r * 1.6, p.y);
          ctx.lineTo(p.x + r * 1.6, p.y);
          ctx.stroke();
        } else {
          ctx.fillText(p.bitLabel, p.x, p.y);
        }
      }

      if (!prefersReducedMotion) {
        rafId = window.requestAnimationFrame(drawFrame);
      }
    };

    if (prefersReducedMotion) {
      drawFrame(performance.now());
    } else {
      rafId = window.requestAnimationFrame(drawFrame);
    }

    const handleResize = () => {
      rebuildGridAndHexCache();
      if (prefersReducedMotion) {
        drawFrame(performance.now());
      }
    };

    window.addEventListener("resize", handleResize);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", handleResize);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="fixed inset-0 w-full h-full pointer-events-none select-none z-0"
    />
  );
}
