import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { SortOrder } from '../types';
import { Toolbar } from './Toolbar';

function renderToolbar(sort: SortOrder = { key: 'updatedAt', direction: 'desc' }) {
  const onSortChange = vi.fn();
  const onNewDocument = vi.fn();
  render(
    <Toolbar title="Documents" count={3} sort={sort} onSortChange={onSortChange} onNewDocument={onNewDocument} />,
  );
  return { onSortChange, onNewDocument };
}

describe('Toolbar', () => {
  it('shows the title and how many documents are listed', () => {
    renderToolbar();
    expect(screen.getByRole('heading', { name: 'Documents' })).toBeInTheDocument();
    expect(screen.getByText('3 documents')).toBeInTheDocument();
  });

  it('asks for a new document when the button is clicked', async () => {
    const { onNewDocument } = renderToolbar();
    await userEvent.click(screen.getByRole('button', { name: 'New document' }));
    expect(onNewDocument).toHaveBeenCalledTimes(1);
  });

  it('switches sort key using the natural direction of the new key', async () => {
    const { onSortChange } = renderToolbar();
    await userEvent.selectOptions(screen.getByLabelText('Sort by'), 'title');
    expect(onSortChange).toHaveBeenCalledWith({ key: 'title', direction: 'asc' });
  });

  it('flips the direction and keeps the key', async () => {
    const { onSortChange } = renderToolbar({ key: 'sizeBytes', direction: 'desc' });
    await userEvent.click(screen.getByRole('button', { name: 'Sort ascending' }));
    expect(onSortChange).toHaveBeenCalledWith({ key: 'sizeBytes', direction: 'asc' });
  });
});
