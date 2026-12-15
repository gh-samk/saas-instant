import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Tabs } from './Tabs';

const entries = [
  { key: 'a', title: 'Preise', content: <p>A</p> },
  { key: 'b', title: 'Ablauf', content: <p>B</p> },
  { key: 'c', title: 'Mails', content: <p>C</p> },
];

describe('Tabs', () => {
  afterEach(() => {
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('holt den per Tastatur fokussierten Reiter in den Scroll-Container', () => {
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    render(<Tabs entries={entries} />);
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'End' });
    expect(screen.getByRole('tab', { name: 'Mails' })).toHaveFocus();
    expect(scroll).toHaveBeenCalledWith({ inline: 'nearest', block: 'nearest' });
  });

  it('holt den angeklickten Reiter in den Scroll-Container', () => {
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    render(<Tabs entries={entries} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Mails' }));
    expect(scroll).toHaveBeenCalledWith({ inline: 'nearest', block: 'nearest' });
  });

  it('wirft ohne scrollIntoView nicht (jsdom)', () => {
    render(<Tabs entries={entries} />);
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Ablauf' })).toHaveAttribute('aria-selected', 'true');
  });
});
