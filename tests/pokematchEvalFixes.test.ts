// Fixes from the 2026-11-23 evaluation loop against production.
import test from "node:test";
import assert from "node:assert/strict";
import { summarizeRateLimit, tpmHeadroom } from "../lib/pokematch/judgeProtocol.ts";
import { applyPickGuards } from "../lib/pokematch/pickGuards.ts";

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

test("rate limits: headers give real numbers even when the body format changed", () => {
  // A production 429 for qwen3.8 summarized to just "tokens_per_minute".
  const s = summarizeRateLimit(
    "Rate limit reached ... on tokens per minute (TPM). Please slow down.",
    null,
    headers({
      "x-ratelimit-limit-tokens": "8000",
      "x-ratelimit-remaining-tokens": "1210",
      "x-ratelimit-reset-tokens": "40.9s",
    })
  );
  assert.match(s, /^tokens_per_minute/);
  assert.match(s, /tpm=1210\/8000 reset=40\.9s/);
});

test("rate limits: body numbers parse with colons and thousands separators", () => {
  const s = summarizeRateLimit(
    "on tokens per minute (TPM): Limit: 8,000, Used: 6,512, Requested: 2,830. Please try again in 9.6s.",
    null
  );
  assert.match(s, /limit=8000,used=6512,requested=2830/);
  assert.match(s, /retry_after=9\.6s/);
});

test("rate limits: no headers, no headroom string", () => {
  assert.equal(tpmHeadroom(undefined), "");
  assert.equal(tpmHeadroom(headers({})), "");
});

// pokedex stub: three quadrupeds and one upright.
const dex = {
  zorua: { shape: "quadruped" },
  absol: { shape: "quadruped" },
  vulpix: { shape: "quadruped" },
  riolu: { shape: "upright" },
} as unknown as Parameters<typeof applyPickGuards>[1];
const graded = [
  { slug: "zorua", reason: "검은 앞머리와 날카로운 눈매가 닮았어요" },
  { slug: "absol", reason: "흰 얼굴선과 길게 내린 머리 모양이 비슷해요" },
  { slug: "vulpix", reason: "붉은 갈색 머리색과 동그란 눈이 닮았어요" },
  { slug: "riolu", reason: "짧은 귀 모양이 약간 닮았어요" },
];

test("guards: graded picks keep the rubric order (no silhouette demotion)", () => {
  const kept = applyPickGuards(graded, dex, null, 4, new Set(), false);
  assert.deepEqual(kept.map((p) => p.slug), ["zorua", "absol", "vulpix", "riolu"]);
});

test("guards: ungraded picks still get the silhouette cap", () => {
  const capped = applyPickGuards(graded, dex, null, 4, new Set(), true);
  assert.deepEqual(capped.map((p) => p.slug), ["zorua", "absol", "riolu", "vulpix"]);
});

// ── Batch 2 (avatar test: stage 1 offered Girafarig, Unfezant, Vileplume for a
// smiling face, all "matched" on brown hair counted as hair AND colors) ──────
import { SYSTEM_PROMPT, sanitizeReason } from "../lib/pokematch/judgeProtocol.ts";

test("prompt: hair is shape only, and a face slot is required", () => {
  assert.match(SYSTEM_PROMPT, /"hair" \(SHAPE only/);
  assert.match(SYSTEM_PROMPT, /AT LEAST ONE of them must be "eyes", "face" or "mouth"/);
  assert.match(SYSTEM_PROMPT, /7f\. Prefer species whose FACE/);
});

test("reasons: hedged no-resemblance sentences from production are withheld", () => {
  for (const r of ["특히 닮은 특징이 거의 없습니다.", "비슷한 특징이 별로 없어요", "딱히 없는 편입니다"]) {
    assert.equal(sanitizeReason(r), "", r);
  }
  assert.equal(sanitizeReason("긴 생머리와 환한 미소가 닮았어요"), "긴 생머리와 환한 미소가 닮았어요");
});

// ── Batch 4: the expression is measured (blendshapes), not sampled ──────────
import { describeFaceFeatures, measureExpression } from "../lib/pokematch/faceFeatures.ts";
import { withMeasuredExpression } from "../lib/pokematch/judgeProtocol.ts";

const bs = (o: Record<string, number>) => Object.entries(o).map(([categoryName, score]) => ({ categoryName, score }));

test("expression: blendshapes map to a label", () => {
  assert.equal(measureExpression(bs({ mouthSmileLeft: 0.8, mouthSmileRight: 0.7, jawOpen: 0.4 }))?.label, "wide open smile");
  assert.equal(measureExpression(bs({ mouthSmileLeft: 0.5, mouthSmileRight: 0.45, jawOpen: 0.05 }))?.label, "smile");
  assert.equal(measureExpression(bs({ mouthSmileLeft: 0.1, mouthSmileRight: 0.1, jawOpen: 0.5 }))?.label, "open mouth");
  assert.equal(measureExpression(bs({ mouthPucker: 0.7 }))?.label, "pout");
  assert.equal(measureExpression(bs({ mouthSmileLeft: 0.05, mouthSmileRight: 0.08, jawOpen: 0.03 }))?.label, "neutral");
  assert.equal(measureExpression(undefined), undefined);
});

test("expression: the measurement overrides stage 1's sampled mouth trait", () => {
  // The real run: a smiling avatar, stage 1 wrote no "mouth:" at all.
  const stage1 = "hair: long straight hair; eyes: happy closed eyes; colors: brown hair";
  assert.equal(
    withMeasuredExpression(stage1, { label: "wide open smile" }),
    "hair: long straight hair; eyes: happy closed eyes; colors: brown hair; mouth: wide open smile"
  );
  // And the other way: stage 1 imagined a smile on a neutral face.
  assert.equal(withMeasuredExpression("hair: bob; mouth: slight smile", { label: "neutral" }), "hair: bob");
  assert.equal(withMeasuredExpression("hair: bob; mouth: slight smile", undefined), "hair: bob; mouth: slight smile");
});

test("expression: shows up in the measured notes sent to stage 1, in English", () => {
  const f = {
    shape: "oval", lengthToWidth: 1.2, jawAngle: 100, thirds: [1, 1, 1], jawToCheek: 0.8, foreheadToCheek: 0.9,
    eyeOpenness: 0.3, eyeWidthRatio: 0.2, eyeSpacing: 1, eyeSlant: 2, browHeight: 3, browAngle: 4,
    noseWidthRatio: 0.28, mouthWidthRatio: 0.5, lipFullness: 0.3,
    skin: { hex: "#dfb1b0", ita: 60, itaCategory: "light", undertone: "cool" },
    hairHex: "#333333", hairBrightness: 0.2, lipHex: "#a66064",
    expression: { label: "wide open smile", smile: 0.75, jawOpen: 0.4 },
  } as unknown as Parameters<typeof describeFaceFeatures>[0];
  const text = describeFaceFeatures(f);
  assert.match(text, /expression wide open smile \(measured: smile 0\.75, jaw open 0\.4\)/);
  assert.ok(!/[가-힣]/.test(text));
});

// ── Hedged rerank reasons (measured in production, 2026-11-23) ─────────────
import { isHedgedReason, buildRerankSystemPrompt } from "../lib/pokematch/judgeProtocol.ts";

test("reasons: the grader's lukewarm sentences are recognised as hedged", () => {
  for (const r of [
    "긴 꼬리만 머리카락과 닮았어요.",
    "웃는 입모양이 비슷하지만 색이 다릅니다.",
    "흰 털만 살짝 닮았어요.",
    "긴 머리 형태가 닮았지만 색이 다릅니다.",
  ]) {
    assert.equal(isHedgedReason(r), true, r);
  }
  for (const r of ["둥근 얼굴과 활짝 웃는 입이 닮았어요.", "갈색 긴 생머리와 환한 웃음이 닮았어요"]) {
    assert.equal(isHedgedReason(r), false, r);
  }
});

test("rerank prompt: reasons are phrased as what is shared", () => {
  assert.match(buildRerankSystemPrompt(8), /phrased as what they SHARE/);
});
