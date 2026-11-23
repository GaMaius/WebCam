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
