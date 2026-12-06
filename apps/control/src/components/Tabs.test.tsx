import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Tabs } from '@saas-instant/ui';

const ENTRIES = [
  { key: 'a', title: 'Übersicht', content: <p>Inhalt A</p> },
  { key: 'b', title: 'Zugangswege', content: <p>Inhalt B</p> },
  { key: 'c', title: 'Ablauf', content: <p>Inhalt C</p> },
];

describe('Tabs — Reiter mit Fläche', () => {
  it('setzt role=tablist, aria-selected und nur den aktiven Reiter im Tab-Weg', () => {
    render(<Tabs entries={ENTRIES} />);
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    const [first, second] = screen.getAllByRole('tab');
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(first).toHaveAttribute('tabindex', '0');
    expect(second).toHaveAttribute('aria-selected', 'false');
    expect(second).toHaveAttribute('tabindex', '-1');
    // Der aktive Reiter hat eine eigene Fläche, nicht nur eine Textfarbe.
    expect(first.className).toContain('bg-flaeche');
  });

  it('wechselt mit Pfeiltasten (zyklisch) sowie Pos1 und Ende und setzt den Fokus mit', () => {
    render(<Tabs entries={ENTRIES} />);
    const tabs = screen.getAllByRole('tab');
    tabs[0].focus();

    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[1]).toHaveFocus();
    expect(screen.getByText('Inhalt B')).toBeVisible();

    fireEvent.keyDown(tabs[1], { key: 'End' });
    expect(tabs[2]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tabs[2], { key: 'ArrowRight' });
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' });
    expect(tabs[2]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tabs[2], { key: 'Home' });
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
  });
});
