// PokéMatch production eval harness (2026-11-23 evaluate/improve loop).
//
// HOW TO USE: open https://skillprac.vercel.app/<any page> in a browser, paste
// this whole file into the devtools console (or an automation JS tool), then:
//
//   const face = await __pm.spriteFace("gardevoir");            // a Pokemon as the "face"
//   await __pm.run(face, "label");                               // stage 1 + rerank, like the app
//   await __pm.gradeWith(face, ["kirlia","gallade"], "mouth: wide open smile"); // grader only
//
// For a HUMAN-LIKE face without using anyone's photo, render the app's own
// avatar: open /vrmmotion?debug, set expressions on
// window.__vrmDebug.vrm.expressionManager ("happy", "aa"…), then
// document.querySelector("canvas").toDataURL() (preserveDrawingBuffer is on)
// and crop the head to a 448² JPEG. Don't send real people's photos here.
//
// It mirrors the app's real requests: allowlist = pokedex minus BANNED_SLUGS
// (keep in sync with lib/pokematch/curatedPool.ts), 448² face JPEG q0.85,
// contact sheet identical to lib/pokematch/contactSheet.ts, rerank "avoid"
// = stage 1's key. It does NOT replay the client-side assembly
// (assembleDisplayed / guards) — read the rerank order, then reason about it,
// or replay through tests/pokematchAssemble.test.ts.
//
// ⚠️ Costs real Groq quota (~6K tokens per run, 8K per minute per key). Space
// runs ~30 s apart; usage strings carry "tpm=remaining/limit".
window.__pm = (() => {
  const BANNED = new Set(["grimer","muk","grimer_alola","muk_alola","koffing","weezing","weezing_galar","trubbish","garbodor","gulpin","swalot","stunfisk","stunfisk_galar","pyukumuku","amoonguss","foongus","shiinotic","morelull","slugma","magcargo","magikarp","feebas","sunkern","metapod","kakuna","silcoon","cascoon","hypno","drowzee","jynx","smoochum","mr_mime","mime_jr","mr_rime","spiritomb","yamask","cofagrigus","banette","shuppet","voltorb","electrode","voltorb_hisui","electrode_hisui","ditto","unown","magnemite","magneton","magnezone","geodude","graveler","golem"]);
  let dex = null;
  const getDex = async () => (dex ??= await fetch("/pokemon/pokedex.json").then((r) => r.json()));
  const loadImg = (src) => new Promise((res) => { const i = new Image(); i.crossOrigin = "anonymous"; i.onload = () => res(i); i.onerror = () => res(null); i.src = src; });
  async function spriteFace(slug) {
    const img = await loadImg(`/pokemon/img/${slug}.webp`);
    const c = document.createElement("canvas"); c.width = c.height = 448;
    const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, 448, 448);
    const s = Math.min(400 / img.naturalWidth, 400 / img.naturalHeight);
    x.drawImage(img, (448 - img.naturalWidth * s) / 2, (448 - img.naturalHeight * s) / 2, img.naturalWidth * s, img.naturalHeight * s);
    return c.toDataURL("image/jpeg", 0.85);
  }
  async function sheet(faceUrl, slugs) {
    const face = await loadImg(faceUrl);
    const arts = await Promise.all(slugs.map((s) => loadImg(`/pokemon/img/${s}.webp`)));
    const panels = slugs.map((slug, i) => ({ slug, img: arts[i] })).filter((p) => p.img);
    const FACE = 448, CELL = 224, COLS = 4;
    const rows = Math.ceil(panels.length / COLS);
    const c = document.createElement("canvas"); c.width = FACE + COLS * CELL; c.height = Math.max(FACE, rows * CELL);
    const x = c.getContext("2d");
    x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
    x.drawImage(face, 0, 0, FACE, FACE);
    x.fillStyle = "#222"; x.fillRect(FACE, 0, 4, c.height);
    panels.forEach(({ img }, i) => {
      const px = FACE + (i % COLS) * CELL, py = Math.floor(i / COLS) * CELL;
      x.strokeStyle = "#d0d0d0"; x.lineWidth = 2; x.strokeRect(px + 1, py + 1, CELL - 2, CELL - 2);
      const pad = 18, box = CELL - pad * 2;
      const s = Math.min(box / img.naturalWidth, box / img.naturalHeight);
      const w = img.naturalWidth * s, h = img.naturalHeight * s;
      x.drawImage(img, px + (CELL - w) / 2, py + (CELL - h) / 2 + 6, w, h);
      x.fillStyle = "#111"; x.beginPath(); x.arc(px + 24, py + 24, 18, 0, Math.PI * 2); x.fill();
      x.fillStyle = "#fff"; x.font = "bold 22px sans-serif"; x.textAlign = "center"; x.textBaseline = "middle";
      x.fillText(String(i + 1), px + 24, py + 25);
    });
    return { dataUrl: c.toDataURL("image/jpeg", 0.85), slugs: panels.map((p) => p.slug) };
  }
  const post = (body) => fetch("/api/pokematch/judge", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));
  // Full two-stage run. `traitsOverride` lets you emulate the client's
  // measured-expression override (withMeasuredExpression).
  async function run(faceUrl, label, traitsOverride) {
    const d = await getDex();
    const candidates = Object.entries(d).filter(([s]) => !BANNED.has(s)).map(([slug, e]) => ({ slug, nameEn: e.nameEn }));
    const t0 = performance.now();
    const s1 = await post({ image: faceUrl, description: "", candidates });
    const out = { label, s1: { status: s1.status, ms: Math.round(performance.now() - t0) } };
    if (s1.status !== 200) { out.s1.err = s1.data; return out; }
    const p = s1.data;
    Object.assign(out.s1, { provider: p.provider, usage: p.usage, traits: p.traits, traitsKo: p.traitsKo, failedFirst: p.failedFirst, picks: p.picks.map((k) => `${k.slug}[${(k.match || []).join(",")}] ${k.reason}`) });
    const sh = await sheet(faceUrl, p.picks.map((k) => k.slug));
    const t2 = performance.now();
    const s2 = await post({ mode: "rerank", image: sh.dataUrl, count: sh.slugs.length, traits: traitsOverride ?? (p.traits || ""), avoid: (p.provider || "").split("/")[0] });
    out.s2 = { status: s2.status, ms: Math.round(performance.now() - t2) };
    if (s2.status !== 200) { out.s2.err = s2.data; return out; }
    Object.assign(out.s2, { provider: s2.data.provider, usage: s2.data.usage, order: s2.data.order.map((o) => `${sh.slugs[o.n - 1]} ${o.score ?? "?"} [${o.grades ?? ""}] ${o.reason || ""}`) });
    return out;
  }
  // Grader only, on a fixed sheet — for consistency checks (grade twice, diff).
  async function gradeWith(faceUrl, slugs, traits = "") {
    const sh = await sheet(faceUrl, slugs);
    const r = await post({ mode: "rerank", image: sh.dataUrl, count: sh.slugs.length, traits });
    if (r.status !== 200) return { status: r.status, err: r.data };
    return { provider: r.data.provider, usage: r.data.usage, order: r.data.order.map((o) => `${sh.slugs[o.n - 1]} ${o.score ?? "?"} [${o.grades ?? ""}] ${o.reason || ""}`) };
  }
  return { spriteFace, sheet, run, gradeWith, getDex };
})();
"harness ready";
