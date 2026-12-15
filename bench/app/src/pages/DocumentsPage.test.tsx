import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { SETTINGS_STORAGE_KEY } from '../lib/settings';
import { renderWithSettings } from '../test/render';
import type { DocumentItem } from '../types';
import { DocumentsPage } from './DocumentsPage';

const documents: DocumentItem[] = [
  {
    id: 'doc-1',
    title: 'Roadmap',
    kind: 'presentation',
    owner: 'Ada',
    updatedAt: '2026-03-01T00:00:00.000Z',
    sizeBytes: 2048,
    starred: false,
  },
  {
    id: 'doc-2',
    title: 'Budget',
    kind: 'spreadsheet',
    owner: 'Grace',
    updatedAt: '2026-03-05T00:00:00.000Z',
    sizeBytes: 1024,
    starred: true,
  },
];

function rowTitles(): string[] {
  return screen.getAllByRole('rowheader').map((cell) => cell.textContent ?? '');
}

describe('DocumentsPage', () => {
  it('lists documents newest first by default', () => {
    renderWithSettings(<DocumentsPage initialDocuments={documents} />);
    expect(rowTitles()).toEqual(['Budget', 'Roadmap']);
    expect(screen.getByText('2 documents')).toBeInTheDocument();
  });

  it('re-sorts when another sort key is chosen', async () => {
    renderWithSettings(<DocumentsPage initialDocuments={documents} />);
    await userEvent.selectOptions(screen.getByLabelText('Sort by'), 'sizeBytes');
    expect(rowTitles()).toEqual(['Roadmap', 'Budget']);
  });

  it('adds a document owned by the current user', async () => {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ displayName: 'Linus' }));
    renderWithSettings(<DocumentsPage initialDocuments={documents} />);

    await userEvent.click(screen.getByRole('button', { name: 'New document' }));

    const row = screen.getByRole('row', { name: /Untitled document/ });
    expect(within(row).getByText('Linus')).toBeInTheDocument();
    expect(screen.getByText('3 documents')).toBeInTheDocument();
  });

  it('stars and deletes a document', async () => {
    renderWithSettings(<DocumentsPage initialDocuments={documents} />);

    await userEvent.click(screen.getByRole('button', { name: 'Star Roadmap' }));
    expect(screen.getByRole('button', { name: 'Unstar Roadmap' })).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(screen.getByRole('button', { name: 'Delete Budget' }));
    expect(rowTitles()).toEqual(['Roadmap']);
  });

  it('shows an empty state when there is nothing to list', () => {
    renderWithSettings(<DocumentsPage initialDocuments={[]} />);
    expect(screen.getByText('No documents yet')).toBeInTheDocument();
  });
});
