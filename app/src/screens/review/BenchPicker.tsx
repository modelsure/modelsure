import { useNavigate } from 'react-router';

/** A plain select of benchmarks; each change opens that benchmark on the same screen. */
export function BenchPicker({ benches, value, href }: {
  benches: { id: string; note?: string }[];
  value: string;
  href: (benchId: string) => string;
}) {
  const navigate = useNavigate();
  return (
    <div className="bench-pick">
      <label className="field-inline">
        <span>Benchmark</span>
        <select value={value} onChange={(e) => navigate(href(e.target.value))}>
          {benches.map((b) => <option key={b.id} value={b.id}>{b.id}{b.note ? ` · ${b.note}` : ''}</option>)}
        </select>
      </label>
    </div>
  );
}
