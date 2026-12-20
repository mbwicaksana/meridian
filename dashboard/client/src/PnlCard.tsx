import { useState } from "react";

export type PnlCardData = {
  title: string; date: string; value: number | null; unit: "SOL" | "USD";
  filename: string; details?: [string, string][];
};
export const cardNumber = (v: unknown): number | null =>
  (typeof v === "number" || typeof v === "string" && v.trim() !== "") && Number.isFinite(Number(v)) ? Number(v) : null;
export const cardTime = (v: unknown) => {
  const d = new Date(String(v ?? ""));
  return Number.isFinite(d.getTime()) ? d.toLocaleString("en-GB", { timeZone: "Asia/Jakarta", hour12: false }) + " WIB" : "—";
};
export const safeCardId = (v: unknown) => String(v ?? "unknown").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 140) || "unknown";

export function renderPnlCard(data: PnlCardData): HTMLCanvasElement {
  const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1080;
  const c = canvas.getContext("2d"); if (!c) throw new Error("Canvas is unavailable in this browser.");
  const bg = c.createLinearGradient(0, 0, 1080, 1080);
  bg.addColorStop(0, "#071323"); bg.addColorStop(1, "#26204d"); c.fillStyle = bg; c.fillRect(0, 0, 1080, 1080);
  const accent = data.value != null && data.value < 0 ? "#ff998e" : "#8ef3d0";
  for (const [x, y, color] of [[900, 150, "#7054c050"], [100, 550, "#36cdb52b"]] as const) {
    const glow = c.createRadialGradient(x, y, 0, x, y, 650); glow.addColorStop(0, color); glow.addColorStop(1, "#00000000");
    c.fillStyle = glow; c.fillRect(0, 0, 1080, 1080);
  }
  c.save(); c.strokeStyle = accent; c.globalAlpha = .2; c.shadowColor = accent; c.shadowBlur = 20;
  for (let i = 0; i < 4; i++) { c.beginPath(); c.moveTo(-120, 850 + i * 25); c.bezierCurveTo(220, 480, 780, 1250, 1200, 660 + i * 40); c.lineWidth = 2; c.stroke(); } c.restore();
  const line = (value: string, y: number, size: number, color = "#f2f4ff", center = false) => {
    c.font = `600 ${size}px sans-serif`;
    while (c.measureText(value).width > 900 && size > 8) { size--; c.font = `600 ${size}px sans-serif`; }
    c.fillStyle = color; c.textAlign = center ? "center" : "left"; c.fillText(value, center ? 540 : 90, y);
  }
  line("MERIDIAN", 115, 32, "#c6d5e9");
  line(data.title, 245, 48); line(data.date, 300, 25, "#a6b6cf");
  const value = data.value == null ? "—" : `${data.value < 0 ? "-" : "+"}${data.unit === "USD" ? "$" : ""}${Math.abs(data.value).toLocaleString("en-US", { minimumFractionDigits: data.unit === "SOL" ? 3 : 2, maximumFractionDigits: data.unit === "SOL" ? 8 : 2 })}${data.unit === "SOL" ? " SOL" : ""}`;
  c.save(); c.shadowColor = accent; c.shadowBlur = 28; line(value, data.details?.length ? 470 : 570, 112, accent, true); c.restore();
  if (data.details?.length) {
    c.fillStyle = "#ffffff09"; c.strokeStyle = "#ffffff19"; c.beginPath(); c.roundRect(70, 540, 940, 330, 28); c.fill(); c.stroke();
    data.details.forEach(([label, value], i) => { line(`${label}   ${value}`, 600 + i * 63, 27, "#d4deee"); });
    line(`Settled trade ledger · ${data.unit}`, 935, 23, "#a6b6cf");
  }
  line("MERIDIAN / P&L REPORT", 1010, 20, "#92a4be");
  return canvas;
}

export function DownloadPnlCard({ data, disabledReason }: { data: PnlCardData; disabledReason?: string }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  async function download() {
    if (busy || disabledReason) return;
    setBusy(true); setError(""); let url: string | undefined;
    try {
      const canvas = renderPnlCard(data);
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error("PNG encoding failed.")), "image/png"));
      url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url; a.download = data.filename; document.body.appendChild(a);
      try { a.click(); } finally { a.remove(); }
    } catch (e) { setError(e instanceof Error ? e.message : "PNG export failed. Please retry."); }
    finally { if (url) { const release = url; window.setTimeout(() => URL.revokeObjectURL(release), 1500); } setBusy(false); }
  }
  return <div><button className="button secondary" disabled={busy || !!disabledReason} onClick={download}>{busy ? "Exporting…" : "Download PNG"}</button>{disabledReason && <p className="muted">{disabledReason}</p>}{error && <p className="inline-error" role="alert">{error}</p>}</div>;
}
