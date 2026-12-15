import { formatBytes, formatDate, kindLabel } from '../lib/format';
import type { DocumentItem } from '../types';
import { Button } from './Button';

interface DocumentRowProps {
  document: DocumentItem;
  showOwner: boolean;
  onToggleStar: (id: string) => void;
  onDelete: (id: string) => void;
}

export function DocumentRow({ document, showOwner, onToggleStar, onDelete }: DocumentRowProps) {
  return (
    <tr className="document-row">
      <td className="document-row__star">
        <button
          type="button"
          className="star"
          aria-pressed={document.starred}
          aria-label={document.starred ? `Unstar ${document.title}` : `Star ${document.title}`}
          onClick={() => onToggleStar(document.id)}
        >
          {document.starred ? '★' : '☆'}
        </button>
      </td>
      <th scope="row" className="document-row__title">
        {document.title}
      </th>
      <td>
        <span className={`badge badge--${document.kind}`}>{kindLabel(document.kind)}</span>
      </td>
      {showOwner ? <td>{document.owner}</td> : null}
      <td>{formatDate(document.updatedAt)}</td>
      <td className="document-row__size">{formatBytes(document.sizeBytes)}</td>
      <td className="document-row__actions">
        <Button
          variant="ghost"
          aria-label={`Delete ${document.title}`}
          onClick={() => onDelete(document.id)}
        >
          Delete
        </Button>
      </td>
    </tr>
  );
}
