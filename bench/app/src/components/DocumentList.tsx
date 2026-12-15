import type { Density, DocumentItem } from '../types';
import { DocumentRow } from './DocumentRow';
import { EmptyState } from './EmptyState';

interface DocumentListProps {
  documents: readonly DocumentItem[];
  density: Density;
  showOwner: boolean;
  onToggleStar: (id: string) => void;
  onDelete: (id: string) => void;
}

export function DocumentList({ documents, density, showOwner, onToggleStar, onDelete }: DocumentListProps) {
  if (documents.length === 0) {
    return <EmptyState title="No documents yet">Create one with “New document”.</EmptyState>;
  }

  return (
    <table className={`document-list document-list--${density}`}>
      <thead>
        <tr>
          <th scope="col">
            <span className="visually-hidden">Starred</span>
          </th>
          <th scope="col">Title</th>
          <th scope="col">Type</th>
          {showOwner ? <th scope="col">Owner</th> : null}
          <th scope="col">Last updated</th>
          <th scope="col" className="document-row__size">
            Size
          </th>
          <th scope="col">
            <span className="visually-hidden">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {documents.map((document) => (
          <DocumentRow
            key={document.id}
            document={document}
            showOwner={showOwner}
            onToggleStar={onToggleStar}
            onDelete={onDelete}
          />
        ))}
      </tbody>
    </table>
  );
}
