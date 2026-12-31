/**
 * Draws the artwork of the built-in skin. Needs `rsvg-convert` and ImageMagick.
 *
 *   bun plugins/skin-mira/art/generate.ts
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const out = path.join(import.meta.dirname, "..", "assets");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mira-skin-art-"));

/** One frame is drawn on a 200×180 canvas and exported at twice the largest display size. */
const WIDTH = 400;
const HEIGHT = 360;

const INK = "#3a211b";
const LINE = "#a8482a";

const BODY =
  "M100 34C107 68 128 86 166 98C177 102 177 113 167 117C146 124 137 136 131 153C127 164 116 163 100 163C84 163 73 164 69 153C63 136 54 124 33 117C23 113 23 102 34 98C72 86 93 68 100 34Z";

type Eyes = "open" | "closed" | "happy" | "wide" | "cross" | "left" | "right" | "down";
type Mouth = "smile" | "open" | "flat" | "o" | "wavy";

interface Pose {
  /** Moves the whole character up, leaving the feet of a standing pose on the baseline. */
  lift?: number;
  /** Horizontal and vertical stretch around the baseline. */
  sx?: number;
  sy?: number;
  lean?: number;
  eyes?: Eyes;
  mouth?: Mouth;
  feet?: readonly [number, number];
  /** Where the companion dot is. */
  dot?: readonly [number, number];
  dull?: boolean;
  blush?: number;
  /** Drawn behind and in front of the body. */
  behind?: string;
  front?: string;
}

const n = (value: number) => Number(value.toFixed(2));
const wave = (t: number) => Math.sin(t * Math.PI * 2);
const bump = (t: number) => Math.sin(t * Math.PI);

function eye(x: number, y: number, kind: Eyes): string {
  const line = (d: string) =>
    `<path d="${d}" fill="none" stroke="${INK}" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  if (kind === "closed") return line(`M${x - 6} ${y}q6 5 12 0`);
  if (kind === "happy") return line(`M${x - 6} ${y + 2}q6 -9 12 0`);
  if (kind === "cross") return line(`M${x - 5} ${y - 5}l10 10M${x + 5} ${y - 5}l-10 10`);
  const dx = kind === "left" ? -2.5 : kind === "right" ? 2.5 : 0;
  const dy = kind === "down" ? 3 : 0;
  const [rx, ry] = kind === "wide" ? [6.6, 8.2] : [5.2, 7];
  return `<ellipse cx="${x + dx}" cy="${y + dy}" rx="${rx}" ry="${ry}" fill="${INK}"/><circle cx="${x + dx + 1.8}" cy="${y + dy - 2.6}" r="2.1" fill="#fff"/>`;
}

function mouth(kind: Mouth): string {
  if (kind === "open") return `<path d="M93 119q7 13 14 0z" fill="${INK}"/>`;
  if (kind === "o") return `<ellipse cx="100" cy="123" rx="3.6" ry="4.6" fill="${INK}"/>`;
  const d = kind === "flat" ? "M95 123h10" : kind === "wavy" ? "M92 124q4 -5 8 0t8 0" : "M94 120q6 6 12 0";
  return `<path d="${d}" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round"/>`;
}

function draw(pose: Pose): string {
  const {
    lift = 0,
    sx = 1,
    sy = 1,
    lean = 0,
    eyes = "open",
    mouth: lips = "smile",
    feet = [0, 0],
    dot = [166, 56],
    dull = false,
    blush = 0.5,
    behind = "",
    front = "",
  } = pose;
  const shadow = n(Math.max(0.5, 1 - lift / 40));
  const foot = (x: number, up: number) =>
    `<ellipse cx="${x}" cy="${n(163 - up)}" rx="11" ry="7" fill="#b9532f" stroke="${LINE}" stroke-width="2"/>`;
  const top = dull ? "#c9a596" : "#f09c78";
  const bottom = dull ? "#a47767" : "#cf663f";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 200 180">
<defs><linearGradient id="b" x1="0" y1="0" x2=".6" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient></defs>
<ellipse cx="100" cy="171" rx="${n(48 * shadow)}" ry="${n(5 * shadow)}" fill="#000" opacity=".13"/>
<g transform="translate(0 ${n(-lift)}) rotate(${n(lean)} 100 168) translate(100 170) scale(${n(sx)} ${n(sy)}) translate(-100 -170)">
${behind}
${foot(83, feet[0])}${foot(117, feet[1])}
<path d="${BODY}" fill="url(#b)" stroke="${dull ? "#86594a" : LINE}" stroke-width="2.6" stroke-linejoin="round"/>
<path d="M97 58C91 76 80 89 62 98" fill="none" stroke="#fff" stroke-opacity=".38" stroke-width="5" stroke-linecap="round"/>
<ellipse cx="71" cy="121" rx="8" ry="4.6" fill="#ff5f57" opacity="${blush}"/><ellipse cx="129" cy="121" rx="8" ry="4.6" fill="#ff5f57" opacity="${blush}"/>
${eye(84, 108, eyes)}${eye(116, 108, eyes)}${mouth(lips)}
</g>
<circle cx="${n(dot[0])}" cy="${n(dot[1] - lift * 0.6)}" r="9" fill="#36343a" stroke="#f6f0e8" stroke-width="2.5"/>
${front}
</svg>`;
}

const sparkle = (x: number, y: number, r: number, color = "#f2b34c") =>
  r <= 0.5
    ? ""
    : `<path d="M${x} ${n(y - r)}Q${x} ${y} ${n(x + r)} ${y}Q${x} ${y} ${x} ${n(y + r)}Q${x} ${y} ${n(x - r)} ${y}Q${x} ${y} ${x} ${n(y - r)}Z" fill="${color}"/>`;

const zed = (x: number, y: number, s: number, opacity: number) =>
  `<path d="M${n(x)} ${n(y)}h${n(s)}l${n(-s)} ${n(s)}h${n(s)}" fill="none" stroke="#8d86b8" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" opacity="${n(opacity)}"/>`;

/** The speech bubble with an exclamation mark that asks for attention. */
const ATTENTION = `<g><circle cx="40" cy="48" r="23" fill="#fffdf9" stroke="#c9b9ae" stroke-width="2.5"/><circle cx="57" cy="73" r="4.5" fill="#fffdf9" stroke="#c9b9ae" stroke-width="2"/><path d="M40 36v15" stroke="#d97757" stroke-width="6" stroke-linecap="round"/><circle cx="40" cy="61" r="3.5" fill="#d97757"/></g>`;

const hand = (x: number, y: number) =>
  `<circle cx="${n(x)}" cy="${n(y)}" r="10" fill="#ec9470" stroke="${LINE}" stroke-width="2.4"/>`;

const book = (flip: number) =>
  `<g stroke="#4d6b8a" stroke-width="2.6" stroke-linejoin="round"><path d="M66 132Q84 126 100 135Q116 126 134 132V160Q116 154 100 163Q84 154 66 160Z" fill="#6f93b8"/><path d="M71 134Q86 130 100 138Q114 130 129 134V154Q114 150 100 158Q86 150 71 154Z" fill="#fffaf2"/><path d="M100 138Q${n(100 + 26 * Math.cos(flip * Math.PI))} ${n(130 - 6 * bump(flip))} ${n(100 + 29 * Math.cos(flip * Math.PI))} ${n(136 - 12 * bump(flip))}" fill="none" stroke="#c9b9ae" stroke-width="2"/></g>${hand(66, 147)}${hand(134, 147)}`;

const pencil = (x: number, t: number) =>
  `<g><rect x="56" y="146" width="88" height="22" rx="4" fill="#fffaf2" stroke="#c9b9ae" stroke-width="2.4"/><path d="M66 158q5 -6 10 0t10 0t10 0t10 0" fill="none" stroke="#8a7b73" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${n(60 * t + 4)} 100"/></g><g transform="translate(${n(x)} ${n(155 - Math.abs(wave(t * 3)) * 3)}) rotate(38)"><path d="M0 0l-5 -10h10z" fill="#e9c9a0" stroke="#7d5a2c" stroke-width="1.6" stroke-linejoin="round"/><rect x="-5" y="-32" width="10" height="22" rx="2" fill="#f2b34c" stroke="#7d5a2c" stroke-width="2"/></g>${hand(x + 11, 142)}`;

const terminal = (t: number) => {
  const length = n(8 + 30 * t);
  return `<g><rect x="62" y="130" width="76" height="40" rx="7" fill="#2b2a30" stroke="#f6f0e8" stroke-width="2.5"/><path d="M71 142l6 5l-6 5" fill="none" stroke="#8fd6a8" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M82 152h${length}" stroke="#8fd6a8" stroke-width="3" stroke-linecap="round"/><path d="M82 142h24" stroke="#77737f" stroke-width="3" stroke-linecap="round"/></g>${hand(60, 150)}${hand(140, 150)}`;
};

const keyboard = (i: number) => {
  const keys = [0, 1, 2, 3, 4, 5]
    .map((k) => `<rect x="${64 + k * 12.4}" y="152" width="9" height="7" rx="2" fill="${k === (i * 5) % 6 ? "#f09c78" : "#f6f0e8"}"/>`)
    .join("");
  return `<rect x="58" y="146" width="84" height="22" rx="6" fill="#57545e" stroke="#36343a" stroke-width="2.4"/>${keys}${hand(70, i % 2 ? 140 : 148)}${hand(130, i % 2 ? 148 : 140)}`;
};

/** Frame count, frames per second and the pose of each frame; `t` runs from 0 to just under 1. */
const STATES: Record<string, { frames: number; fps: number; pose(t: number, i: number): Pose }> = {
  idle: {
    frames: 12,
    fps: 8,
    pose: (t, i) => ({
      sx: 1 + 0.012 * wave(t),
      sy: 1 - 0.018 * wave(t),
      eyes: i === 9 ? "closed" : "open",
      dot: [166, 56 + 4 * wave(t)],
    }),
  },
  running: {
    frames: 8,
    fps: 12,
    pose: (t) => ({
      lift: 7 * Math.abs(wave(t)),
      lean: 5,
      feet: [Math.max(0, 9 * wave(t)), Math.max(0, -9 * wave(t))],
      mouth: "open",
      dot: [164 + 6 * wave(t), 62 - 6 * wave(t * 2)],
      behind: `<path d="M${n(36 - 8 * t)} 134h-18M${n(44 - 8 * ((t + 0.5) % 1))} 149h-14" stroke="#d9a18b" stroke-width="4" stroke-linecap="round"/>`,
    }),
  },
  waiting: {
    frames: 10,
    fps: 8,
    pose: (t) => ({
      eyes: "wide",
      mouth: "o",
      lift: 4 * Math.max(0, wave(t)),
      dot: [166, 58],
      front: `${ATTENTION}${hand(166 + 4 * wave(t * 2), 86 - 3 * Math.abs(wave(t)))}`,
    }),
  },
  done: {
    frames: 12,
    fps: 12,
    pose: (t) => ({
      lift: 18 * Math.max(0, wave(t)),
      sx: t > 0.5 ? 1 + 0.07 * wave(t - 0.5) : 1 - 0.03 * wave(t),
      sy: t > 0.5 ? 1 - 0.08 * wave(t - 0.5) : 1 + 0.04 * wave(t),
      eyes: "happy",
      mouth: "open",
      blush: 0.75,
      front: `${sparkle(36, 62, 11 * bump(t))}${sparkle(176, 92, 9 * bump((t + 0.35) % 1))}${sparkle(62, 30, 8 * bump((t + 0.65) % 1), "#e8906f")}`,
    }),
  },
  error: {
    frames: 8,
    fps: 8,
    pose: (t) => ({
      lean: 2.5 * wave(t),
      sy: 0.95,
      sx: 1.03,
      eyes: "cross",
      mouth: "wavy",
      dull: true,
      blush: 0.2,
      dot: [168, 132],
      front: `<path d="M142 ${n(72 + 14 * t)}c6 9 9 13 9 17a9 9 0 0 1 -18 0c0 -4 3 -8 9 -17z" fill="#8cc4e8" stroke="#4d86ad" stroke-width="2" opacity="${n(1 - t * 0.7)}"/>`,
    }),
  },
  thinking: {
    frames: 12,
    fps: 10,
    pose: (t) => ({
      eyes: t < 0.5 ? "left" : "right",
      mouth: "flat",
      lean: -3,
      dot: [100 + 56 * Math.cos(t * Math.PI * 2), 34 + 12 * Math.sin(t * Math.PI * 2)],
      front: [0, 1, 2]
        .map((k) => `<circle cx="${20 + k * 13}" cy="${n(56 - k * 9)}" r="${3 + k * 1.5}" fill="#b9a79c" opacity="${t * 4 > k + 0.5 ? 1 : 0.25}"/>`)
        .join(""),
    }),
  },
  reading: {
    frames: 10,
    fps: 8,
    pose: (t) => ({
      eyes: "down",
      mouth: "flat",
      sy: 1 - 0.01 * wave(t),
      front: book(t < 0.6 ? 0 : (t - 0.6) / 0.4),
    }),
  },
  editing: {
    frames: 10,
    fps: 10,
    pose: (t) => ({ eyes: "down", lean: 2 * wave(t), front: pencil(74 + 46 * t, t) }),
  },
  command: {
    frames: 10,
    fps: 8,
    pose: (t) => ({
      eyes: "down",
      mouth: "flat",
      dot: [166, 56 + 3 * wave(t)],
      front: terminal(t),
    }),
  },
  typing: {
    frames: 8,
    fps: 10,
    pose: (_t, i) => ({
      eyes: "down",
      mouth: i % 4 < 2 ? "smile" : "o",
      sy: i % 2 ? 0.99 : 1,
      front: keyboard(i),
    }),
  },
  sleeping: {
    frames: 12,
    fps: 5,
    pose: (t) => ({
      sx: 1.05 + 0.02 * wave(t),
      sy: 0.9 - 0.025 * wave(t),
      eyes: "closed",
      mouth: "o",
      dot: [162, 150],
      front: `${zed(130 + 8 * t, 60 - 18 * t, 9 + 5 * t, bump(t))}${zed(148 + 8 * ((t + 0.5) % 1), 62 - 30 * ((t + 0.5) % 1), 9 + 6 * ((t + 0.5) % 1), bump((t + 0.5) % 1))}`,
    }),
  },
  hover: {
    frames: 8,
    fps: 10,
    pose: (t) => ({
      eyes: "wide",
      mouth: "open",
      blush: 0.8,
      lift: 3 * Math.abs(wave(t)),
      dot: [160, 52 - 5 * Math.abs(wave(t))],
      front: `${sparkle(38, 66, 6 + 3 * wave(t))}${sparkle(178, 84, 6 - 3 * wave(t))}`,
    }),
  },
  poke: {
    frames: 8,
    fps: 14,
    pose: (_t, i) => {
      const squash = [0.2, 0.19, 0.1, -0.08, -0.05, 0.05, 0.02, 0][i]!;
      return {
        sx: 1 + squash * 0.8,
        sy: 1 - squash,
        eyes: i < 3 ? "cross" : "happy",
        mouth: i < 3 ? "o" : "open",
        blush: 0.8,
        front: i < 4 ? `${sparkle(32, 80, 10 - i * 2)}${sparkle(170, 76, 10 - i * 2)}` : "",
      };
    },
  },
  greet: {
    frames: 14,
    fps: 10,
    pose: (t, i) => ({
      eyes: i > 1 && i < 12 ? "happy" : "open",
      mouth: i > 0 && i < 13 ? "open" : "smile",
      lean: -4 * bump(t),
      dot: [166 - 8 * bump(t), 56 - 14 * bump(t)],
      front: i > 0 && i < 13 ? hand(170 + 9 * wave(t * 3), 82 - 6 * Math.abs(wave(t * 3))) : "",
    }),
  },
};

function webp(inputs: readonly string[], name: string, ...options: string[]): void {
  execFileSync("magick", [...inputs, ...options, "-strip", path.join(out, name)]);
}

/** A soft wash with a few small stars; the lower middle stays empty so that text reads well. */
function background(width: number, height: number, dark: boolean, glowX: number): string {
  const [from, to] = dark ? ["#1b1a24", "#131318"] : ["#fdfaf5", "#f6efe6"];
  const star = dark ? "#e9d9c8" : "#d9a18b";
  // A fixed sequence, so that the artwork is the same on every run.
  let seed = width;
  const next = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  const stars = Array.from({ length: Math.round((width * height) / 26000) }, () => {
    const x = n(next() * width);
    const y = n(next() ** 2 * height);
    const size = next();
    return size > 0.86
      ? `<g opacity="${dark ? 0.55 : 0.6}">${sparkle(x, y, 5 + 7 * next(), star)}</g>`
      : `<circle cx="${x}" cy="${y}" r="${n(0.8 + size * 1.4)}" fill="${star}" opacity="${dark ? 0.45 : 0.4}"/>`;
  }).join("");
  const glow = (id: string, color: string, opacity: number) =>
    `<radialGradient id="${id}"><stop offset="0" stop-color="${color}" stop-opacity="${opacity}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient>${glow("warm", "#d97757", dark ? 0.2 : 0.18)}${glow("cool", dark ? "#6c6ad6" : "#f2c27a", dark ? 0.16 : 0.2)}</defs>
<rect width="100%" height="100%" fill="url(#bg)"/>
<circle cx="${n(width * glowX)}" cy="0" r="${n(width * 0.55)}" fill="url(#warm)"/>
<circle cx="${n(width * (1 - glowX))}" cy="${height}" r="${n(width * 0.5)}" fill="url(#cool)"/>
<path d="M${n(width * 0.06)} ${n(height * 0.42)}Q${n(width * 0.2)} ${n(height * 0.02)} ${n(width * 0.62)} ${n(height * 0.09)}" fill="none" stroke="${star}" stroke-opacity=".35" stroke-width="3" stroke-linecap="round" stroke-dasharray="0.1 14"/>
${stars}
</svg>`;
}

fs.mkdirSync(out, { recursive: true });
for (const [state, { frames, fps, pose }] of Object.entries(STATES)) {
  const pngs = Array.from({ length: frames }, (_, i) => {
    const png = path.join(tmp, `${state}-${i}.png`);
    execFileSync("rsvg-convert", ["-o", png], { input: draw(pose(i / frames, i)) });
    return png;
  });
  webp(pngs, `${state}.webp`, "+append", "-quality", "90", "-define", "webp:alpha-quality=100");
  console.log(`${state}: ${frames} frames, ${fps} fps`);
}
for (const [name, width, height, glowX] of [
  ["window", 1600, 1000, 0.85],
  ["sidebar", 480, 1200, 0.2],
] as const) {
  for (const mode of ["light", "dark"]) {
    const png = path.join(tmp, `${name}-${mode}.png`);
    const svg = background(width, height, mode === "dark", glowX);
    execFileSync("rsvg-convert", ["-o", png], { input: svg });
    webp([png], `${name}-${mode}.webp`, "-quality", "88");
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
