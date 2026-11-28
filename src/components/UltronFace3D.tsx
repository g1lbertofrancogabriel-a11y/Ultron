import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { ultronAudioEngine } from "../utils/audioEngine";
import { deriveFacialExpressionTargets } from "../utils/sentiment";
import type { EmotionalState, TonePreset } from "../types/ultron";

export type CoreMode = "idle" | "capturing" | "processing" | "speaking";

interface UltronFace3DProps {
  mode: CoreMode;
  emotionalState: EmotionalState;
  tonePreset: TonePreset;
  activeCaption: string;
  liveActive: boolean;
}

const GLSL_FACIAL_RIG = /* glsl */ `
  uniform float uJawOpen;
  uniform float uLipSpread;
  uniform float uLipPucker;
  uniform float uSmirk;
  uniform float uUpperLipLift;
  uniform float uCheekLift;
  uniform float uBrowLift;
  uniform float uBrowFurrow;
  uniform float uTime;

  attribute vec4 aRigA; // x: jaw, y: lowerLip, z: upperLip, w: mouthCorner
  attribute vec4 aRigB; // x: cheek, y: brow, z: glabella, w: lipSeamProximity

  vec3 deformUltronFace(vec3 p, vec4 rigA, vec4 rigB) {
    vec3 outP = p;

    // 1. Mechanical TMJ jaw hinge drop during speech
    if (rigA.x > 0.001) {
      vec3 hinge = vec3(0.0, -0.06, 0.04);
      vec3 rel = outP - hinge;
      float angle = uJawOpen * 0.25 * rigA.x;
      float c = cos(angle);
      float s = sin(angle);
      vec3 rotated = vec3(
        rel.x,
        rel.y * c - rel.z * s,
        rel.y * s + rel.z * c
      );
      outP = hinge + rotated;
      outP.y -= uJawOpen * 0.055 * rigA.x;
    }

    // 2. Faceted Lower & Upper Lip Plate Articulation
    outP.y -= uJawOpen * 0.095 * rigA.y;
    outP.z += uLipPucker * 0.032 * (rigA.y + rigA.z);
    outP.y += (uUpperLipLift * 0.036 + uJawOpen * 0.030) * rigA.z;

    // 3. Lip spread / pucker & wry smirk ('amused' vs 'menacing')
    float sideSign = sign(outP.x);
    outP.x += sideSign * (uLipSpread * 0.040 - uLipPucker * 0.036) * rigA.w;
    outP.z -= uLipSpread * 0.014 * rigA.w;
    float asymBoost = outP.x > 0.0 ? 1.20 : 0.65;
    outP.y += uSmirk * 0.032 * asymBoost * rigA.w;
    outP.z -= uSmirk * 0.010 * rigA.w;

    // 4. Cheekplate lift
    outP.y += uCheekLift * 0.024 * rigB.x;
    outP.z += uCheekLift * 0.020 * rigB.x;

    // 5. Angular Brow Arch ('amused') & Glabella Furrow ('menacing'/'cold')
    float browAsym = outP.x > 0.0 ? 1.22 : 0.85;
    outP.y += uBrowLift * 0.044 * browAsym * rigB.y;
    outP.y -= uBrowFurrow * 0.044 * rigB.z;
    outP.x -= sideSign * uBrowFurrow * 0.028 * rigB.z;
    outP.z += uBrowFurrow * 0.024 * rigB.z;

    return outP;
  }
`;

// Reusable math helpers outside render loop (zero GC in tick)
const _normalScratch = new THREE.Vector3();

function gauss2(
  x: number,
  y: number,
  cx: number,
  cy: number,
  sx: number,
  sy: number
): number {
  const dx = (x - cx) / sx;
  const dy = (y - cy) / sy;
  return Math.exp(-(dx * dx + dy * dy));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

/**
 * Exact outer polygonal half-width of the definitive Ultron face inside
 * ULTRON_UI_467d9adb.png (1920x1080), centered at cx = 895.5.
 * Ensures zero background bokeh dots leak onto the 3D mask.
 */
function definitiveFaceHalfWidth(imgY: number): number {
  if (imgY < 204 || imgY > 929) return 0;
  if (imgY < 318) return lerp(114, 248, (imgY - 204) / (318 - 204));
  if (imgY < 475) return lerp(248, 252, (imgY - 318) / (475 - 318));
  if (imgY < 530) return lerp(252, 270, (imgY - 475) / (530 - 475));
  if (imgY < 590) return lerp(270, 248, (imgY - 530) / (590 - 530));
  if (imgY < 680) return lerp(248, 238, (imgY - 590) / (680 - 590));
  if (imgY < 770) return lerp(238, 212, (imgY - 680) / (770 - 680));
  if (imgY < 860) return lerp(212, 142, (imgY - 770) / (860 - 770));
  return lerp(142, 64, (imgY - 860) / (929 - 860));
}

interface FaceSample {
  pos: [number, number, number];
  uv: [number, number];
  normal: [number, number, number];
  rigA: [number, number, number, number];
  rigB: [number, number, number, number];
  eyeOpenMask: number;
}

/**
 * 3D sculpted faceted surface strictly aligned 1:1 with the definitive
 * Ultron face extracted from /assets/aistudio/ULTRON_UI_467d9adb.png:
 *   - Source square crop: 760x760 centered at (895.5, 566.5)
 *   - UV formula: texU = 0.5 + x * 0.5, texV = 0.5 + y * 0.5
 *   - Left/Right Eyes: (+/-0.333, +0.167)
 *   - Nose Tip: (0, -0.288)
 *   - Split Mouth Seam: y = -0.583, mouthHalfW = 0.235
 *   - Chin Tip: y = -0.943
 */
function evaluateDefinitiveUiSurface(
  u: number, // -1..1
  v: number, // -1..1
  lipSide: "upper" | "lower"
): FaceSample {
  const x = u * 0.96;
  let y = v * 0.96;
  const absX = Math.abs(x);

  // Split mouth seam cleanly along the definitive Ultron lip parting line (y = -0.583)
  const mouthY = -0.583;
  const mouthHalfW = 0.235;
  const mouthMask = 1 - smoothstep(0.14, mouthHalfW, absX);
  const seamDist = Math.abs(y - mouthY);
  if (seamDist < 0.025 && mouthMask > 0) {
    y += (lipSide === "upper" ? 0.004 : -0.004) * mouthMask;
  }

  // Faceted angular cranial & facial depth sculpting matched to the UI polygon geometry
  const maxHalfX = 0.72;
  const normX = Math.min(1, absX / maxHalfX);
  // Slightly faceted cosine curve so temple & cheek bevels catch rim light sharply
  const planarBevel = Math.max(0, 1 - normX * 0.86);
  let z = (Math.cos(normX * Math.PI * 0.44) * 0.42 + planarBevel * 0.16);

  if (y > 0.48) {
    const crownT = smoothstep(0.48, 0.95, y);
    z *= 1 - crownT * 0.34;
  }
  if (y < -0.78) {
    const chinTaper = smoothstep(-0.78, -0.95, y);
    z *= 1 - chinTaper * 0.22;
  }

  // Angular forehead plate & brow ridge at y ~ +0.30
  z += gauss2(x, y, 0, 0.52, 0.40, 0.22) * 0.07;
  const browRidge = gauss2(absX, y, 0.32, 0.295, 0.20, 0.065) * 0.09;
  const glabellaDip = gauss2(x, y, 0, 0.26, 0.09, 0.06) * 0.03;
  z += browRidge - glabellaDip;

  // Deep angular eye sockets centered exactly at (+/-0.333, +0.167)
  const socketDepth = gauss2(absX, y, 0.333, 0.167, 0.155, 0.088) * 0.18;
  z -= socketDepth;

  // Tight eye aperture cutout for articulated 3D glowing crimson pupils & blinking lids
  const eyeRadial = Math.hypot((absX - 0.333) / 0.105, (y - 0.167) / 0.052);
  const eyeOpenMask = smoothstep(0.62, 1.02, eyeRadial);

  // Chiseled zygomatic cheek plates (widest facet at y = +0.096, tapering down jaw)
  const cheekPlate = gauss2(absX, y, 0.42, -0.02, 0.21, 0.19) * 0.095;
  const jawFacet = gauss2(absX, y, 0.36, -0.44, 0.20, 0.22) * 0.055;
  z += cheekPlate + jawFacet;

  // Angular nose bridge & sculpted tip at (0, -0.288)
  const noseBridge =
    gauss2(x, y, 0, -0.08, 0.072, 0.21) * 0.175 * smoothstep(0.24, -0.05, y);
  const noseTip = gauss2(x, y, 0, -0.29, 0.088, 0.078) * 0.225;
  const noseWings = gauss2(absX, y, 0.105, -0.31, 0.06, 0.05) * 0.065;
  z += noseBridge + noseTip + noseWings;

  // Upper & lower faceted lip plates flanking y = -0.583
  const upperLipPlate = gauss2(x, y, 0, -0.535, 0.17, 0.036) * 0.075;
  const lowerLipPlate = gauss2(x, y, 0, -0.635, 0.16, 0.040) * 0.082;
  const mouthCrease = gauss2(x, y, 0, mouthY, 0.20, 0.016) * 0.042;
  if (lipSide === "upper") {
    z += upperLipPlate - mouthCrease;
  } else {
    z += lowerLipPlate - mouthCrease;
  }

  // Angular chin plate at y = -0.82
  z += gauss2(x, y, 0, -0.80, 0.19, 0.12) * 0.105;

  // Exact 1:1 orthographic UV alignment to the 760x760 centered crop of ULTRON_UI_467d9adb.png
  const texU = THREE.MathUtils.clamp(0.5 + x * 0.5, 0.005, 0.995);
  const texV = THREE.MathUtils.clamp(0.5 + y * 0.5, 0.005, 0.995);

  _normalScratch.set(x * 0.78, y * 0.16, z).normalize();

  // Rig weights for expressive speech & emotional states
  const inLowerJawY =
    smoothstep(-0.40, -0.59, y) * smoothstep(-0.98, -0.86, y);
  const inJawWidth = 1 - smoothstep(0.36, 0.68, absX);
  const isLowerLipZone = lipSide === "lower" ? 1 : 0;

  const jawWeight = Math.min(
    1,
    inLowerJawY * inJawWidth * (y < mouthY || lipSide === "lower" ? 1 : 0.1)
  );
  const lowerLipWeight =
    isLowerLipZone *
    gauss2(x, y, 0, mouthY - 0.03, 0.195, 0.075) *
    (y <= mouthY + 0.015 ? 1 : 0);
  const upperLipWeight =
    (lipSide === "upper" ? 1 : 0) *
    gauss2(x, y, 0, mouthY + 0.035, 0.19, 0.07) *
    (y >= mouthY - 0.015 ? 1 : 0);
  const cornerWeight = gauss2(absX, y, 0.215, mouthY, 0.085, 0.065);

  const cheekWeight = gauss2(absX, y, 0.40, -0.28, 0.20, 0.18);
  const browWeight = gauss2(absX, y, 0.32, 0.295, 0.21, 0.085);
  const glabellaWeight =
    gauss2(x, y, 0, 0.275, 0.15, 0.075) +
    gauss2(absX, y, 0.19, 0.29, 0.11, 0.065) * 0.7;

  const lipSeamProximity =
    mouthMask * (1 - smoothstep(0.0, 0.038, Math.abs(y - mouthY)));

  return {
    pos: [x, y, z],
    uv: [texU, texV],
    normal: [_normalScratch.x, _normalScratch.y, _normalScratch.z],
    rigA: [jawWeight, lowerLipWeight, upperLipWeight, cornerWeight],
    rigB: [cheekWeight, browWeight, Math.min(1.25, glabellaWeight), lipSeamProximity],
    eyeOpenMask,
  };
}

/**
 * Loads /assets/aistudio/ULTRON_UI_467d9adb.png (1920x1080), crops the exact
 * central faceted Ultron face (760x760 centered at 895.5, 566.5), and strips
 * external UI background dots cleanly via the exact polygonal face silhouette.
 */
function createDefinitiveUiFaceTexture(maxAnisotropy: number): {
  texture: THREE.CanvasTexture;
  dispose: () => void;
} {
  const size = 1024;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;

  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, size, size);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;

  let cancelled = false;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = "/assets/aistudio/ULTRON_UI_467d9adb.png";

  img.onload = () => {
    if (cancelled) return;

    const srcCenterX = 895.5;
    const srcCenterY = 566.5;
    const srcSquare = 760;
    const srcX = srcCenterX - srcSquare / 2; // 515.5
    const srcY = srcCenterY - srcSquare / 2; // 186.5

    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, srcX, srcY, srcSquare, srcSquare, 0, 0, size, size);

    const frame = ctx.getImageData(0, 0, size, size);
    const data = frame.data;

    for (let py = 0; py < size; py++) {
      const imgY = srcY + (py / size) * srcSquare;
      const halfW = definitiveFaceHalfWidth(imgY);

      for (let px = 0; px < size; px++) {
        const imgX = srcX + (px / size) * srcSquare;
        const dx = Math.abs(imgX - srcCenterX);
        const idx = (py * size + px) * 4;

        let mask = 0;
        if (halfW > 0) {
          // Soft 8px perimeter feather strictly around the faceted skull boundary
          mask = 1 - smoothstep(halfW - 4, halfW + 5, dx);
        }

        // Smooth top crown & bottom chin taper
        if (imgY < 209) mask *= smoothstep(203, 211, imgY);
        if (imgY > 922) mask *= 1 - smoothstep(922, 930, imgY);

        if (mask <= 0.02) {
          data[idx] = 0;
          data[idx + 1] = 0;
          data[idx + 2] = 0;
          data[idx + 3] = 0;
          continue;
        }

        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];

        // Suppress low-intensity dark bokeh bleed inside dark eye sockets/forehead while keeping solid faceted blacks intact
        const lum = r * 0.65 + g * 0.25 + b * 0.1;
        if (lum < 14) {
          data[idx] = Math.round(r * 0.25);
          data[idx + 1] = Math.round(g * 0.25);
          data[idx + 2] = Math.round(b * 0.25);
        } else {
          data[idx] = Math.min(255, Math.round(r * 1.08));
          data[idx + 1] = g;
          data[idx + 2] = b;
        }
        data[idx + 3] = Math.round(mask * 255);
      }
    }

    ctx.putImageData(frame, 0, 0);
    texture.needsUpdate = true;
  };

  return {
    texture,
    dispose: () => {
      cancelled = true;
      texture.dispose();
    },
  };
}

function buildDefinitiveUltronGeometry(): {
  faceMeshGeo: THREE.BufferGeometry;
  dotsGeo: THREE.BufferGeometry;
} {
  const cols = 120;
  // Split mouth seam exactly at y = -0.583 -> vMouth = -0.583 / 0.96 = -0.60729
  const vMouth = -0.583 / 0.96;

  const vStepsTop: number[] = [];
  for (let i = 0; i <= 80; i++) {
    vStepsTop.push(0.99 - (i / 80) * (0.99 - vMouth));
  }

  const vStepsBottom: number[] = [];
  for (let i = 0; i <= 32; i++) {
    vStepsBottom.push(vMouth - (i / 32) * (vMouth - -0.99));
  }

  const positions: number[] = [];
  const uvs: number[] = [];
  const normals: number[] = [];
  const rigAs: number[] = [];
  const rigBs: number[] = [];
  const eyeMasks: number[] = [];
  const indices: number[] = [];

  const addGrid = (vList: number[], lipSide: "upper" | "lower") => {
    const startOffset = positions.length / 3;
    for (let r = 0; r < vList.length; r++) {
      const v = vList[r];
      for (let c = 0; c <= cols; c++) {
        const u = -1 + (c / cols) * 2;
        const s = evaluateDefinitiveUiSurface(u, v, lipSide);
        positions.push(...s.pos);
        uvs.push(...s.uv);
        normals.push(...s.normal);
        rigAs.push(...s.rigA);
        rigBs.push(...s.rigB);
        eyeMasks.push(s.eyeOpenMask);
      }
    }
    const stride = cols + 1;
    for (let r = 0; r < vList.length - 1; r++) {
      for (let c = 0; c < cols; c++) {
        const a = startOffset + r * stride + c;
        const b = a + 1;
        const d = a + stride;
        const e = d + 1;
        indices.push(a, d, b, b, d, e);
      }
    }
  };

  addGrid(vStepsTop, "upper");
  addGrid(vStepsBottom, "lower");

  const faceMeshGeo = new THREE.BufferGeometry();
  faceMeshGeo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  faceMeshGeo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  faceMeshGeo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  faceMeshGeo.setAttribute("aRigA", new THREE.Float32BufferAttribute(rigAs, 4));
  faceMeshGeo.setAttribute("aRigB", new THREE.Float32BufferAttribute(rigBs, 4));
  faceMeshGeo.setAttribute("aEyeMask", new THREE.Float32BufferAttribute(eyeMasks, 1));
  faceMeshGeo.setIndex(indices);
  faceMeshGeo.computeVertexNormals();

  // Subtle surface-hugging halftone energy nodes strictly bound to the definitive UI mask
  const dotPositions: number[] = [];
  const dotNormals: number[] = [];
  const dotUvs: number[] = [];
  const dotRigAs: number[] = [];
  const dotRigBs: number[] = [];

  const dotCols = 54;
  const sampleDotGrid = (
    vStart: number,
    vEnd: number,
    rows: number,
    side: "upper" | "lower"
  ) => {
    for (let r = 0; r <= rows; r++) {
      const v = vStart + (r / rows) * (vEnd - vStart);
      const stagger = (r % 2) * (1 / dotCols);
      for (let c = 0; c <= dotCols; c++) {
        const u = -0.94 + (c / dotCols) * 1.88 + stagger * 0.45;
        if (Math.abs(u) > 0.96) continue;
        const s = evaluateDefinitiveUiSurface(u, v, side);
        if (s.eyeOpenMask < 0.45) continue;
        dotPositions.push(
          s.pos[0] + s.normal[0] * 0.008,
          s.pos[1] + s.normal[1] * 0.008,
          s.pos[2] + s.normal[2] * 0.008
        );
        dotNormals.push(...s.normal);
        dotUvs.push(...s.uv);
        dotRigAs.push(...s.rigA);
        dotRigBs.push(...s.rigB);
      }
    }
  };
  sampleDotGrid(0.95, vMouth, 42, "upper");
  sampleDotGrid(vMouth, -0.95, 22, "lower");

  const dotsGeo = new THREE.BufferGeometry();
  dotsGeo.setAttribute("position", new THREE.Float32BufferAttribute(dotPositions, 3));
  dotsGeo.setAttribute("normal", new THREE.Float32BufferAttribute(dotNormals, 3));
  dotsGeo.setAttribute("uv", new THREE.Float32BufferAttribute(dotUvs, 2));
  dotsGeo.setAttribute("aRigA", new THREE.Float32BufferAttribute(dotRigAs, 4));
  dotsGeo.setAttribute("aRigB", new THREE.Float32BufferAttribute(dotRigBs, 4));

  return { faceMeshGeo, dotsGeo };
}

function createEyeIrisTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = "#080102";
  ctx.fillRect(0, 0, size, size);

  const cx = size / 2;
  const cy = size / 2;

  const irisGrad = ctx.createRadialGradient(cx, cy, 4, cx, cy, 52);
  irisGrad.addColorStop(0, "#ffffff");
  irisGrad.addColorStop(0.22, "#ff9aa2");
  irisGrad.addColorStop(0.45, "#ef233c");
  irisGrad.addColorStop(0.8, "#6e0812");
  irisGrad.addColorStop(1, "#0d0102");

  ctx.beginPath();
  ctx.arc(cx, cy, 54, 0, Math.PI * 2);
  ctx.fillStyle = irisGrad;
  ctx.fill();

  const coreGrad = ctx.createRadialGradient(cx, cy, 1, cx, cy, 18);
  coreGrad.addColorStop(0, "#ffffff");
  coreGrad.addColorStop(0.55, "#ff5c6c");
  coreGrad.addColorStop(1, "rgba(239, 68, 68, 0)");
  ctx.beginPath();
  ctx.arc(cx, cy, 18, 0, Math.PI * 2);
  ctx.fillStyle = coreGrad;
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

export function UltronFace3D({
  mode,
  emotionalState,
  tonePreset,
  activeCaption,
  liveActive,
}: UltronFace3DProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [webglFallback, setWebglFallback] = useState(false);

  const modeRef = useRef<CoreMode>(mode);
  const emotionalStateRef = useRef<EmotionalState>(emotionalState);
  const toneRef = useRef<TonePreset>(tonePreset);
  const captionRef = useRef<string>(activeCaption);
  const liveActiveRef = useRef<boolean>(liveActive);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    emotionalStateRef.current = emotionalState;
  }, [emotionalState]);

  useEffect(() => {
    toneRef.current = tonePreset;
  }, [tonePreset]);

  useEffect(() => {
    captionRef.current = activeCaption;
  }, [activeCaption]);

  useEffect(() => {
    liveActiveRef.current = liveActive;
  }, [liveActive]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const isSoftwareGl = (() => {
      try {
        const probeCanvas = document.createElement("canvas");
        const gl =
          probeCanvas.getContext("webgl2") || probeCanvas.getContext("webgl");
        if (!gl) return true;
        const ext = gl.getExtension("WEBGL_debug_renderer_info");
        const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
        const gpu = String(gl.getParameter(param) || "");
        gl.getExtension("WEBGL_lose_context")?.loseContext();
        return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
      } catch {
        return true;
      }
    })();

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        alpha: true,
        powerPreference: "high-performance",
      });
    } catch {
      setWebglFallback(true);
      return;
    }

    const dpr = isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    renderer.setClearColor(0x000000, 0);

    const maxAnisotropy = renderer.capabilities.getMaxAnisotropy();

    const width = container.clientWidth || 560;
    const height = container.clientHeight || 540;
    renderer.setSize(width, height);
    renderer.domElement.style.display = "block";
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, width / height, 0.1, 30);
    camera.position.set(0, -0.02, 4.3);
    camera.lookAt(0, -0.04, 0);

    const headGroup = new THREE.Group();
    scene.add(headGroup);

    const definitiveFace = createDefinitiveUiFaceTexture(maxAnisotropy);

    const rigUniforms = {
      uJawOpen: { value: 0 },
      uLipSpread: { value: 0 },
      uLipPucker: { value: 0 },
      uSmirk: { value: 0.06 },
      uUpperLipLift: { value: 0 },
      uCheekLift: { value: 0 },
      uBrowLift: { value: 0 },
      uBrowFurrow: { value: 0 },
      uTime: { value: 0 },
      uSpeechEnergy: { value: 0 },
      uListenEnergy: { value: 0 },
      uBassEnergy: { value: 0 },
      uHighEnergy: { value: 0 },
      uEmotionIntensity: { value: 0.2 },
      uPixelRatio: { value: dpr },
      uFaceTex: { value: definitiveFace.texture },
    };

    const { faceMeshGeo, dotsGeo } = buildDefinitiveUltronGeometry();

    // 1. Definitive Faceted Crimson Ultron Head Strictly Following ULTRON_UI_467d9adb.png
    const definitiveFaceMat = new THREE.ShaderMaterial({
      uniforms: rigUniforms,
      transparent: true,
      depthWrite: true,
      vertexShader: /* glsl */ `
        ${GLSL_FACIAL_RIG}
        uniform sampler2D uFaceTex;
        attribute float aEyeMask;
        varying vec2 vUv;
        varying vec3 vNormalView;
        varying vec3 vPos;
        varying float vEyeMask;
        varying float vLipSeam;

        void main() {
          vec4 texInfo = texture2D(uFaceTex, uv);
          float texLum = texInfo.r * 0.72 + texInfo.g * 0.20 + texInfo.b * 0.08;
          vec3 reliefPos = position + normal * (texLum * 0.036 * texInfo.a);
          vec3 deformed = deformUltronFace(reliefPos, aRigA, aRigB);
          vUv = uv;
          vNormalView = normalize(normalMatrix * normal);
          vPos = deformed;
          vEyeMask = aEyeMask;
          vLipSeam = aRigB.w;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(deformed, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uFaceTex;
        uniform float uSpeechEnergy;
        uniform float uListenEnergy;
        uniform float uBassEnergy;
        uniform float uJawOpen;
        uniform float uEmotionIntensity;
        uniform float uTime;
        varying vec2 vUv;
        varying vec3 vNormalView;
        varying vec3 vPos;
        varying float vEyeMask;
        varying float vLipSeam;

        void main() {
          vec4 faceSample = texture2D(uFaceTex, vUv);
          float mask = faceSample.a;
          if (mask < 0.06 || vEyeMask < 0.26) discard;

          vec3 baseRgb = faceSample.rgb;
          float lum = max(baseRgb.r, max(baseRgb.g, baseRgb.b));

          vec3 n = normalize(vNormalView);
          float keyLight = max(0.0, dot(n, normalize(vec3(0.18, 0.25, 0.94))));
          float rimLight = pow(1.0 - max(0.0, n.z), 2.4);

          // Darken inner lip seam dynamically when jaw articulates open
          float oralShadow = clamp(1.0 - vLipSeam * uJawOpen * 1.35, 0.08, 1.0);

          float wave = 0.5 + 0.5 * sin(vPos.y * 10.5 - uTime * 7.5);
          float energyBoost =
            1.0 +
            uSpeechEnergy * (0.28 + 0.24 * wave) +
            uListenEnergy * 0.12 +
            uEmotionIntensity * 0.16;

          vec3 finalColor = baseRgb * energyBoost * (0.86 + keyLight * 0.26) * oralShadow;
          finalColor += vec3(0.32, 0.02, 0.05) * rimLight * (0.35 + uBassEnergy * 0.55) * lum;

          float edgeAlpha = mask * smoothstep(0.26, 0.55, vEyeMask);
          if (edgeAlpha < 0.05) discard;

          gl_FragColor = vec4(finalColor, edgeAlpha);
        }
      `,
    });
    const faceMesh = new THREE.Mesh(faceMeshGeo, definitiveFaceMat);
    headGroup.add(faceMesh);

    // Recessed dark oral cavity behind the parted mouth seam (y = -0.583)
    const cavityGeo = new THREE.SphereGeometry(0.195, 16, 12);
    cavityGeo.scale(1.05, 0.72, 0.75);
    const cavityMat = new THREE.MeshBasicMaterial({ color: 0x020001 });
    const cavityMesh = new THREE.Mesh(cavityGeo, cavityMat);
    cavityMesh.position.set(0, -0.59, 0.26);
    headGroup.add(cavityMesh);

    // 2. Subtle Audio-Reactive Halftone Shimmer Points Aligned to Face Mask
    const faceDotsMat = new THREE.ShaderMaterial({
      uniforms: rigUniforms,
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        ${GLSL_FACIAL_RIG}
        uniform sampler2D uFaceTex;
        uniform float uPixelRatio;
        uniform float uSpeechEnergy;
        uniform float uListenEnergy;
        varying float vShade;
        varying float vMask;

        void main() {
          vec4 texInfo = texture2D(uFaceTex, uv);
          vMask = texInfo.a;
          float lum = texInfo.r * 0.75 + texInfo.g * 0.25;
          vec3 basePos = position + normal * (lum * 0.036 * texInfo.a);
          vec3 deformed = deformUltronFace(basePos, aRigA, aRigB);
          vec4 mvPos = modelViewMatrix * vec4(deformed, 1.0);
          vShade = clamp(lum, 0.0, 1.0);

          float ptSize = mix(1.2, 3.4, vShade) * (1.0 + uSpeechEnergy * 0.28 + uListenEnergy * 0.12);
          gl_PointSize = ptSize * uPixelRatio * (4.0 / max(1.5, -mvPos.z)) * step(0.18, vMask);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uSpeechEnergy;
        varying float vShade;
        varying float vMask;

        void main() {
          if (vMask < 0.18 || vShade < 0.14) discard;
          vec2 cxy = 2.0 * gl_PointCoord - 1.0;
          float r = dot(cxy, cxy);
          if (r > 1.0) discard;
          float circle = 1.0 - smoothstep(0.45, 1.0, r);

          vec3 col = mix(vec3(0.55, 0.04, 0.08), vec3(1.0, 0.26, 0.32), clamp(vShade + uSpeechEnergy * 0.25, 0.0, 1.0));
          float alpha = circle * clamp(0.12 + vShade * 0.36 + uSpeechEnergy * 0.24, 0.04, 0.60) * vMask;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
    const faceDots = new THREE.Points(dotsGeo, faceDotsMat);
    headGroup.add(faceDots);

    // 3. 3D Articulated Glowing Ultron Eyes Seated Strictly at (+/-0.333, +0.167)
    const irisTexture = createEyeIrisTexture(maxAnisotropy);
    const eyeGeo = new THREE.SphereGeometry(0.092, 24, 18);
    const eyeMat = new THREE.MeshBasicMaterial({
      map: irisTexture,
      color: new THREE.Color(1.05, 0.95, 0.95),
    });

    const leftEyeGroup = new THREE.Group();
    leftEyeGroup.position.set(-0.333, 0.167, 0.36);
    const rightEyeGroup = new THREE.Group();
    rightEyeGroup.position.set(0.332, 0.167, 0.36);

    const leftEyeball = new THREE.Mesh(eyeGeo, eyeMat);
    leftEyeball.rotation.y = -Math.PI / 2;
    const rightEyeball = new THREE.Mesh(eyeGeo, eyeMat);
    rightEyeball.rotation.y = -Math.PI / 2;

    leftEyeGroup.add(leftEyeball);
    rightEyeGroup.add(rightEyeball);

    const upperLidGeo = new THREE.SphereGeometry(
      0.098,
      20,
      10,
      0,
      Math.PI * 2,
      0,
      Math.PI * 0.48
    );
    const lowerLidGeo = new THREE.SphereGeometry(
      0.098,
      20,
      10,
      0,
      Math.PI * 2,
      Math.PI * 0.56,
      Math.PI * 0.42
    );
    const lidMat = new THREE.MeshBasicMaterial({
      color: 0x090102,
      side: THREE.DoubleSide,
    });
    const lidRimMat = new THREE.LineBasicMaterial({
      color: 0xef233c,
      transparent: true,
      opacity: 0.88,
    });

    const createEyelidPair = () => {
      const upper = new THREE.Mesh(upperLidGeo, lidMat);
      const lower = new THREE.Mesh(lowerLidGeo, lidMat);
      const upperEdges = new THREE.EdgesGeometry(upperLidGeo, 35);
      const rim = new THREE.LineSegments(upperEdges, lidRimMat);
      upper.add(rim);
      return { upper, lower, upperEdges };
    };

    const leftLids = createEyelidPair();
    const rightLids = createEyelidPair();
    leftEyeGroup.add(leftLids.upper, leftLids.lower);
    rightEyeGroup.add(rightLids.upper, rightLids.lower);

    headGroup.add(leftEyeGroup, rightEyeGroup);

    const pointer = { x: 0, y: 0 };
    const handlePointerMove = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    };
    window.addEventListener("pointermove", handlePointerMove, { passive: true });

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(240, Math.floor(entry.contentRect.width));
        const h = Math.max(240, Math.floor(entry.contentRect.height));
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    });
    resizeObserver.observe(container);

    let contextLost = false;
    const onContextLost = (e: Event) => {
      e.preventDefault();
      contextLost = true;
    };
    const onContextRestored = () => {
      contextLost = false;
    };
    renderer.domElement.addEventListener("webglcontextlost", onContextLost);
    renderer.domElement.addEventListener("webglcontextrestored", onContextRestored);

    const clock = new THREE.Clock();
    const animState = {
      jawOpen: 0,
      lipSpread: 0,
      lipPucker: 0,
      upperLipLift: 0,
      smirk: 0.06,
      cheekLift: 0,
      browLift: 0,
      browFurrow: 0,
      eyeWiden: 0,
      emotionIntensity: 0.2,
      speechEnergy: 0,
      listenEnergy: 0,
      bassEnergy: 0,
      highEnergy: 0,
      blinkAmt: 0,
      nextBlinkAt: 2.6,
      blinkPhase: -1,
      headPitch: 0,
      headYaw: 0,
      headRoll: 0,
      eyeYaw: 0,
      eyePitch: 0,
      saccadeYaw: 0,
      saccadePitch: 0,
      nextSaccadeAt: 1.5,
      eyeIntensity: 1.0,
    };

    let frameId = 0;
    let disposed = false;

    const afterDraw = (cb: () => void) => {
      if (disposed) return;
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (typeof gl.fenceSync === "function") {
        const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        const poll = () => {
          if (disposed) {
            if (sync) gl.deleteSync(sync);
            return;
          }
          const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
          if (state === gl.UNSIGNALED) {
            frameId = window.setTimeout(poll, 5);
          } else {
            if (sync) gl.deleteSync(sync);
            frameId = window.setTimeout(cb, 80);
          }
        };
        frameId = window.setTimeout(poll, 5);
      } else {
        gl.finish();
        frameId = window.setTimeout(cb, 80);
      }
    };

    const scheduleNextFrame = (fn: () => void) => {
      if (disposed) return;
      if (isSoftwareGl) {
        afterDraw(fn);
      } else {
        frameId = window.requestAnimationFrame(fn);
      }
    };

    const tick = () => {
      if (disposed) return;
      if (contextLost) {
        scheduleNextFrame(tick);
        return;
      }

      const dt = Math.min(0.05, clock.getDelta() || 0.016);
      const elapsed = clock.getElapsedTime();
      const currentMode = modeRef.current;
      const currentEmotion = emotionalStateRef.current;
      const currentCaption = captionRef.current;

      const expr = deriveFacialExpressionTargets(currentEmotion, currentCaption);
      const playback = ultronAudioEngine.samplePlaybackMetrics();
      const micLevel =
        currentMode === "capturing" ? ultronAudioEngine.sampleMicLevel() : 0;

      let targetJaw = 0;
      let targetSpread = 0;
      let targetPucker = 0;
      let targetUpperLift = 0;
      let targetCheekLift = 0;
      let targetSmirk = expr.smirk;
      let targetBrowLift = expr.browArch * 0.72;
      let targetBrowFurrow = expr.furrow;
      let targetEyeWiden = expr.eyeWiden * 0.65;
      const targetEmotionIntensity = expr.intensity;
      let targetSpeechEnergy = 0;
      let targetListenEnergy = 0;
      let targetBassEnergy = 0;
      let targetHighEnergy = 0;
      let targetEyeIntensity = 0.96 + expr.intensity * 0.32;

      let targetPitch =
        (currentEmotion === "menacing" ? -0.035 : 0.0) +
        Math.sin(elapsed * 0.65) * 0.01;
      let targetYaw =
        Math.sin(elapsed * 0.35) * 0.028 +
        THREE.MathUtils.clamp(pointer.x * 0.08, -0.1, 0.1);
      let targetRoll =
        (currentEmotion === "amused" ? 0.035 : currentEmotion === "menacing" ? -0.025 : 0) +
        Math.sin(elapsed * 0.42) * 0.012;

      if (prefersReducedMotion) {
        targetPitch = currentEmotion === "menacing" ? -0.035 : 0;
        targetYaw = 0;
        targetRoll = 0;
      }

      const isSpeaking = currentMode === "speaking" || playback.rms > 0.02;

      if (isSpeaking) {
        const speechMod =
          0.72 + 0.28 * Math.sin(elapsed * 14.0) * Math.cos(elapsed * 6.1);
        const rawEnergy = THREE.MathUtils.clamp(
          playback.rms * 1.25 + playback.mid * 0.45,
          0,
          1
        );
        targetSpeechEnergy = rawEnergy;
        targetBassEnergy = playback.bass;
        targetHighEnergy = playback.high;
        targetEyeIntensity =
          1.05 + rawEnergy * 0.55 + playback.high * 0.35 + expr.intensity * 0.25;

        targetEyeWiden = THREE.MathUtils.clamp(
          expr.eyeWiden * 0.78 + rawEnergy * 0.45 + playback.high * 0.38,
          0,
          1
        );

        targetJaw = THREE.MathUtils.clamp(
          (playback.rms * 1.18 + playback.bass * 0.52) * speechMod,
          0.08,
          1.0
        );
        targetSpread = THREE.MathUtils.clamp(
          playback.high * 0.92 + playback.mid * 0.44 - playback.bass * 0.2,
          0,
          0.84
        );
        targetPucker = THREE.MathUtils.clamp(
          playback.bass * 0.70 - playback.high * 0.25,
          0,
          0.72
        );
        targetUpperLift = THREE.MathUtils.clamp(
          playback.mid * 0.68 + rawEnergy * 0.36,
          0,
          0.8
        );
        targetCheekLift = THREE.MathUtils.clamp(rawEnergy * 0.62, 0, 0.72);
        targetSmirk += rawEnergy * (currentEmotion === "amused" ? 0.24 : 0.06);
        targetBrowLift += playback.high * 0.42 + rawEnergy * 0.2;

        if (!prefersReducedMotion) {
          targetPitch +=
            Math.sin(elapsed * 3.1) * 0.026 * rawEnergy - playback.bass * 0.024;
          targetYaw += Math.sin(elapsed * 1.45) * 0.045 * (0.4 + rawEnergy);
          targetRoll += Math.cos(elapsed * 1.8) * 0.03 * (0.4 + rawEnergy);

          if (
            elapsed >= animState.nextSaccadeAt ||
            (playback.high > 0.42 && elapsed >= animState.nextSaccadeAt - 0.5)
          ) {
            animState.saccadeYaw = (Math.random() - 0.5) * 0.08;
            animState.saccadePitch = (Math.random() - 0.45) * 0.05;
            animState.nextSaccadeAt = elapsed + 0.55 + Math.random() * 1.1;
          }
        }
      } else if (currentMode === "capturing" || liveActiveRef.current) {
        targetListenEnergy = Math.max(0.2, micLevel);
        targetEyeIntensity = 1.05 + micLevel * 0.25;
        targetEyeWiden = Math.max(targetEyeWiden, 0.22 + micLevel * 0.32);
        targetBrowLift += 0.12 + micLevel * 0.14;
        targetPitch -= 0.02;
        targetYaw = THREE.MathUtils.clamp(pointer.x * 0.09, -0.1, 0.1);
        targetRoll = -0.02;
        animState.saccadeYaw = 0;
        animState.saccadePitch = 0;
      } else if (currentMode === "processing") {
        targetBrowFurrow = Math.max(targetBrowFurrow, 0.68);
        targetRoll = -0.05;
        targetPitch = -0.035;
        targetEyeIntensity = 1.18;
      } else if (!prefersReducedMotion && elapsed >= animState.nextSaccadeAt) {
        animState.saccadeYaw = (Math.random() - 0.5) * 0.05;
        animState.saccadePitch = (Math.random() - 0.5) * 0.03;
        animState.nextSaccadeAt = elapsed + 1.8 + Math.random() * 2.5;
      }

      if (!prefersReducedMotion) {
        if (animState.blinkPhase < 0 && elapsed >= animState.nextBlinkAt) {
          animState.blinkPhase = 0;
        }
        if (animState.blinkPhase >= 0) {
          animState.blinkPhase += dt * 7.4;
          if (animState.blinkPhase >= Math.PI) {
            animState.blinkPhase = -1;
            animState.blinkAmt = 0;
            animState.nextBlinkAt = elapsed + 2.6 + Math.random() * 2.9;
          } else {
            animState.blinkAmt = Math.sin(animState.blinkPhase);
          }
        }
      }

      const fastLambda = 18;
      const medLambda = 8;
      const slowLambda = 4.5;

      animState.jawOpen = THREE.MathUtils.damp(animState.jawOpen, targetJaw, fastLambda, dt);
      animState.lipSpread = THREE.MathUtils.damp(animState.lipSpread, targetSpread, fastLambda, dt);
      animState.lipPucker = THREE.MathUtils.damp(animState.lipPucker, targetPucker, fastLambda, dt);
      animState.upperLipLift = THREE.MathUtils.damp(animState.upperLipLift, targetUpperLift, fastLambda, dt);
      animState.smirk = THREE.MathUtils.damp(animState.smirk, targetSmirk, medLambda, dt);
      animState.cheekLift = THREE.MathUtils.damp(animState.cheekLift, targetCheekLift, medLambda, dt);
      animState.browLift = THREE.MathUtils.damp(animState.browLift, targetBrowLift, medLambda, dt);
      animState.browFurrow = THREE.MathUtils.damp(animState.browFurrow, targetBrowFurrow, medLambda, dt);
      animState.eyeWiden = THREE.MathUtils.damp(animState.eyeWiden, targetEyeWiden, medLambda, dt);
      animState.emotionIntensity = THREE.MathUtils.damp(animState.emotionIntensity, targetEmotionIntensity, medLambda, dt);
      animState.speechEnergy = THREE.MathUtils.damp(animState.speechEnergy, targetSpeechEnergy, fastLambda, dt);
      animState.listenEnergy = THREE.MathUtils.damp(animState.listenEnergy, targetListenEnergy, medLambda, dt);
      animState.bassEnergy = THREE.MathUtils.damp(animState.bassEnergy, targetBassEnergy, fastLambda, dt);
      animState.highEnergy = THREE.MathUtils.damp(animState.highEnergy, targetHighEnergy, fastLambda, dt);
      animState.eyeIntensity = THREE.MathUtils.damp(animState.eyeIntensity, targetEyeIntensity, fastLambda, dt);

      animState.headPitch = THREE.MathUtils.damp(animState.headPitch, targetPitch, slowLambda, dt);
      animState.headYaw = THREE.MathUtils.damp(animState.headYaw, targetYaw, slowLambda, dt);
      animState.headRoll = THREE.MathUtils.damp(animState.headRoll, targetRoll, slowLambda, dt);

      const targetEyeYaw = THREE.MathUtils.clamp(
        pointer.x * 0.14 + animState.saccadeYaw,
        -0.22,
        0.22
      );
      const targetEyePitch = THREE.MathUtils.clamp(
        pointer.y * 0.09 + animState.saccadePitch,
        -0.14,
        0.14
      );
      animState.eyeYaw = THREE.MathUtils.damp(animState.eyeYaw, targetEyeYaw, 14, dt);
      animState.eyePitch = THREE.MathUtils.damp(animState.eyePitch, targetEyePitch, 14, dt);

      rigUniforms.uJawOpen.value = animState.jawOpen;
      rigUniforms.uLipSpread.value = animState.lipSpread;
      rigUniforms.uLipPucker.value = animState.lipPucker;
      rigUniforms.uSmirk.value = animState.smirk;
      rigUniforms.uUpperLipLift.value = animState.upperLipLift;
      rigUniforms.uCheekLift.value = animState.cheekLift;
      rigUniforms.uBrowLift.value = animState.browLift;
      rigUniforms.uBrowFurrow.value = animState.browFurrow;
      rigUniforms.uEmotionIntensity.value = animState.emotionIntensity;
      rigUniforms.uSpeechEnergy.value = animState.speechEnergy;
      rigUniforms.uListenEnergy.value = animState.listenEnergy;
      rigUniforms.uBassEnergy.value = animState.bassEnergy;
      rigUniforms.uHighEnergy.value = animState.highEnergy;
      rigUniforms.uTime.value = elapsed;

      headGroup.rotation.set(
        animState.headPitch,
        animState.headYaw,
        animState.headRoll
      );
      headGroup.position.y = prefersReducedMotion
        ? 0.0
        : Math.sin(elapsed * 1.1) * 0.01;

      eyeMat.color.setRGB(
        animState.eyeIntensity,
        0.88 * animState.eyeIntensity,
        0.88 * animState.eyeIntensity
      );
      leftEyeball.rotation.set(0, -Math.PI / 2 + animState.eyeYaw, animState.eyePitch);
      rightEyeball.rotation.set(0, -Math.PI / 2 + animState.eyeYaw, animState.eyePitch);

      const emotionSquint =
        currentEmotion === "menacing"
          ? 0.16
          : currentEmotion === "cold"
            ? 0.1
            : currentEmotion === "amused"
              ? -0.05
              : 0;
      const upperRest =
        -0.44 +
        emotionSquint * (1 - animState.eyeWiden * 0.5) -
        animState.browLift * 0.16 -
        animState.eyeWiden * 0.24;
      const upperAngle = THREE.MathUtils.lerp(
        upperRest,
        0.09,
        animState.blinkAmt
      );
      const lowerAngle = THREE.MathUtils.lerp(
        0.14 -
          emotionSquint * 0.35 +
          animState.eyeWiden * 0.12 +
          animState.cheekLift * 0.06,
        -0.05,
        animState.blinkAmt
      );

      leftLids.upper.rotation.x = upperAngle;
      rightLids.upper.rotation.x = upperAngle;
      leftLids.lower.rotation.x = lowerAngle;
      rightLids.lower.rotation.x = lowerAngle;

      renderer.render(scene, camera);
      scheduleNextFrame(tick);
    };

    scheduleNextFrame(tick);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(frameId);
      window.clearTimeout(frameId);
      window.removeEventListener("pointermove", handlePointerMove);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener("webglcontextlost", onContextLost);
      renderer.domElement.removeEventListener("webglcontextrestored", onContextRestored);

      definitiveFace.dispose();
      faceMeshGeo.dispose();
      dotsGeo.dispose();
      cavityGeo.dispose();
      eyeGeo.dispose();
      upperLidGeo.dispose();
      lowerLidGeo.dispose();
      leftLids.upperEdges.dispose();
      rightLids.upperEdges.dispose();

      definitiveFaceMat.dispose();
      cavityMat.dispose();
      faceDotsMat.dispose();
      eyeMat.dispose();
      lidMat.dispose();
      lidRimMat.dispose();
      irisTexture.dispose();

      renderer.dispose();
      if (container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  return (
    <div className="relative w-full h-full flex flex-col items-center justify-center">
      {webglFallback ? (
        <div
          aria-label="Ultron holographic neural matrix"
          className="w-64 h-80 flex flex-col items-center justify-center rounded-full border border-red-900/40 bg-red-950/15"
        >
          <span className="font-mono text-xs tracking-[0.25em] uppercase text-red-400">
            ULTRON CORE ONLINE
          </span>
        </div>
      ) : (
        <div
          ref={mountRef}
          aria-label="Ultron definitive faceted crimson hologram"
          className="w-full h-full min-h-[360px] max-w-[580px] max-h-[560px]"
        />
      )}

      {activeCaption && (
        <div className="mt-1 px-4 max-w-lg text-center pointer-events-none">
          <p className="text-xs sm:text-sm leading-snug text-red-100/90 line-clamp-2 drop-shadow-[0_2px_8px_rgba(0,0,0,0.95)]">
            “{activeCaption}”
          </p>
        </div>
      )}
    </div>
  );
}
