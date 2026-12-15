import { useMemo, useState } from 'react';
import { DocumentList } from '../components/DocumentList';
import { Toolbar } from '../components/Toolbar';
import { SEED_DOCUMENTS } from '../data/documents';
import { useSettings } from '../hooks/useSettings';
import { createDocument, removeDocument, toggleStar } from '../lib/documents';
import { defaultDirection, sortDocuments } from '../lib/sort';
import type { DocumentItem, SortOrder } from '../types';

interface DocumentsPageProps {
  /** Documents to start with. Defaults to the bundled sample data. */
  initialDocuments?: readonly DocumentItem[];
}

export function DocumentsPage({ initialDocuments = SEED_DOCUMENTS }: DocumentsPageProps) {
  const { settings } = useSettings();
  const [documents, setDocuments] = useState<DocumentItem[]>(() => [...initialDocuments]);
  const [sort, setSort] = useState<SortOrder>(() => ({
    key: settings.defaultSort,
    direction: defaultDirection(settings.defaultSort),
  }));

  const visibleDocuments = useMemo(() => sortDocuments(documents, sort), [documents, sort]);

  return (
    <section className="page">
      <Toolbar
        title="Documents"
        count={visibleDocuments.length}
        sort={sort}
        onSortChange={setSort}
        onNewDocument={() =>
          setDocuments((current) => [...current, createDocument(current, settings.displayName)])
        }
      />
      <DocumentList
        documents={visibleDocuments}
        density={settings.density}
        showOwner={settings.showOwner}
        onToggleStar={(id) => setDocuments((current) => toggleStar(current, id))}
        onDelete={(id) => setDocuments((current) => removeDocument(current, id))}
      />
    </section>
  );
}
