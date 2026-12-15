import { pluralize } from '../lib/format';
import { SORT_KEYS, SORT_LABELS, defaultDirection } from '../lib/sort';
import type { SortKey, SortOrder } from '../types';
import { Button } from './Button';

export interface ToolbarProps {
  title: string;
  /** Number of documents currently listed. */
  count: number;
  sort: SortOrder;
  onSortChange: (sort: SortOrder) => void;
  onNewDocument: () => void;
}

export function Toolbar({ title, count, sort, onSortChange, onNewDocument }: ToolbarProps) {
  const ascending = sort.direction === 'asc';

  return (
    <div className="toolbar" role="toolbar" aria-label="Document actions">
      <h1 className="toolbar__title">{title}</h1>
      <span className="toolbar__count">{pluralize(count, 'document')}</span>
      <span className="toolbar__spacer" />
      <label className="toolbar__field">
        <span className="toolbar__label">Sort by</span>
        <select
          className="select"
          value={sort.key}
          onChange={(event) => {
            const key = event.target.value as SortKey;
            onSortChange({ key, direction: defaultDirection(key) });
          }}
        >
          {SORT_KEYS.map((key) => (
            <option key={key} value={key}>
              {SORT_LABELS[key]}
            </option>
          ))}
        </select>
      </label>
      <Button
        variant="ghost"
        aria-label={ascending ? 'Sort descending' : 'Sort ascending'}
        title={ascending ? 'Ascending' : 'Descending'}
        onClick={() => onSortChange({ key: sort.key, direction: ascending ? 'desc' : 'asc' })}
      >
        {ascending ? '↑' : '↓'}
      </Button>
      <Button variant="primary" onClick={onNewDocument}>
        New document
      </Button>
    </div>
  );
}
