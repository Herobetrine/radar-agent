/**
 * Generate the static demo dashboard from the latest scan snapshot.
 *
 * Usage:  npm run dashboard   (runs a fresh scan first, then this script)
 *         node scripts/generate-dashboard.ts [--out dashboard/index.html]
 *
 * Output is a single self-contained HTML file: all snapshot data is
 * embedded at build time, zero JavaScript, zero external resources, so
 * it renders identically from any static host or straight off disk.
 */
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultSnapshotDir, type ScanSnapshot } from "../src/snapshot.ts";
import { estimateFairValue, groupByEvent } from "../src/model/fairValue.ts";
import type { MarketQuote, MispricingSignal, VenueId } from "../src/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

const VENUE_LABEL: Record<VenueId, string> = {
  polymarket: "Polymarket",
  kalshi: "Kalshi",
  pmamm: "pm-AMM · Solana",
};

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pts = (x: number) =>
  `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)} pt`;

function taipei(iso: string): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

interface LoadedSnapshot {
  file: string;
  snapshot: ScanSnapshot;
}

async function loadSnapshots(dir: string): Promise<LoadedSnapshot[]> {
  const files = (await readdir(dir))
    .filter((f) => f.startsWith("scan-") && f.endsWith(".json"))
    .sort();
  const out: LoadedSnapshot[] = [];
  for (const file of files) {
    try {
      out.push({
        file,
        snapshot: JSON.parse(await readFile(join(dir, file), "utf8")),
      });
    } catch {
      // A half-written snapshot must not block the dashboard.
    }
  }
  return out.sort(
    (a, b) =>
      new Date(a.snapshot.scannedAt).getTime() -
      new Date(b.snapshot.scannedAt).getTime(),
  );
}

/** The strongest archived signal from snapshots older than the latest one. */
function pickArchiveSignal(
  older: LoadedSnapshot[],
): { signal: MispricingSignal; scannedAt: string } | null {
  let best: { signal: MispricingSignal; scannedAt: string } | null = null;
  for (const { snapshot } of older) {
    for (const sig of snapshot.signals) {
      if (!best || Math.abs(sig.netEdge) > Math.abs(best.signal.netEdge)) {
        best = { signal: sig, scannedAt: snapshot.scannedAt };
      }
    }
  }
  return best;
}

function signalCard(
  sig: MispricingSignal,
  opts: { archive?: boolean; scannedAt?: string } = {},
): string {
  const isYes = sig.direction === "BUY_YES";
  const cls = isYes ? "sig-yes" : "sig-no";
  const action = isYes ? "买入 YES" : "买入 NO";
  const edgeSign = sig.edge >= 0 ? "+" : "";
  return `
  <article class="signal ${cls}">
    <div class="signal-head">
      <span class="signal-action">${action}</span>
      <span class="signal-venue">${esc(VENUE_LABEL[sig.venue])}</span>
      ${opts.archive ? `<span class="tag-archive">历史示例 · ${esc(taipei(opts.scannedAt!))}</span>` : ""}
      ${sig.stale ? `<span class="tag-stale">报价已超龄</span>` : ""}
    </div>
    <h3 class="signal-question">${esc(sig.question)}</h3>
    <div class="signal-numbers">
      <div class="num"><span class="num-label">该场报价</span><span class="num-value">${pct(sig.venuePrice)}</span></div>
      <div class="num"><span class="num-label">共识公允价</span><span class="num-value">${pct(sig.fairValue)}</span></div>
      <div class="num num-main"><span class="num-label">原始偏离</span><span class="num-value">${edgeSign}${(sig.edge * 100).toFixed(1)} pt</span></div>
      <div class="num num-main"><span class="num-label">扣价差后净偏离</span><span class="num-value">${pts(sig.netEdge)}</span></div>
      <div class="num"><span class="num-label">信号阈值</span><span class="num-value">${pct(sig.effectiveThreshold)}</span></div>
      <div class="num"><span class="num-label">置信度</span><span class="num-value">${Math.round(sig.confidence * 100)}%</span></div>
    </div>
    <p class="signal-rationale">${esc(sig.rationale)}</p>
    ${sig.url ? `<p class="signal-link"><a href="${esc(sig.url)}" target="_blank" rel="noopener">在 ${esc(VENUE_LABEL[sig.venue])} 查看该市场 ↗</a></p>` : ""}
  </article>`;
}

function render(snapshot: ScanSnapshot, archive: ReturnType<typeof pickArchiveSignal>, lastPmammOk: string | null): string {
  const groups = groupByEvent(snapshot.quotes);
  const byId = new Map(snapshot.quotes.map((q) => [q.marketId, q]));
  const stats = snapshot.stats as Record<string, unknown>;
  const fetched = (stats.fetchedPerVenue ?? {}) as Record<string, number>;
  const pmammError = (stats.pmammError as string | null) ?? null;
  const pmammTotal = (stats.pmammTotalMarkets as number) ?? 0;

  // Pairs table, sorted by largest venue-vs-fair deviation first.
  const rows = snapshot.pairs
    .map((p) => {
      const group = groups.get(p.eventKey) ?? [];
      const fair = group.length
        ? estimateFairValue(p.eventKey, group)
        : { probability: NaN, method: "", venuesUsed: 0 };
      const price = (v: VenueId) =>
        group.find((q) => q.venue === v)?.yesPrice;
      const poly = price("polymarket");
      const kal = price("kalshi");
      const pma = price("pmamm");
      const dev = group.reduce(
        (m, q) => Math.max(m, Math.abs(q.yesPrice - fair.probability)),
        0,
      );
      const question =
        group.find((q) => q.venue === "polymarket")?.question ??
        group[0]?.question ??
        p.eventKey;
      const pmammCell =
        pma === undefined
          ? `<td class="muted">—</td>`
          : `<td class="price ${Math.abs(pma - fair.probability) >= 0.03 ? "dev" : ""}">${pct(pma)}</td>`;
      return { p, fair, poly, kal, pma, dev, question, pmammCell };
    })
    .sort((a, b) => b.dev - a.dev);

  const signals = [...snapshot.signals].sort(
    (a, b) => Math.abs(b.netEdge) - Math.abs(a.netEdge),
  );

  const pairRows = rows
    .map(
      ({ question, poly, kal, fair, dev, pmammCell }) => `
      <tr>
        <td class="q">${esc(question)}</td>
        <td class="price">${poly === undefined ? "—" : pct(poly)}</td>
        <td class="price">${kal === undefined ? "—" : pct(kal)}</td>
        ${pmammCell}
        <td class="price fair">${pct(fair.probability)}</td>
        <td class="price ${dev >= 0.03 ? "dev" : ""}">${(dev * 100).toFixed(1)} pt</td>
      </tr>`,
    )
    .join("");

  const pmammStatus = pmammError
    ? `<span class="warn">本次未连通（${esc(pmammError)}）${lastPmammOk ? `，上次成功读取 ${esc(taipei(lastPmammOk))}` : ""}</span>`
    : `<span class="ok">已连通 · ${pmammTotal.toLocaleString("zh-CN")} 个 devnet 市场</span>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Radar Agent — 跨场预测市场雷达</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0e14; color: #e5e7eb; font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 32px 20px 48px; }
  header h1 { font-size: 30px; margin: 0 0 6px; letter-spacing: .5px; }
  header h1 .radar { color: #34d399; }
  .sub { color: #94a3b8; font-size: 15px; margin: 0 0 20px; line-height: 1.6; }
  .meta { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
  .chip { background: #121826; border: 1px solid #1f2937; border-radius: 999px; padding: 6px 12px; font-size: 13px; color: #cbd5e1; }
  .chip b { color: #fff; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 28px; }
  .stat { background: #121826; border: 1px solid #1f2937; border-radius: 12px; padding: 14px 16px; }
  .stat .v { font-size: 26px; font-weight: 700; }
  .stat .k { color: #94a3b8; font-size: 13px; margin-top: 2px; }
  section { margin-bottom: 32px; }
  h2 { font-size: 19px; margin: 0 0 4px; }
  .sec-note { color: #94a3b8; font-size: 13px; margin: 0 0 14px; line-height: 1.6; }
  .signal { background: #121826; border: 1px solid #1f2937; border-left: 5px solid #64748b; border-radius: 12px; padding: 18px 20px; margin-bottom: 14px; }
  .signal.sig-yes { border-left-color: #34d399; }
  .signal.sig-no { border-left-color: #fb7185; }
  .signal-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; }
  .signal-action { font-size: 18px; font-weight: 800; }
  .sig-yes .signal-action { color: #34d399; }
  .sig-no .signal-action { color: #fb7185; }
  .signal-venue { color: #94a3b8; font-size: 13px; }
  .tag-archive { background: #1e293b; color: #fbbf24; border-radius: 6px; padding: 2px 8px; font-size: 12px; }
  .tag-stale { background: #451a03; color: #fdba74; border-radius: 6px; padding: 2px 8px; font-size: 12px; }
  .signal-question { font-size: 16px; margin: 0 0 14px; line-height: 1.5; }
  .signal-numbers { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; }
  .num { background: #0b0e14; border: 1px solid #1f2937; border-radius: 8px; padding: 10px 12px; }
  .num-label { display: block; color: #94a3b8; font-size: 12px; margin-bottom: 4px; }
  .num-value { font-size: 20px; font-weight: 700; }
  .num-main .num-value { color: #fbbf24; }
  .signal-rationale { color: #94a3b8; font-size: 13px; line-height: 1.6; margin: 12px 0 0; }
  .signal-link { margin: 8px 0 0; font-size: 13px; }
  .signal-link a { color: #60a5fa; text-decoration: none; }
  .empty { background: #121826; border: 1px dashed #334155; border-radius: 12px; padding: 22px; text-align: center; color: #94a3b8; font-size: 15px; line-height: 1.7; }
  .empty b { color: #e5e7eb; }
  table { width: 100%; border-collapse: collapse; background: #121826; border-radius: 12px; overflow: hidden; font-size: 14px; }
  th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid #1f2937; }
  th { color: #94a3b8; font-size: 12px; font-weight: 600; background: #0f1522; }
  tr:last-child td { border-bottom: none; }
  td.q { line-height: 1.5; }
  td.price { font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.fair { color: #fbbf24; font-weight: 600; }
  td.dev { color: #fb7185; font-weight: 700; }
  td.muted { color: #64748b; }
  .method { background: #121826; border: 1px solid #1f2937; border-radius: 12px; padding: 18px 20px; color: #cbd5e1; font-size: 14px; line-height: 1.8; }
  .method code { background: #0b0e14; border: 1px solid #1f2937; border-radius: 5px; padding: 1px 6px; font-size: 13px; color: #fbbf24; }
  footer { color: #64748b; font-size: 12px; line-height: 1.7; border-top: 1px solid #1f2937; padding-top: 16px; }
  .warn { color: #fbbf24; }
  .ok { color: #34d399; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1><span class="radar">◉</span> Radar Agent <span style="color:#94a3b8;font-weight:400;font-size:18px">跨场预测市场雷达</span></h1>
    <p class="sub">同一事件在不同市场常以不同价格交易——有人错了。雷达同时盯住 Polymarket、Kalshi 与 Solana 上的 pm-AMM，用深场地的共识价作公允价，把偏离最大的那家揪出来。</p>
    <div class="meta">
      <span class="chip">扫描时间 <b>${esc(taipei(snapshot.scannedAt))}</b>（台北）</span>
      <span class="chip">数据来源 <b>Polymarket · Kalshi · pm-AMM devnet</b></span>
      <span class="chip">pm-AMM ${pmammStatus}</span>
    </div>
    <div class="stats">
      <div class="stat"><div class="v">${snapshot.quotes.length}</div><div class="k">扫描报价</div></div>
      <div class="stat"><div class="v">${(fetched.polymarket ?? 0) + (fetched.kalshi ?? 0)}</div><div class="k">Polymarket + Kalshi</div></div>
      <div class="stat"><div class="v">${fetched.pmamm ?? 0}</div><div class="k">pm-AMM 报价</div></div>
      <div class="stat"><div class="v">${snapshot.pairs.length}</div><div class="k">跨场配对事件</div></div>
      <div class="stat"><div class="v">${snapshot.signals.length}</div><div class="k">当前信号</div></div>
    </div>
  </header>

  <section>
    <h2>当前信号</h2>
    <p class="sec-note">当某家报价偏离共识公允价超过 max(3 pt， 该场买卖价差 + 1 pt) 即出信号； headline 数字是扣掉价差后的净偏离。</p>
    ${
      signals.length === 0
        ? `<div class="empty"><b>当前无错价</b><br>三家报价与共识一致，雷达保持静默。下面是最近一次抓到的真实错价，供参考。</div>
           ${archive ? signalCard(archive.signal, { archive: true, scannedAt: archive.scannedAt }) : ""}`
        : signals.map((s) => signalCard(s)).join("\n") +
          (archive
            ? `<h2 style="margin-top:26px">历史示例</h2>
               <p class="sec-note">雷达曾抓到的最强错价——devnet 上的 pm-AMM 市场还停在种子价，而两家真实市场早已达成共识。</p>
               ${signalCard(archive.signal, { archive: true, scannedAt: archive.scannedAt })}`
            : "")
    }
  </section>

  <section>
    <h2>配对事件 · 三方价格对照</h2>
    <p class="sec-note">按最大偏离排序；「共识价」为流动性加权中位数。pm-AMM 列为空表示该事件在 devnet 上暂无对应市场（只计已挂靠的报价，绝不硬配）。</p>
    <table>
      <thead><tr><th>事件</th><th>Polymarket</th><th>Kalshi</th><th>pm-AMM</th><th>共识价</th><th>最大偏离</th></tr></thead>
      <tbody>${pairRows}</tbody>
    </table>
  </section>

  <section>
    <h2>方法说明</h2>
    <div class="method">
      <b>公允价 = 流动性加权中位数。</b>同一事件在各家报价取中位数，权重按流动性取对数衰减——深场地说了算，浅场地说了不算。这是 token-radar-01「同行隐含估值」思路在预测市场的版本。<br>
      <b>信号 = 偏离 &gt; max(3 pt, 买卖价差 + 1 pt 滑点缓冲)。</b>价差内的「偏离」不是机会；只有扣掉交易成本后还剩下的净偏离才上榜。<br>
      <b>报价超 10 分钟未更新即剔出共识</b>并打上超龄标记；配对只认同一事件（实体/执行价/日期锚点 + 硬否决），配不上的市场单独计数。<br>
      数据来源：Polymarket Gamma API、Kalshi Trade API v2（公开接口，无需 key）、pm-AMM（Solana devnet，@pm-amm/sdk 只读；devnet 为测试数据）。本页为静态快照，<code>npm run dashboard</code> 重新扫描后刷新。
    </div>
  </section>

  <footer>
    Radar Agent — Solana Perps &amp; Prediction Markets Hackathon（提交截止 2026-12-08 16:00 ET）。<br>
    本页由 <code>npm run dashboard</code> 从扫描快照生成；数据时间 ${esc(taipei(snapshot.scannedAt))}（台北）。pm-AMM 数据来自 Solana devnet，仅用于演示。
  </footer>
</div>
</body>
</html>`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath =
    outIdx >= 0 ? args[outIdx + 1] : join(repoRoot, "dashboard", "index.html");
  const dir =
    process.env.RADAR_SNAPSHOT_DIR ?? defaultSnapshotDir();
  const loaded = await loadSnapshots(dir);
  if (loaded.length === 0) {
    console.error(`no scan snapshots found in ${dir} — run "npm run scan" first`);
    process.exitCode = 1;
    return;
  }
  const latest = loaded[loaded.length - 1];
  const older = loaded.slice(0, -1);
  const archive = pickArchiveSignal(older);
  // Last snapshot in which the pm-AMM source actually returned quotes.
  let lastPmammOk: string | null = null;
  for (const { snapshot } of loaded) {
    const f = (snapshot.stats.fetchedPerVenue ?? {}) as Record<string, number>;
    if ((f.pmamm ?? 0) > 0) lastPmammOk = snapshot.scannedAt;
  }
  const html = render(latest.snapshot, archive, lastPmammOk);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, html, "utf8");
  console.log(`dashboard written: ${outPath}`);
  console.log(
    `  snapshot ${latest.file} — ${latest.snapshot.quotes.length} quotes, ` +
      `${latest.snapshot.pairs.length} pairs, ${latest.snapshot.signals.length} signals` +
      (archive
        ? `; archive example: ${archive.signal.direction} ${archive.signal.venue} net ${pts(archive.signal.netEdge)} (${taipei(archive.scannedAt)})`
        : ""),
  );
}

await main();
