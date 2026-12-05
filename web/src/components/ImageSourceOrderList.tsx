import React from 'react';

export interface ImageSourceOption {
  id: string;
  name?: string;
  displayName?: string;
  profiles: string[];
  available: boolean;
}

const fallbackNames: Record<string, string> = {
  'image:agy:gemini-nano-banana-2.1': 'Antigravity (Gemini)',
  'image:codex:gpt-image': 'Codex (GPT Image)',
};

export function imageSourceDisplayName(source: Pick<ImageSourceOption, 'id' | 'name' | 'displayName'>): string {
  return source.displayName || source.name || fallbackNames[source.id] || source.id;
}

export function resolveImageSourceName(id: string, sources: ImageSourceOption[] = []): string {
  const source = sources.find((candidate) => candidate.id === id);
  return source ? imageSourceDisplayName(source) : fallbackNames[id] || id;
}

interface Props {
  sources: ImageSourceOption[];
  value: string[];
  onChange: (chain: string[]) => void;
  emptyWarning: string;
  moveUpLabel: string;
  moveDownLabel: string;
  toggleLabel: (name: string) => string;
  accountsLabel: (count: number) => string;
}

export const ImageSourceOrderList: React.FC<Props> = ({ sources, value, onChange, emptyWarning, moveUpLabel, moveDownLabel, toggleLabel, accountsLabel }) => {
  const knownIds = new Set(sources.map((source) => source.id));
  const enabled = value.filter((id) => knownIds.has(id));
  const rows = [
    ...enabled.map((id) => sources.find((source) => source.id === id)!).filter(Boolean),
    ...sources.filter((source) => !enabled.includes(source.id)),
  ];

  const toggle = (id: string, checked: boolean) => {
    onChange(checked ? [...enabled, id] : enabled.filter((item) => item !== id));
  };
  const move = (id: string, offset: -1 | 1) => {
    const index = enabled.indexOf(id);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= enabled.length) return;
    const next = [...enabled];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };

  return <div className="space-y-2">
    {enabled.length === 0 && <p role="status" className="text-xs text-[var(--t-warn)]">{emptyWarning}</p>}
    <ol className="space-y-1">
      {rows.map((source) => {
        const index = enabled.indexOf(source.id);
        const name = imageSourceDisplayName(source);
        return <li key={source.id} className={`flex items-center gap-2 rounded border border-[var(--t-border)] p-2 text-xs ${source.profiles.length === 0 ? 'opacity-60' : ''}`}>
          <span className="w-5 text-center font-semibold">{index >= 0 ? index + 1 : '—'}</span>
          <span className="min-w-0 flex-1 font-medium">{name}</span>
          <span className="text-[var(--t-text-3)]">{accountsLabel(source.profiles.length)}</span>
          <button type="button" aria-label={`${moveUpLabel} ${name}`} title={`${moveUpLabel} ${name}`} disabled={index <= 0} onClick={() => move(source.id, -1)} className="rounded px-1 disabled:opacity-30">↑</button>
          <button type="button" aria-label={`${moveDownLabel} ${name}`} title={`${moveDownLabel} ${name}`} disabled={index < 0 || index >= enabled.length - 1} onClick={() => move(source.id, 1)} className="rounded px-1 disabled:opacity-30">↓</button>
          <input type="checkbox" aria-label={toggleLabel(name)} checked={index >= 0} onChange={(event) => toggle(source.id, event.target.checked)} />
        </li>;
      })}
    </ol>
  </div>;
};
