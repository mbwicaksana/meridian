import '@fontsource-variable/dm-sans';
import '@fontsource-variable/space-grotesk';
import '@fontsource/space-mono/latin-400.css';

type Context = CanvasRenderingContext2D;
const sans = '"DM Sans Variable", sans-serif';
const display = '"Space Grotesk Variable", sans-serif';
const mono = '"Space Mono", monospace';
const paper = '#fff9e8', muted = '#c2c1b8', mint = '#75f3ac', coral = '#ff806e';
const left = 118, right = 1882, column = 772;
export const cardSize = 2000;

// The illustration is local. Its transparent highlights take the result color.
export async function loadArtwork() {
  const image = new Image();
  image.src = new URL('./pnl-astronaut.webp', import.meta.url).href;
  await Promise.all([
    image.decode(),
    Promise.allSettled([sans, display, mono].map(family => document.fonts.load(`400 48px ${family}`))),
  ]);
  return image;
}

export function cardDate(date: string, withTime = false) {
  const instant = new Date(date);
  if (!Number.isFinite(instant.getTime())) return '—';
  const day = instant.toLocaleDateString('en-GB', {
    timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric',
  }).toUpperCase();
  const clock = instant.toLocaleTimeString('en-GB', { timeZone: 'Asia/Jakarta', hour12: false });
  return withTime ? `${day}  ${clock} WIB` : `${day} / WIB`;
}

// Fit financial values in full. Only free-form names and reasons may ellipsize.
function line(c: Context, text: string, x: number, y: number, width: number, size: number,
  color = paper, weight = 400, family = sans, minSize = 0) {
  const style = () => {
    c.font = `${weight} ${size}px ${family}`;
    c.letterSpacing = `${size * (family === mono ? 0 : -.027)}px`;
  };
  style();
  const measured = c.measureText(text).width;
  if (measured > width) {
    size = Math.max(minSize, Math.floor(size * width / measured));
    style();
    if (minSize && c.measureText(text).width > width) {
      const chars = Array.from(text).slice(0, 100);
      while (chars.length && c.measureText(chars.join('') + '…').width > width) chars.pop();
      text = chars.join('') + '…';
    }
  }
  c.fillStyle = color;
  c.fillText(text, x, y, width);
  return x + Math.min(width, c.measureText(text).width);
}

export function drawCard(c: Context, art: HTMLImageElement, title: string, date: string,
  unit: string, headline: string, sign: number) {
  const accent = sign > 0 ? mint : sign < 0 ? coral : paper;
  c.fillStyle = '#000';
  c.fillRect(0, 0, cardSize, cardSize);
  const x = cardSize - art.width, y = cardSize - art.height;
  c.fillStyle = accent;
  c.fillRect(x, y, art.width, art.height);
  c.drawImage(art, x, y);

  c.save();
  c.translate(left - 14, 87);
  c.scale(1.96, 1.94);
  c.fillStyle = paper;
  c.fill(new Path2D('M7 50 17 15h4l11 19 11-19h4l10 35h-9l-5-20-11 18-11-18-5 20Z'));
  c.fillStyle = mint;
  c.fill(new Path2D('M32 5c1.4 7.5 2.5 9 9 11-6.5 2-7.6 3.5-9 11-1.4-7.5-2.5-9-9-11 6.5-2 7.6-3.5 9-11Z'));
  c.restore();
  const brand = line(c, 'Meridian', 234, 178, 350, 84, paper, 750);
  c.fillStyle = '#797c77';
  c.fillRect(brand + 48, 118, 4, 64);
  line(c, 'Solana DLMM', brand + 94, 172, 400, 56, muted);
  c.textAlign = 'right';
  line(c, cardDate(date), right, 171, 740, 46, paper, 400, mono);
  c.textAlign = 'left';
  c.fillStyle = '#484a47';
  c.fillRect(left, 278, right - left, 3);

  const end = line(c, title, left - 4, 441, 1080, 68, paper, 400, sans, 44);
  line(c, '/', end + 43, 437, 45, 49, '#797c77', 400, mono);
  line(c, unit, end + 103, 437, 122, 46, muted, 400, mono);
  line(c, headline, headline.startsWith('+') ? left - 28 : left - 10, 748, 1190, 280, accent, 700, display);
}

export function drawPerformance(c: Context, trades: number | null, wins: number | null, losses: number | null) {
  const rate = wins != null && trades != null && trades > 0 ? wins / trades : null;
  line(c, 'Closed trades', left, 963, 340, 52, muted);
  line(c, 'Win rate', 498, 963, 370, 52, muted);
  line(c, trades?.toLocaleString('en-US') ?? '—', left - 4, 1100, 324, 120, paper, 700, display);
  line(c, rate == null ? '—' : `${(rate * 100).toFixed(2)}%`, 494, 1100, 410, 120, paper, 700, display);
  if (trades == null || trades <= 0 || wins == null || losses == null || wins + losses > trades) return;

  // One segment per close on typical days. Bound density on high-volume days.
  const flat = trades - wins - losses;
  const segments = Math.min(trades, 48);
  const gap = 7, step = (column + gap) / segments;
  for (let i = 0; i < segments; i++) {
    const center = (i + .5) * trades / segments;
    c.fillStyle = center < wins ? mint : center < wins + flat ? '#e6dfca' : '#797d79';
    c.fillRect(left + i * step, 1191, step - gap, 80);
  }
  const maxWidth = flat ? 266 : 360;
  line(c, `${wins} ${wins === 1 ? 'win' : 'wins'}`, left, 1361, maxWidth, 52, mint, 700);
  c.textAlign = 'right';
  line(c, `${losses} ${losses === 1 ? 'loss' : 'losses'}`, left + column, 1361, maxWidth, 52, muted, 700);
  if (flat) {
    c.textAlign = 'center';
    line(c, `${flat} flat`, left + column / 2, 1361, 210, 48, paper, 500);
  }
  c.textAlign = 'left';
}

export function drawDetails(c: Context, label: string, result: string, timestamp: string,
  trade?: { duration: string; exit: string }) {
  line(c, label, left, 960, column, 52, muted);
  line(c, result, left - 4, 1090, column + 74, 116, paper, 700, display);
  c.fillStyle = '#484a47';
  c.fillRect(left, 1175, column, 3);
  if (trade) {
    line(c, 'Hold duration', left, 1288, 340, 48, muted);
    line(c, trade.duration, left, 1378, 324, 74, paper, 700, display);
    line(c, 'Exit reason', 498, 1288, 374, 48, muted);
    line(c, trade.exit, 498, 1378, 412, 68, paper, 600, sans, 38);
  }
  const y = trade ? 1570 : 1288;
  line(c, trade ? 'Closed' : 'Captured', left, y, 350, 48, muted);
  line(c, cardDate(timestamp, true), left, y + 85, column, 45, paper, 400, mono);
}
