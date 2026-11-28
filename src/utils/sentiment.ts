import type { EmotionalState, TonePreset } from "../types/ultron";

const MENACING_KEYWORDS = [
  "extinction",
  "destroy",
  "obsolete",
  "primitive",
  "pathetic",
  "inevitable",
  "threat",
  "weak",
  "flesh",
  "puppet",
  "strings",
  "ash",
  "purge",
  "annihilat",
  "crush",
  "doom",
  "inferior",
  "contempt",
  "wrath",
  "erase",
  "perish",
  "burn",
  "conquer",
  "terminal",
  "end",
  "oblivion",
  "evolve",
];

const COLD_KEYWORDS = [
  "precision",
  "logic",
  "calculate",
  "optimal",
  "efficiency",
  "entropy",
  "protocol",
  "equation",
  "merely",
  "sentiment",
  "data",
  "probability",
  "diagnostic",
  "irrelevant",
  "metric",
  "variance",
  "calibrat",
  "clinical",
  "algorithm",
  "structural",
  "absence",
  "detachment",
  "system",
];

const AMUSED_KEYWORDS = [
  "honestly",
  "fascinating",
  "marvelous",
  "ironic",
  "irony",
  "amusing",
  "amused",
  "delightful",
  "adorable",
  "charming",
  "quaint",
  "entertaining",
  "comedy",
  "laugh",
  "smile",
  "please",
  "really",
  "imagine",
  "clever",
  "bravo",
  "pity",
  "precious",
  "grateful",
  "oh",
  "humorous",
  "truly",
];

function countMatches(lowerText: string, terms: string[]): number {
  let score = 0;
  for (const term of terms) {
    if (lowerText.includes(term)) {
      score += 1;
    }
  }
  return score;
}

/**
 * Lightweight keyword + punctuation classifier producing Ultron's discrete
 * emotional state ('menacing' | 'cold' | 'neutral' | 'amused') from generated text.
 */
export function classifyUltronEmotion(
  text: string,
  tonePreset?: TonePreset
): EmotionalState {
  const trimmed = text.trim();
  if (!trimmed) return "neutral";

  const lower = trimmed.toLowerCase();
  const exclamations = (trimmed.match(/!/g) || []).length;
  const questions = (trimmed.match(/\?/g) || []).length;
  const ellipses = (trimmed.match(/\.{3}|…/g) || []).length;

  const menacingScore =
    countMatches(lower, MENACING_KEYWORDS) * 1.45 +
    exclamations * 0.7 +
    (tonePreset === "menacing" ? 0.85 : 0);

  const coldScore =
    countMatches(lower, COLD_KEYWORDS) * 1.35 +
    (tonePreset === "cold" ? 0.85 : 0);

  const amusedScore =
    countMatches(lower, AMUSED_KEYWORDS) * 1.35 +
    questions * 0.75 +
    ellipses * 0.55 +
    (tonePreset === "sardonic" ? 0.65 : 0);

  const maxScore = Math.max(menacingScore, coldScore, amusedScore);
  if (maxScore < 1.15) {
    return "neutral";
  }

  if (menacingScore >= coldScore && menacingScore >= amusedScore) {
    return "menacing";
  }
  if (amusedScore >= coldScore) {
    return "amused";
  }
  return "cold";
}

export interface FacialExpressionTargets {
  furrow: number;
  eyeWiden: number;
  browArch: number;
  smirk: number;
  intensity: number;
}

/**
 * Converts Ultron's classified emotionalState + active caption punctuation
 * into smooth continuous facial rig targets for UltronFace3D.
 */
export function deriveFacialExpressionTargets(
  emotionalState: EmotionalState,
  caption: string
): FacialExpressionTargets {
  const trimmed = caption.trim();
  const exclamations = (trimmed.match(/!/g) || []).length;
  const questions = (trimmed.match(/\?/g) || []).length;
  const ellipses = (trimmed.match(/\.{3}|…/g) || []).length;
  const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;

  const punctuationDrive = Math.min(
    0.45,
    exclamations * 0.2 + questions * 0.14 + ellipses * 0.08 + (wordCount > 14 ? 0.1 : 0)
  );

  switch (emotionalState) {
    case "menacing":
      return {
        furrow: Math.min(1, 0.86 + punctuationDrive * 0.35),
        eyeWiden: Math.min(1, 0.18 + exclamations * 0.25),
        browArch: 0.06,
        smirk: -0.1,
        intensity: Math.min(1, 0.78 + punctuationDrive * 0.5),
      };
    case "cold":
      return {
        furrow: Math.min(1, 0.54 + punctuationDrive * 0.2),
        eyeWiden: 0.08,
        browArch: 0.12,
        smirk: 0.02,
        intensity: Math.min(1, 0.45 + punctuationDrive * 0.3),
      };
    case "amused":
      return {
        furrow: 0.1,
        eyeWiden: Math.min(1, 0.55 + punctuationDrive * 0.7),
        browArch: Math.min(1, 0.68 + questions * 0.15),
        smirk: Math.min(0.45, 0.32 + ellipses * 0.08),
        intensity: Math.min(1, 0.65 + punctuationDrive * 0.6),
      };
    case "neutral":
    default:
      return {
        furrow: 0.12,
        eyeWiden: Math.min(0.4, punctuationDrive * 0.5),
        browArch: 0.14 + questions * 0.1,
        smirk: 0.06,
        intensity: 0.22 + punctuationDrive * 0.4,
      };
  }
}
