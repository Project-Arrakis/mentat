// breachDraw.js -- how a worm breach looks on the canvas, at its exact point.
//
// Breaching: rings churn outward from a darkening mound. Has breached: the
// mound settles and fades. Gone: a short fade. Under reduced motion nothing
// moves: one ring and the mound are drawn still, and the mound dims in two
// steps instead of fading. The context is passed in so this can be tested
// without a browser. Returns the radius the mark takes up, in pixels.

const TAU = Math.PI * 2;
const hash = (n) => { let x = Math.imul(n | 0, 0x9e3779b1) ^ 0x85ebca6b; x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d); return ((x ^ (x >>> 12)) >>> 0) / 4294967296; };

export function drawBreach(ctx, S, look, sx, sy, perf, reduced, base = 1) {
  const fade = reduced ? (look.alpha > 0.5 ? 1 : 0.5) : look.alpha;
  ctx.save();
  ctx.lineWidth = 2.2; ctx.strokeStyle = `${S.ripple}1)`;
  if (look.phase === "churn") {
    const rings = reduced ? [0.55] : [0, 1 / 3, 2 / 3].map((o) => ((perf / 1700) + o) % 1);
    for (const p of rings) { ctx.globalAlpha = base * (reduced ? 0.9 : (1 - p) * 0.9); ctx.beginPath(); ctx.arc(sx, sy, 8 + p * 30, 0, TAU); ctx.stroke(); }
    if (!reduced) {
      ctx.fillStyle = S.worm;
      for (let k = 0; k < 10; k += 1) {
        const a = hash(k + 3) * TAU; const q = ((perf / 900) + hash(k)) % 1;
        ctx.globalAlpha = base * (1 - q) * 0.8;
        ctx.fillRect(sx + Math.cos(a) * (6 + q * 22) - 1, sy + Math.sin(a) * (6 + q * 22) * 0.6 - q * 10 - 1, 2.4, 2.4);
      }
    }
    ctx.globalAlpha = base; ctx.fillStyle = S.worm; ctx.strokeStyle = S.ink; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.ellipse(sx, sy, 9, 6.5, 0, 0, TAU); ctx.fill(); ctx.stroke();
  } else if (look.phase === "mound") {
    ctx.globalAlpha = base * fade * 0.85; ctx.fillStyle = S.worm;
    ctx.beginPath(); ctx.ellipse(sx, sy, 10, 7, 0, 0, TAU); ctx.fill();
    ctx.globalAlpha = base * fade; ctx.strokeStyle = S.ink; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.ellipse(sx, sy, 10, 7, 0, 0, TAU); ctx.stroke();
    ctx.globalAlpha = base * fade * 0.6; ctx.setLineDash([3, 3]); ctx.strokeStyle = `${S.ripple}1)`; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(sx, sy, 17, 0, TAU); ctx.stroke();
  } else {
    const a = reduced ? 0.5 : look.alpha;
    ctx.globalAlpha = base * a * 0.8; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.arc(sx, sy, reduced ? 17 : 17 - look.p * 9, 0, TAU); ctx.stroke();
  }
  ctx.restore();
  return 17;
}
