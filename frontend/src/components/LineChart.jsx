import { useState } from 'react';
import { clock } from '../services/format.js';

const HOUR = 3_600_000;
const HEIGHT = 120;
const WIDTH = 600; // stretched to the available width; line thickness is not stretched

const number = (v) => (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10).toLocaleString();

/** Rounds up to 1, 2 or 5 times a power of ten, and at least 1, so the axis ends on a readable number. */
function niceMax(value) {
  if (value <= 1) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 5, 10].map((step) => step * power).find((v) => v >= value);
}

/** One measurement over the last hour. Missing periods are left open instead of being joined up. */
export function LineChart({ label, unit, points, now }) {
  const [hover, setHover] = useState(null);
  const shown = points.filter(([at]) => at >= now - HOUR);
  // Starts at the first value when there is less than an hour of data, but never shows less than five minutes.
  const start = Math.min(shown[0]?.[0] ?? now, now - 5 * 60_000);
  const span = now - start;
  const values = shown.map((p) => p[1]);
  const max = niceMax(Math.max(0, ...values));
  const x = (at) => ((at - start) / span) * WIDTH;
  const y = (value) => HEIGHT - (value / max) * HEIGHT;

  const lines = [];
  shown.forEach((point, i) => {
    if (i === 0 || point[0] - shown[i - 1][0] > 150_000) lines.push([]);
    lines.at(-1).push(point);
  });

  const find = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    const at = start + ((event.clientX - box.left) / box.width) * span;
    setHover(shown.reduce((best, p) => (!best || Math.abs(p[0] - at) < Math.abs(best[0] - at) ? p : best), null));
  };
  const left = hover && (x(hover[0]) / WIDTH) * 100;

  return (
    <figure className="chart">
      <figcaption><span>{label}</span>
        {shown.length > 0 && <b>{number(values.at(-1))} <small>{unit}</small></b>}
      </figcaption>
      {shown.length === 0 ? <p className="muted chart-empty">No data in the last hour</p> : (
        <>
          <div className="axis"><span>{number(max)}</span><span>0</span></div>
          <div className="plot" onPointerMove={find} onPointerLeave={() => setHover(null)}>
            <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img"
              aria-label={`${label}: now ${number(values.at(-1))} ${unit}, lowest ${number(Math.min(...values))}, highest ${number(Math.max(...values))} in the last hour`}>
              {[0, HEIGHT / 2, HEIGHT].map((line) => <line key={line} className="grid" x1="0" x2={WIDTH} y1={line} y2={line} />)}
              {lines.map((line) => (
                <polyline key={line[0][0]} points={(line.length > 1 ? line : [line[0], [line[0][0] + 10_000, line[0][1]]]).map(([at, v]) => `${x(at)},${y(v)}`).join(' ')} />
              ))}
              {hover && <line className="cross" x1={x(hover[0])} x2={x(hover[0])} y1="0" y2={HEIGHT} />}
            </svg>
            {hover && (
              <>
                <i className="point" style={{ left: `${left}%`, top: `${(y(hover[1]) / HEIGHT) * 100}%` }} />
                <span className="tip" style={left > 50 ? { right: `${100 - left}%` } : { left: `${left}%` }}><b>{number(hover[1])} {unit}</b> {clock(hover[0])}</span>
              </>
            )}
          </div>
          <div className="chart-foot"><span>{clock(start)}</span><span>Highest {number(Math.max(...values))}</span><span>{clock(now)}</span></div>
        </>
      )}
    </figure>
  );
}
