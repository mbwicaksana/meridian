import { useEffect, useId, useRef, useState } from "react";
import { cardDate, cardSize, drawCard, drawDetails, drawPerformance, loadArtwork } from './PnlArtwork';

export type PnlCardData = {
  title: string; date: string; value: number | null; unit: "SOL" | "USD";
  filename: string;
} & (
  | { kind: 'trade'; returnPct: number | null; duration: string; exit: string }
  | { kind: 'performance'; trades: number | null; wins: number | null; losses: number | null }
  | { kind: 'wallet'; returnPct: number | null; capturedAt: string }
);
export const cardNumber = (v: unknown): number | null =>
  (typeof v === "number" || typeof v === "string" && v.trim() !== "") && Number.isFinite(Number(v)) ? Number(v) : null;
export const safeCardId = (v: unknown) => String(v ?? "unknown").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 140) || "unknown";

const signOf = (n: number) => n < 0 ? '-' : n > 0 ? '+' : '';

export function cardPercent(value: unknown) {
  const n = cardNumber(value);
  if (n == null) return '—';
  const absolute = Math.abs(n);
  const digits = absolute > 0 && absolute < .01 ? absolute.toPrecision(2) : absolute.toFixed(2);
  return `${signOf(n)}${digits}%`;
}

function amountText(n: number, unit: PnlCardData['unit']) {
  const absolute = Math.abs(n);
  const dollars = unit === 'USD';
  if (absolute > 0 && absolute < (dollars ? .01 : 1e-9)) {
    return `${signOf(n)}${dollars ? '$' : ''}${absolute.toPrecision(2)}${dollars ? '' : ' SOL'}`;
  }
  const digits = absolute.toLocaleString('en-US', {
    minimumFractionDigits: dollars ? 2 : 3, maximumFractionDigits: dollars ? 2 : 9,
  });
  return `${signOf(n)}${dollars ? '$' : ''}${digits}${dollars ? '' : ' SOL'}`;
}

export async function renderPnlCard(data: PnlCardData): Promise<HTMLCanvasElement> {
  const art = await loadArtwork();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = cardSize;
  const c = canvas.getContext('2d', { willReadFrequently: true });
  if (!c) throw new Error('Canvas is unavailable in this browser.');
  const value = cardNumber(data.value);
  const amount = value == null ? '—' : amountText(value, data.unit);
  const percent = data.kind === 'trade' ? cardNumber(data.returnPct) : null;
  const headline = percent === null ? amount.replace(/ SOL$/, '') : cardPercent(percent);
  drawCard(c, art, data.title, data.date, data.unit, headline, Math.sign(value ?? 0));
  if (data.kind === 'performance') {
    drawPerformance(c, data.trades, data.wins, data.losses);
  } else if (data.kind === 'wallet') {
    drawDetails(c, 'Change', cardPercent(data.returnPct), data.capturedAt);
  } else {
    drawDetails(c, percent == null ? 'Return' : 'Realized P&L', percent == null ? '—' : amount, data.date, data);
  }
  return canvas;
}

async function cardImage(data: PnlCardData) {
  const canvas = await renderPnlCard(data);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
    b => b ? resolve(b) : reject(new Error('PNG encoding failed.')), 'image/png'));
  return URL.createObjectURL(blob);
}

export function DownloadPnlCard({ data, disabledReason }: { data: PnlCardData; disabledReason?: string }) {
  // Calendar polling can change the result while a preview is open. Remount
  // only for changed content, so an old preview cannot label a new download.
  const unavailable = disabledReason || (cardNumber(data.value) == null ? 'Result unavailable.' : undefined);
  return <CardActions key={JSON.stringify([data, unavailable])} data={data} unavailable={unavailable} />;
}

function CardActions({ data, unavailable }: { data: PnlCardData; unavailable?: string }) {
  const [preview, setPreview] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const id = useId();
  const current = useRef(true);
  const previewUrl = useRef<string | undefined>(undefined);
  useEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    };
  }, []);

  async function show(download: boolean) {
    if (busy || unavailable) return;
    if (preview && !download) {
      URL.revokeObjectURL(preview);
      previewUrl.current = undefined;
      setPreview(undefined);
      return;
    }
    setBusy(true); setError('');
    try {
      const url = preview ?? await cardImage(data);
      if (!current.current) { URL.revokeObjectURL(url); return; }
      if (!download) { previewUrl.current = url; setPreview(url); return; }
      const link = document.createElement('a');
      link.href = url;
      link.download = data.filename;
      document.body.appendChild(link);
      try { link.click(); } finally {
        link.remove();
        if (!preview) window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'PNG export failed. Please retry.'); }
    finally { setBusy(false); }
  }
  return <div className="pnl-export">
    <div className="button-row">
      <button type="button" className="button secondary" disabled={busy || !!unavailable} onClick={() => show(true)}>Download PNG</button>
      <button type="button" className="button secondary" disabled={busy || !!unavailable} onClick={() => show(false)}
        aria-expanded={!!preview && !unavailable} aria-controls={id}>{preview ? 'Hide preview' : 'Preview card'}</button>
    </div>
    {unavailable && <p className="muted">{unavailable}</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    <div id={id}>{preview && !unavailable && data.value != null && <img src={preview} width={cardSize} height={cardSize}
      alt={`${data.title} · ${cardDate(data.date)} · ${amountText(data.value, data.unit)}`} />}</div>
  </div>;
}
