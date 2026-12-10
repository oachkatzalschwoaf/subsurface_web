<script module lang="ts">
  /** Numbers the charts, for ids that are unique on the page */
  let charts = 0;
</script>

<script lang="ts">
  /**
   * Dive profile as small multiples on one time axis: depth (main), water temperature and heart
   * rate. One y-axis per panel; a shared crosshair shows all values at the pointer's time.
   * Pictures taken during the dive sit as thumbnails above the profile, as in Subsurface. Zoom
   * with the mouse wheel or two fingers; drag with the mouse (or two fingers) to move along.
   */
  import { pictureKey, type Dive, type Picture } from '@topside/core';
  import { downsample, nearest, niceStep, profile, type Point } from '../lib/dive-data.ts';
  import { locale, t } from '../lib/i18n.ts';

  let {
    dive,
    previews = {},
    onPicture,
  }: {
    dive: Dive;
    /** Object URLs of picture previews, by picture key */
    previews?: Record<string, string>;
    /** Open a picture (tapped in the profile) */
    onPicture?: ((picture: Picture) => void) | undefined;
  } = $props();

  let width = $state(640);
  let hover = $state<number | null>(null);
  let hit = $state<SVGRectElement>();

  const LEFT = 44;
  const RIGHT = 12;
  const GAP = 28;
  const DEPTH_H = 220;
  const SMALL_H = 72;
  /** Shortest time span shown when zoomed in, seconds */
  const MIN_SPAN = 120;
  const THUMB = 34;
  const clipId = `chart-clip-${++charts}`;

  const all = $derived(profile(dive));
  const maxT = $derived(Math.max(all.at(-1)?.t ?? 1, 1));
  const maxD = $derived(Math.max(...all.map((p) => p.depth), 1));
  const temps = $derived(all.filter((p) => p.temp !== null).map((p) => p.temp!));
  const hrs = $derived(all.filter((p) => p.hr !== null).map((p) => p.hr!));
  const hasTemp = $derived(temps.length > 1);
  const hasHr = $derived(hrs.length > 1);

  /** The time range shown, seconds; kept with its dive, so another dive starts with the whole profile */
  // raw: a deep $state would hold a proxy of the dive, which never equals the prop
  let zoom = $state.raw<{ dive: Dive; from: number; to: number } | null>(null);
  const from = $derived(zoom?.dive === dive ? zoom.from : 0);
  const to = $derived(zoom?.dive === dive ? zoom.to : maxT);
  const zoomed = $derived(from > 0 || to < maxT);

  /** The points in view, plus one on each side so the lines reach the edges */
  const visible = $derived.by(() => {
    if (!zoomed) return all;
    let a = nearest(all, from);
    if (all[a]!.t > from && a > 0) a--;
    let b = nearest(all, to);
    if (all[b]!.t < to && b < all.length - 1) b++;
    return all.slice(a, b + 1);
  });
  const pts = $derived(downsample(visible, Math.max(200, Math.round(width * 1.5))));
  const inView = (s: number) => s >= from && s <= to;

  const events = $derived(
    (dive.computers[0]?.events ?? []).filter((e) => !/^Alert (timed out|dismissed)$/.test(e.name)),
  );

  // Layout
  const plotW = $derived(Math.max(width - LEFT - RIGHT, 50));
  const depthTop = 22;
  const tempTop = $derived(depthTop + DEPTH_H + GAP + 14);
  const hrTop = $derived((hasTemp ? tempTop + SMALL_H + GAP : tempTop) + (hasTemp ? 14 : 0));
  const axisY = $derived((hasHr ? hrTop + SMALL_H : hasTemp ? tempTop + SMALL_H : depthTop + DEPTH_H) + 4);
  const height = $derived(axisY + 34);

  const x = (s: number) => LEFT + ((s - from) / (to - from || 1)) * plotW;
  const yDepth = (m: number) => depthTop + (m / (maxD * 1.08)) * DEPTH_H;

  function range(values: number[], pad: number): [number, number] {
    const lo = Math.min(...values);
    const hi = Math.max(...values);
    return hi - lo < pad ? [lo - pad / 2, hi + pad / 2] : [lo, hi];
  }
  const tempRange = $derived(hasTemp ? range(temps, 2) : [0, 1]);
  const hrRange = $derived(hasHr ? range(hrs, 20) : [0, 1]);
  const ySmall = (v: number, [lo, hi]: number[], top: number) => top + SMALL_H - ((v - lo! ) / (hi! - lo! || 1)) * SMALL_H;

  function line(points: Point[], value: (p: Point) => number | null, y: (v: number) => number): string {
    let d = '';
    let pen = false;
    for (const p of points) {
      const v = value(p);
      if (v === null) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    }
    return d;
  }

  const depthLine = $derived(line(pts, (p) => p.depth, yDepth));
  const depthArea = $derived(depthLine ? `${depthLine}L${x(pts.at(-1)!.t).toFixed(1)},${depthTop}L${x(pts[0]!.t).toFixed(1)},${depthTop}Z` : '');
  const tempLine = $derived(hasTemp ? line(pts, (p) => p.temp, (v) => ySmall(v, tempRange, tempTop)) : '');
  const hrLine = $derived(hasHr ? line(pts, (p) => p.hr, (v) => ySmall(v, hrRange, hrTop)) : '');

  const depthTicks = $derived.by(() => {
    const step = niceStep(maxD, 4);
    const out: number[] = [];
    for (let v = 0; v <= maxD * 1.08; v += step) out.push(v);
    return out;
  });
  const timeTicks = $derived.by(() => {
    const step = niceStep((to - from) / 60, Math.max(4, Math.floor(plotW / 55)));
    const out: number[] = [];
    // count in steps, not by adding: 0.1 + 0.2 is 0.30000000000000004
    for (let i = Math.ceil(from / 60 / step - 1e-9); i * step * 60 <= to + 1e-6; i++) out.push(Number((i * step).toFixed(6)));
    return out;
  });

  const one = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

  function depthAt(time: number): number {
    return all.length ? all[nearest(all, time)]!.depth : 0;
  }

  /**
   * Pictures taken during the dive (Subsurface leaves out those before and after it too), above
   * the profile at their moment; one close to the one before is put a little lower, so both show.
   */
  const marks = $derived.by(() => {
    const out: { picture: Picture; key: string; at: number; left: number; top: number; depthY: number }[] = [];
    const sorted = dive.pictures.filter((p) => p.offset >= 0 && p.offset <= maxT && inView(p.offset)).sort((a, b) => a.offset - b.offset);
    for (const picture of sorted) {
      const at = x(picture.offset);
      const depthY = yDepth(depthAt(picture.offset));
      const left = Math.min(Math.max(at - THUMB / 2, LEFT), LEFT + plotW - THUMB);
      let top = Math.max(depthY - THUMB - 12, depthTop + 2);
      const before = out.at(-1);
      if (before && left - before.left < THUMB * 0.8) top = Math.min(before.top + 8, depthTop + DEPTH_H - THUMB);
      out.push({ picture, key: pictureKey(picture.filename), at, left, top, depthY });
    }
    return out;
  });
  const pictureLabel = (p: Picture) => `${p.filename.split('/').pop() ?? p.filename}, ${t.pictureAt(Math.round(p.offset / 60))}`;

  function openByKey(e: KeyboardEvent, picture: Picture) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onPicture?.(picture);
  }

  // ---- Pointer: values, zoom and moving along -------------------------------------------------

  /** Show `span` seconds with time `at` at `frac` of the width (0 = left edge). */
  function zoomAt(at: number, frac: number, span: number) {
    const s = Math.min(Math.max(span, Math.min(MIN_SPAN, maxT)), maxT);
    const start = Math.min(Math.max(at - frac * s, 0), maxT - s);
    zoom = start <= 0 && s >= maxT ? null : { dive, from: start, to: start + s };
  }

  function fraction(clientX: number): number {
    const rect = hit!.getBoundingClientRect();
    return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
  }

  function onPointer(e: PointerEvent) {
    const s = from + fraction(e.clientX) * (to - from);
    hover = all.length ? nearest(all, s) : null;
  }

  /**
   * Touch: the values show while one finger is on the chart (drag to scrub) and disappear on
   * release, so the whole profile is visible again. Two fingers zoom and move along. Mouse: the
   * values follow the pointer; dragging moves a zoomed profile along.
   */
  let touching = false;
  const fingers = new Map<number, number>();
  let pinch: { distance: number; at: number; span: number } | null = null;
  let drag: { x: number; from: number } | null = null;

  function endTouch() {
    touching = false;
    hover = null;
  }

  function fingerSpan(): { distance: number; center: number } {
    const [a = 0, b = 0] = [...fingers.values()];
    return { distance: Math.max(Math.abs(a - b), 40), center: (a + b) / 2 };
  }

  function down(e: PointerEvent) {
    if (e.pointerType === 'mouse') {
      if (e.button !== 0) return;
      if (zoomed) {
        drag = { x: e.clientX, from };
        hit!.setPointerCapture(e.pointerId);
        hover = null;
      }
      return;
    }
    fingers.set(e.pointerId, e.clientX);
    if (fingers.size === 2) {
      const { distance, center } = fingerSpan();
      pinch = { distance, at: from + fraction(center) * (to - from), span: to - from };
      endTouch();
    } else if (fingers.size === 1) {
      touching = true;
      onPointer(e);
    }
  }

  function move(e: PointerEvent) {
    if (e.pointerType === 'mouse') {
      if (drag) {
        const span = to - from;
        const rect = hit!.getBoundingClientRect();
        zoomAt(drag.from - ((e.clientX - drag.x) / rect.width) * span, 0, span);
      } else onPointer(e);
      return;
    }
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, e.clientX);
    if (pinch && fingers.size >= 2) {
      const { distance, center } = fingerSpan();
      zoomAt(pinch.at, fraction(center), pinch.span * (pinch.distance / distance));
    } else if (touching) onPointer(e);
  }

  function up(e: PointerEvent) {
    if (e.pointerType === 'mouse') {
      drag = null;
      return;
    }
    fingers.delete(e.pointerId);
    // the finger left after zooming does not scrub
    if (pinch) {
      if (fingers.size === 0) pinch = null;
      return;
    }
    endTouch();
  }

  /** Mouse wheel (and two-finger pinch on a touchpad): zoom at the pointer. At a limit the page scrolls. */
  function wheel(e: WheelEvent) {
    const span = to - from;
    const next = Math.min(Math.max(span * Math.exp((e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY) * 0.002), Math.min(MIN_SPAN, maxT)), maxT);
    if (Math.abs(next - span) < 0.5) return;
    e.preventDefault();
    const frac = fraction(e.clientX);
    zoomAt(from + frac * span, frac, next);
    hover = null;
  }

  // not as an attribute: the handler must not be passive, or it cannot keep the page from scrolling
  $effect(() => {
    const el = hit;
    if (!el) return;
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  });

  const hp = $derived(hover !== null ? all[hover] : undefined);
  const hoverEvents = $derived(hp ? events.filter((e) => Math.abs(e.time - hp.t) <= 6) : []);
  const tipLeft = $derived(hp ? Math.min(Math.max(x(hp.t) + 10, 0), width - 170) : 0);
</script>

{#if all.length < 2}
  <p class="hint">{t.noProfile}</p>
{:else}
  <div class="chart" bind:clientWidth={width}>
    <svg {width} {height} role="group" aria-label={`${t.chartDepth}: max ${one.format(maxD)} m`}>
      <defs>
        <clipPath id={clipId}><rect x={LEFT} y="0" width={plotW} height={axisY} /></clipPath>
      </defs>
      <!-- depth panel -->
      <text class="title" x={LEFT} y="12">{t.chartDepth}</text>
      {#each depthTicks as v}
        <line class="grid" x1={LEFT} x2={LEFT + plotW} y1={yDepth(v)} y2={yDepth(v)} />
        <text class="tick" x={LEFT - 6} y={yDepth(v) + 4} text-anchor="end">{v}</text>
      {/each}
      <g clip-path={`url(#${clipId})`}>
        <path class="depth-area" d={depthArea} />
        <path class="depth-line" d={depthLine} />
        {#each events as e}
          {#if inView(e.time)}
            {@const ex = x(e.time)}
            {@const ey = yDepth(depthAt(e.time))}
            {#if e.flags >= 8}
              <path class="event warn" d={`M${ex},${ey - 13} l7,12 h-14 z`} />
            {:else}
              <circle class="event info" cx={ex} cy={ey - 7} r="4" />
            {/if}
          {/if}
        {/each}
      </g>

      {#if hasTemp}
        <text class="title" x={LEFT} y={tempTop - 8}>{t.chartTemp}</text>
        <line class="grid" x1={LEFT} x2={LEFT + plotW} y1={tempTop + SMALL_H} y2={tempTop + SMALL_H} />
        <text class="tick" x={LEFT - 6} y={tempTop + 8} text-anchor="end">{one.format(tempRange[1]!)}</text>
        <text class="tick" x={LEFT - 6} y={tempTop + SMALL_H} text-anchor="end">{one.format(tempRange[0]!)}</text>
        <path class="temp-line" d={tempLine} clip-path={`url(#${clipId})`} />
      {/if}

      {#if hasHr}
        <text class="title" x={LEFT} y={hrTop - 8}>{t.chartHeart}</text>
        <line class="grid" x1={LEFT} x2={LEFT + plotW} y1={hrTop + SMALL_H} y2={hrTop + SMALL_H} />
        <text class="tick" x={LEFT - 6} y={hrTop + 8} text-anchor="end">{Math.round(hrRange[1]!)}</text>
        <text class="tick" x={LEFT - 6} y={hrTop + SMALL_H} text-anchor="end">{Math.round(hrRange[0]!)}</text>
        <path class="hr-line" d={hrLine} clip-path={`url(#${clipId})`} />
      {/if}

      <!-- shared time axis -->
      {#each timeTicks as m}
        <text class="tick" x={x(m * 60)} y={axisY + 14} text-anchor="middle">{one.format(m)}</text>
      {/each}
      <text class="tick" x={LEFT + plotW} y={axisY + 30} text-anchor="end">{t.chartTime}</text>

      {#if hp}
        <line class="crosshair" x1={x(hp.t)} x2={x(hp.t)} y1={depthTop} y2={axisY} />
        <circle class="dot" cx={x(hp.t)} cy={yDepth(hp.depth)} r="5" />
      {/if}

      <rect
        bind:this={hit}
        class="hit"
        class:movable={zoomed}
        x={LEFT}
        y="0"
        width={plotW}
        height={axisY}
        role="presentation"
        onpointermove={move}
        onpointerdown={down}
        onpointerup={up}
        onpointercancel={(e) => {
          up(e);
          endTouch();
        }}
        onpointerleave={(e) => e.pointerType === 'mouse' && !drag && (hover = null)}
        ondblclick={() => (zoom = null)}
      />

      <!-- above the hit area, so they can be tapped -->
      {#each marks as m}
        <g
          class="picture"
          role="button"
          tabindex="0"
          aria-label={pictureLabel(m.picture)}
          onclick={() => onPicture?.(m.picture)}
          onkeydown={(e) => openByKey(e, m.picture)}
        >
          <line class="stem" x1={m.at} x2={m.at} y1={m.top + THUMB} y2={m.depthY} />
          {#if previews[m.key]}
            <image href={previews[m.key]} x={m.left} y={m.top} width={THUMB} height={THUMB} preserveAspectRatio="xMidYMid slice" />
          {:else}
            <rect class="placeholder" x={m.left} y={m.top} width={THUMB} height={THUMB} />
            <circle class="lens" cx={m.left + THUMB / 2} cy={m.top + THUMB / 2} r={THUMB / 5} />
          {/if}
          <rect class="frame" x={m.left} y={m.top} width={THUMB} height={THUMB} />
          <title>{pictureLabel(m.picture)}</title>
        </g>
      {/each}
    </svg>

    {#if zoomed}
      <button class="pill whole" onclick={() => (zoom = null)}>{t.chartWhole}</button>
    {/if}

    {#if hp}
      <div class="tip" style:left={`${tipLeft}px`}>
        <strong>{mmss(hp.t)} min</strong>
        <span><i class="key depth"></i>{one.format(hp.depth)} m</span>
        {#if hp.temp !== null}<span><i class="key temp"></i>{one.format(hp.temp)} °C</span>{/if}
        {#if hp.hr !== null}<span><i class="key hr"></i>{hp.hr} bpm</span>{/if}
        {#if hp.ndl !== null}<span>{t.ndl} {Math.round(hp.ndl / 60)} min</span>{/if}
        {#each hoverEvents as e}<span class="ev">{e.flags >= 8 ? '⚠' : 'ℹ'} {e.name}</span>{/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .chart {
    position: relative;
    width: 100%;
    user-select: none;
    /* SVG children ignore touch-action; set it here so a sideways drag scrubs instead of being
       taken over by the browser (vertical drags still scroll the page) */
    touch-action: pan-y;
  }
  svg {
    display: block;
    overflow: visible;
  }
  .title {
    font-size: 12px;
    fill: var(--muted);
    font-weight: 600;
  }
  .tick {
    font-size: 11px;
    fill: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .grid {
    stroke: var(--line);
    stroke-width: 1;
  }
  .depth-area {
    fill: var(--series-depth);
    opacity: 0.18;
  }
  .depth-line {
    fill: none;
    stroke: var(--series-depth);
    stroke-width: 2;
    stroke-linejoin: round;
  }
  .temp-line {
    fill: none;
    stroke: var(--series-temp);
    stroke-width: 2;
  }
  .hr-line {
    fill: none;
    stroke: var(--series-hr);
    stroke-width: 1.5;
  }
  .event.warn {
    fill: var(--status-warning);
    stroke: var(--card);
    stroke-width: 2;
  }
  .event.info {
    fill: var(--muted);
    stroke: var(--card);
    stroke-width: 2;
  }
  .crosshair {
    stroke: var(--text);
    stroke-width: 1;
    opacity: 0.5;
  }
  .dot {
    fill: var(--series-depth);
    stroke: var(--card);
    stroke-width: 2;
  }
  .hit {
    fill: transparent;
    touch-action: pan-y;
    cursor: crosshair;
  }
  .hit.movable {
    cursor: grab;
  }
  .hit.movable:active {
    cursor: grabbing;
  }
  .picture {
    cursor: pointer;
    outline: none;
  }
  .picture .stem {
    stroke: var(--muted);
    stroke-width: 1;
    stroke-dasharray: 2 3;
  }
  .picture .placeholder {
    fill: var(--bg);
  }
  .picture .lens {
    fill: none;
    stroke: var(--muted);
    stroke-width: 2;
  }
  .picture .frame {
    fill: none;
    stroke: var(--card);
    stroke-width: 2;
  }
  .picture:hover .frame,
  .picture:focus-visible .frame {
    stroke: var(--accent);
  }
  /* in the title row, above the plot */
  .whole {
    position: absolute;
    top: -4px;
    right: 0;
    min-height: 26px;
    padding: 2px 12px;
    font-size: 0.8rem;
    background: var(--card);
  }
  .tip {
    position: absolute;
    top: 24px;
    min-width: 150px;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 13px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    pointer-events: none;
    box-shadow: 0 4px 12px rgb(0 0 0 / 15%);
    font-variant-numeric: tabular-nums;
  }
  .key {
    display: inline-block;
    width: 12px;
    height: 2px;
    margin-right: 6px;
    vertical-align: middle;
  }
  .key.depth {
    background: var(--series-depth);
  }
  .key.temp {
    background: var(--series-temp);
  }
  .key.hr {
    background: var(--series-hr);
  }
  .ev {
    color: var(--muted);
  }
</style>
