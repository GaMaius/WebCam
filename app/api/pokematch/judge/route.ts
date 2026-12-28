import { NextResponse } from "next/server";
import {
  PICK_COUNT,
  buildMessages,
  describeUnusable,
  extractJson,
  extractTraits,
  extractTraitsKo,
  isUsableImage,
  buildRerankMessages,
  normalizeRerank,
  RERANK_MAX,
  RERANK_MIN,
  normalizePicks,
  sanitizeCandidates,
  summarizeRateLimit,
  tpmHeadroom,
  resolveJudgeModel,
  upstreamErrorCode,
  unresolvedNames,
} from "@/lib/pokematch/judgeProtocol";

// PokéMatch's ranking judge: a Groq-hosted VISION model looks at the cropped
// face and picks from a numbered candidate list.
//
// ⚠️ This route forwards the user's face image to a third party. That is the
// whole point of the feature (the previous text-only judge never saw the
// photo), but it means the UI must say so — see app/pokematch/page.tsx. The
// crop is sent for one inference and nothing is stored here.
//
// Prompt construction and output parsing live in lib/pokematch/judgeProtocol
// so they can be unit-tested; this file is transport, auth and limits.

export const runtime = "nodejs";
export const maxDuration = 60;

// TWO KEYS, TRIED IN ORDER.
//
// ===================================================================
//  ADDING A SECOND KEY IS ONE ENVIRONMENT VARIABLE:
//      GROQ_API_KEY     <- already set
//      GROQ_API_KEY_2   <- add this, nothing else
// ===================================================================
//
// Both default to Groq, so a second Groq account needs only its key. That is
// the intended setup and it genuinely helps: rate limits are per-account, so
// two keys are two separate 8K-tokens-per-minute buckets, and hitting the cap
// on one is exactly when the other still answers. 429s were the single most
// common reason people saw a non-AI result.
//
// The URL and model are overridable per key for the case where the second one
// is a different provider — any OpenAI-compatible chat-completions endpoint
// works unchanged, since the request is a plain `messages` array with an
// `image_url` part. Leave them unset for Groq.
//
//   GROQ_API_KEY   / JUDGE_API_URL   / GROQ_MODEL     primary
//   GROQ_API_KEY_2 / JUDGE_API_URL_2 / JUDGE_MODEL_2  fallback
const DEFAULT_API_URL = "https://api.groq.com/openai/v1/chat/completions";
// The model is chosen by resolveJudgeModel (judgeProtocol.ts): it defaults to
// Groq's current vision model and refuses IDs known to be retired or
// text-only, even when an env var pins one. ⚠️ qwen/qwen3.6-27b was retired on
// 2026-09-14 and took the whole feature down silently for two months.

interface Provider {
  label: string;
  url: string;
  key: string;
  model: string;
}

/** Configured keys in priority order. A missing key is skipped rather than
 * erroring, so adding the second one is purely additive and removing it later
 * degrades to single-key behaviour on its own. */
function providers(): Provider[] {
  const out: Provider[] = [];
  const primaryKey = process.env.GROQ_API_KEY || process.env.JUDGE_API_KEY;
  if (primaryKey) {
    out.push({
      label: "primary",
      url: process.env.JUDGE_API_URL || DEFAULT_API_URL,
      key: primaryKey,
      model: resolveJudgeModel(process.env.GROQ_MODEL || process.env.JUDGE_MODEL),
    });
  }
  const secondKey = process.env.GROQ_API_KEY_2 || process.env.JUDGE_API_KEY_2;
  if (secondKey) {
    out.push({
      label: "secondary",
      url: process.env.JUDGE_API_URL_2 || DEFAULT_API_URL,
      key: secondKey,
      model: resolveJudgeModel(process.env.JUDGE_MODEL_2 || process.env.GROQ_MODEL),
    });
  }
  return out;
}

const REQUEST_TIMEOUT_MS = 45_000;

// Best-effort abuse guard. Serverless instances are per-region and recycled,
// so this bounds a single hot instance rather than providing a global limit —
// enough to stop a tab hammering the endpoint, which is what it's for.
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 12;
const hits = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 500) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(k);
  }
  return recent.length > RATE_MAX_REQUESTS;
}

/**
 * How hard one attempt is allowed to think.
 *
 * ⚠️ THE TWO PLANS EXIST SO A FAILOVER MEANS SOMETHING. Both keys used to send
 * identical requests, so when the request itself was the problem the second key
 * reproduced the first key's failure exactly — observed as
 * `primary=judge_unusable secondary=judge_unusable` with the same finish=length
 * on both. A backup that repeats the mistake is not a backup.
 *
 * So the FIRST attempt deliberates and the retries answer directly. That also
 * hedges the open question: whether this model's thinking pass fits in a budget
 * we can afford. If it does, the good path runs first; if it doesn't, the user
 * still gets a result instead of the local fallback.
 */
interface CallPlan {
  label: string;
  /** ⚠️ ALWAYS SENT EXPLICITLY — omitting it does NOT disable thinking.
   * Qwen 3.6 is a hybrid reasoning model and thinks by default, so a request
   * with no reasoning_effort still opened a <think> block and spent its whole
   * 500-token budget in it. "none" is the off switch. */
  reasoning: "none" | "default";
  maxTokens: number;
  /** ⚠️ Per plan, not global (2026-11-23). Generation (stage 1) samples at 0.7
   * on purpose — see the long note in callProvider. GRADING must not: the same
   * fixed sheet graded twice at 0.7 gave Kirlia 19 and then 13 points, enough
   * to flip close calls. A measuring step wants the same answer every time. */
  temperature: number;
}

/**
 * ⚠️ THINKING OFF IS THE DEFAULT PLAN, and that is a measured decision.
 *
 * Reasoning was switched on to attack a real problem: over three consecutive
 * scans of one face the judge returned 15 species with ZERO repeats. Sampling
 * from even a 20-species preference does that 0.3% of the time, so the model
 * rates 40-60 species as equally good. Its perception is stable — every run
 * cited dark hair, sharp eyes, a defined jaw — but the mapping from that to a
 * species is a fresh roll, which is what free association looks like when a
 * model answers without deliberating.
 *
 * It never got to prove it. Given 700, then 1400, then 4000 tokens, the
 * thinking pass spent every one of them and wrote no answer at all — three
 * measurements of finish=length with an unclosed <think> block. A budget that
 * fits would leave nothing under the 8K per-minute cap. So the deliberate plan
 * is demoted to a fallback: this endpoint's job is to return a result.
 *
 * 1400 output tokens: eight picks with a Korean sentence each. Korean costs
 * roughly 2.7 tokens per character on this tokenizer, so a 45-character reason
 * is ~120 tokens and eight of them are ~1,000 — the 300 this used to run at
 * was quietly truncating them.
 */
// ⚠️ 1400 → 900 (2026-11-23). Measured on qwen3.8: 263–337 completion tokens
// for eight Korean reasons + traits (its tokenizer handles Korean far better
// than qwen3.6's 2.7 tokens/char). The reservation is charged against the
// per-minute budget used or not, so the extra 500 only bought 429s.
const DIRECT: CallPlan = { label: "direct", reasoning: "none", maxTokens: 900, temperature: 0.7 };

/** The fallback, and the last chance for the deliberate path. 5,600 is the most
 * that fits: 2,308 prompt + 5,600 = 7,908, just under the 8K per-minute cap.
 * If this still comes back finish=length, thinking simply does not terminate on
 * this task and the plan should be deleted rather than budgeted for again. */
// 5600 → 2400 (2026-11-23): on qwen3.8 "default" returns no reasoning tokens
// (Groq docs; measured completion 326), and 5600 + a 2.6K prompt alone
// exceeded the 8K per-minute budget.
const DELIBERATE: CallPlan = { label: "think", reasoning: "default", maxTokens: 2400, temperature: 0.7 };

async function callProvider(
  provider: Provider,
  messages: unknown[],
  plan: CallPlan,
  signal: AbortSignal
) {
  const base = {
    model: provider.model,
    messages,
    // ⚠️ HIGH ON PURPOSE. 0.15 was tried, to stop the answer changing between
    // scans, and it made the app worse: the model collapsed onto its argmax,
    // which for every face is a famous safe mascot (Psyduck, Pikachu) with a
    // reason vague enough to fit anyone.
    //
    // This model's RANKING is the weak part, not its knowledge — species the
    // user recognised as genuinely resembling them (Riolu, Zorua, Zoroark) are
    // inside its distribution but are never its top choice. Sampling is the
    // only way to reach them. The cost is honest: some scans miss. For a
    // for-fun app, occasionally excellent beats reliably bland, and re-rolling
    // is cheap now that requests no longer blow the per-minute cap.
    temperature: plan.temperature,
    // ⚠️ RESERVED, NOT MEASURED, and it covers REASONING PLUS THE ANSWER.
    // Groq charges the full amount against the per-minute budget whether the
    // model uses it or not, so this is a capacity decision, not a safety
    // margin. Sized per plan above; see DELIBERATE for why 4000.
    max_completion_tokens: plan.maxTokens,
    // ⚠️ Sent even when it's "none". Leaving the field out leaves thinking ON
    // for this model — measured, not assumed.
    reasoning_effort: plan.reasoning,
  };
  const post = (body: unknown) =>
    fetch(provider.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${provider.key}` },
      body: JSON.stringify(body),
      signal,
    });

  // ⚠️ json_object mode is not used at all.
  //
  // This used to lead with response_format: json_object and fall back on a
  // 400. That optimism costs a whole extra round trip whenever the model
  // rejects the mode, and against an 8K per-minute cap a wasted call is the
  // difference between working and locked out. extractJson already handles
  // fenced, prefixed and prose-wrapped output, so the mode was never
  // load-bearing.
  //
  // reasoning_effort keeps its fallback because a model that rejects the
  // parameter outright fails every time otherwise. That path only runs on
  // models that don't support it — and note it is not an "off" switch: for a
  // hybrid model, dropping the field leaves thinking enabled.
  let res = await post(base);
  if (res.status === 400) {
    const { reasoning_effort: _dropped, ...noReasoning } = base;
    res = await post(noReasoning);
  }
  return res;
}


/** Compact per-key failure list for ?debug. Already-sanitized parts only. */
function summarizeFailures(
  failures: { label: string; error: string; detail?: string }[]
): string {
  return failures
    .map((f) => `${f.label}=${f.error}${f.detail ? `[${f.detail}]` : ""}`)
    .join(" ");
}

/** One provider's full attempt: call, parse, validate. Returns picks on
 * success, or a reason the caller can fall back on. */
async function attempt(
  provider: Provider,
  messages: unknown[],
  candidates: ReturnType<typeof sanitizeCandidates>,
  plan: CallPlan
): Promise<
  | {
      ok: true;
      picks: ReturnType<typeof normalizePicks>;
      model: string;
      usage?: string;
      dropped?: string;
      traits?: string;
      traitsKo?: string;
    }
  | { ok: false; status: number; error: string; detail?: string }
> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await callProvider(provider, messages, plan, controller.signal);
  } catch (err) {
    console.error(`pokematch judge: ${provider.label} request failed:`, err);
    return { ok: false, status: 502, error: "judge_unavailable" };
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    // The full body goes to the server log only — it names the organization
    // and echoes request details that don't belong in a public response.
    console.error(`pokematch judge: ${provider.label} responded`, res.status, raw);
    if (res.status === 429) {
      return {
        ok: false,
        status: 429,
        error: "rate_limited_upstream",
        // Sanitized: which limit tripped and how long to wait. Without this a
        // 429 can't be told apart from an exhausted daily budget, and the two
        // need opposite fixes.
        detail: summarizeRateLimit(raw, res.headers.get("retry-after"), res.headers),
      };
    }
    // ⚠️ Carry the provider's error code to ?debug. A bare "judge_unavailable"
    // hid a retired model for two months (see resolveJudgeModel).
    return { ok: false, status: 502, error: "judge_unavailable", detail: upstreamErrorCode(res.status, raw) };
  }

  const payload = (await res.json().catch(() => null)) as {
    choices?: { message?: { content?: string }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  } | null;
  const choice = payload?.choices?.[0];
  const content = choice?.message?.content ?? "";
  const parsed = extractJson(content);
  // The model NAMES species now; normalizePicks resolves those against the
  // pool, which is what the numbered list used to do.
  const picks = normalizePicks(parsed, candidates);
  const u = payload?.usage;
  const headroom = tpmHeadroom(res.headers);
  const tokens = u
    ? `prompt=${u.prompt_tokens} completion=${u.completion_tokens}${headroom ? ` ${headroom}` : ""}`
    : undefined;

  if (picks.length === 0) {
    console.error(
      `pokematch judge: ${provider.label} unusable output:`,
      content.slice(0, 500)
    );
    // ⚠️ The reason travels back to ?debug, not just the server log. A bare
    // "judge_unusable" cannot be acted on: an empty completion (the thinking
    // budget swallowed the answer) and species named outside the pool are the
    // same symptom with opposite fixes, and Vercel logs aren't where this gets
    // looked at. finish_reason and the token counts come along because
    // "finish=length" is the tell for the first case.
    const detail = [
      describeUnusable(content, parsed),
      choice?.finish_reason ? `finish=${choice.finish_reason}` : "",
      tokens,
    ]
      .filter(Boolean)
      .join(" ");
    // Counts as a failure worth failing over on: a model that answered but
    // answered unusably is exactly what a second provider is for.
    return { ok: false, status: 502, error: "judge_unusable", detail };
  }
  // ⚠️ MEASURED, NOT ESTIMATED. Every token figure in this feature was
  // guessed from character counts until a 429 body showed requested=6074
  // against an estimate of 3650 — a 66% miss that had been driving real
  // decisions about image size and prompt language. The provider reports the
  // exact number on every successful call; use that.
  // ⚠️ A short result is ambiguous without this. Eight picks arriving and one
  // being shown looks exactly like the model returning one, and the fixes are
  // opposite — widen what resolves, or ask the model differently. The names it
  // wanted but we refused go back with the answer.
  const dropped = unresolvedNames(parsed, candidates);
  const traits = extractTraits(parsed);
  const traitsKo = extractTraitsKo(parsed);
  return {
    ok: true,
    picks,
    model: provider.model,
    usage: tokens,
    ...(traits ? { traits } : {}),
    ...(traitsKo ? { traitsKo } : {}),
    ...(dropped.length ? { dropped: dropped.join(",") } : {}),
  };
}

export async function POST(request: Request) {
  const configured = providers();
  if (configured.length === 0) {
    // Not something the user can act on — the client falls back to the local
    // ranking, so answer cheaply and let it get on with it.
    return NextResponse.json({ error: "judge_unconfigured" }, { status: 503 });
  }

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "unknown";
  if (rateLimited(ip)) {
    // Distinct from the upstream "rate_limited" below: this one never reached
    // a provider at all, so it means the same browser/IP hit our own
    // per-minute cap, not a provider's token budget.
    return NextResponse.json({ error: "rate_limited_local" }, { status: 429 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const { image, description, candidates: rawCandidates, mode, count, traits } = (body ?? {}) as {
    image?: unknown;
    description?: unknown;
    candidates?: unknown;
    mode?: unknown;
    count?: unknown;
    traits?: unknown;
    avoid?: unknown;
  };

  if (mode === "rerank") {
    const avoid = (body as { avoid?: unknown }).avoid;
    return rerank(configured, image, count, traits, typeof avoid === "string" ? avoid : "");
  }

  if (!isUsableImage(image)) {
    return NextResponse.json({ error: "missing or oversized face image" }, { status: 400 });
  }
  const candidates = sanitizeCandidates(rawCandidates);
  if (candidates.length < PICK_COUNT) {
    return NextResponse.json({ error: "not enough candidates" }, { status: 400 });
  }

  const messages = buildMessages(
    typeof description === "string" ? description : "",
    candidates,
    image
  );

  // Start at a random key rather than always the first.
  //
  // Rate limits are per-account, so with two keys the goal is to SPREAD load
  // across two buckets, not to drain one and spill into the other. Always
  // starting at the primary would exhaust it, then pay a wasted 429 round-trip
  // on every later request before reaching the key that works. Choosing the
  // start at random keeps both buckets roughly level, which means fewer 429s
  // in total — and it needs no shared state, which a recycled serverless
  // instance could not keep anyway.
  const start = Math.floor(Math.random() * configured.length);
  const order = configured.map((_, i) => configured[(start + i) % configured.length]);

  // ⚠️ EACH ATTEMPT USES A DIFFERENT PLAN. Both keys used to send an identical
  // request, so when the request itself was the problem the second key
  // reproduced the first's failure verbatim — observed as finish=length on
  // both. A backup that repeats the mistake is not a backup.
  //
  // Direct goes first because it is the plan that returns an answer. The
  // deliberate one is kept as the retry rather than deleted: it is the only
  // lever aimed at the model's indifference between species, and it costs
  // nothing while the first attempt keeps succeeding.
  const attempts: { provider: Provider; plan: CallPlan }[] = order.map((provider, i) => ({
    provider,
    plan: i === 0 ? DIRECT : DELIBERATE,
  }));
  if (attempts.length === 1) attempts.push({ provider: order[0], plan: DELIBERATE });

  // EVERY key's failure is reported, not just the last one.
  //
  // A single scan has to fit inside ONE key's per-minute budget — the two
  // buckets can't be pooled for one request — so with two keys configured a
  // failure means BOTH refused, and which limit each of them hit is the whole
  // diagnosis. Reporting only the last one hid whether the second key was
  // even being reached.
  const failures: { label: string; error: string; detail?: string }[] = [];
  let last: { status: number; error: string; detail?: string } | null = null;
  for (const { provider, plan } of attempts) {
    const result = await attempt(provider, messages, candidates, plan);
    if (result.ok) {
      return NextResponse.json({
        picks: result.picks,
        model: result.model,
        // Which key answered and how, so ?debug shows a silent failover and
        // whether the answer came from the thinking pass or the direct retry.
        provider: `${provider.label}/${plan.label}`,
        usage: result.usage,
        // The distinctive features it committed to before picking (rule 7c).
        ...(result.traits ? { traits: result.traits } : {}),
        ...(result.traitsKo ? { traitsKo: result.traitsKo } : {}),
        // Species it named that the pool refused. Present only when some were.
        ...(result.dropped ? { dropped: result.dropped } : {}),
        // Present only when an earlier key had to be given up on.
        ...(failures.length ? { failedFirst: summarizeFailures(failures) } : {}),
      });
    }
    failures.push({
      label: `${provider.label}/${plan.label}`,
      error: result.error,
      detail: result.detail,
    });
    last = { status: result.status, error: result.error, detail: result.detail };
    console.warn(
      `pokematch judge: ${provider.label}/${plan.label} failed (${result.error}), trying next`
    );
  }

  return NextResponse.json(
    {
      error: last?.error ?? "judge_unavailable",
      detail: last?.detail,
      // "primary=... secondary=..." — shows how many keys were configured and
      // what each one said, which is what distinguishes "both budgets spent"
      // from "the second key was never picked up".
      keys: summarizeFailures(failures),
    },
    { status: last?.status ?? 502 }
  );
}


// ─── Stage 2: visual rerank ────────────────────────────────────────────────
// See the long comment above buildRerankSystemPrompt in judgeProtocol.ts for
// why this exists. Transport only: the client draws the contact sheet, this
// forwards it, and normalizeRerank turns the answer into a permutation.

/** Short answer (an order + 8 short Korean reasons ≈ 800 tokens) with thinking
 * off. Kept small because it is RESERVED against the same per-minute budget the
 * stage-1 call just used — see the max_completion_tokens note above. */
// 1300: the answer is now a graded rubric (6 grades + a reason per panel),
// measured at roughly 50 tokens a panel before the reason on qwen3.8.
// 1300 → 900 (2026-11-23): measured 524–533 completion tokens for eight graded
// panels with reasons. Temperature 0.1: this call MEASURES (see CallPlan).
const RERANK_PLAN: CallPlan = { label: "rerank", reasoning: "none", maxTokens: 900, temperature: 0.1 };

async function rerank(
  configured: Provider[],
  image: unknown,
  rawCount: unknown,
  rawTraits: unknown,
  /** The key stage 1 just used ("primary"/"secondary"), tried LAST here. */
  avoid = ""
) {
  if (!isUsableImage(image)) {
    return NextResponse.json({ error: "missing or oversized sheet image" }, { status: 400 });
  }
  const count = Number(rawCount);
  if (!Number.isInteger(count) || count < RERANK_MIN || count > RERANK_MAX) {
    return NextResponse.json({ error: "bad panel count" }, { status: 400 });
  }
  const traits =
    typeof rawTraits === "string" ? rawTraits.replace(/[^A-Za-z0-9 ,.'/:;-]/g, " ").slice(0, 320) : "";
  const messages = buildRerankMessages(image, count, traits.trim());

  // ⚠️ THE OTHER KEY FIRST (2026-11-23, measured). One scan's two calls on the
  // same key left tpm=589/8000 — that key could not serve another scan for a
  // minute. Stage 1 says which key it used; the rerank starts on the other, so
  // each key carries one call per scan and two scans a minute fit. Falls back
  // to a random start when stage 1 didn't say (or there is one key).
  const preferred = configured.filter((p) => p.label !== avoid);
  const rest = configured.filter((p) => p.label === avoid);
  const start = Math.floor(Math.random() * Math.max(1, preferred.length));
  const order = [
    ...preferred.map((_, i) => preferred[(start + i) % preferred.length]),
    ...rest,
  ];
  const failures: { label: string; error: string; detail?: string }[] = [];

  for (const provider of order) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await callProvider(provider, messages, RERANK_PLAN, controller.signal);
    } catch (err) {
      console.error(`pokematch rerank: ${provider.label} request failed:`, err);
      failures.push({ label: provider.label, error: "judge_unavailable" });
      continue;
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      console.error(`pokematch rerank: ${provider.label} responded`, res.status, raw);
      failures.push({
        label: provider.label,
        error: res.status === 429 ? "rate_limited_upstream" : "judge_unavailable",
        detail:
          res.status === 429
            ? summarizeRateLimit(raw, res.headers.get("retry-after"), res.headers)
            : upstreamErrorCode(res.status, raw),
      });
      continue;
    }
    const payload = (await res.json().catch(() => null)) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    } | null;
    const content = payload?.choices?.[0]?.message?.content ?? "";
    const parsed = extractJson(content);
    const ranked = normalizeRerank(parsed, count);
    const u = payload?.usage;
    if (ranked.length === 0) {
      failures.push({
        label: provider.label,
        error: "judge_unusable",
        detail: describeUnusable(content, parsed),
      });
      continue;
    }
    return NextResponse.json({
      order: ranked,
      model: provider.model,
      provider: `${provider.label}/${RERANK_PLAN.label}`,
      usage: u
        ? `prompt=${u.prompt_tokens} completion=${u.completion_tokens}${
            tpmHeadroom(res.headers) ? ` ${tpmHeadroom(res.headers)}` : ""
          }`
        : undefined,
    });
  }

  // The client keeps the stage-1 order on any failure, so this only feeds ?debug.
  return NextResponse.json(
    { error: failures.at(-1)?.error ?? "judge_unavailable", keys: summarizeFailures(failures) },
    { status: failures.some((f) => f.error === "rate_limited_upstream") ? 429 : 502 }
  );
}
