import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Button } from './Button';
import { IconButton } from './IconButton';
import { Plus } from 'lucide-react';

/**
 * Touch-Ziele: Unter `lg` (Telefon, Tablet) mindestens 44 px, ab `lg` das bisherige
 * Mass. jsdom rechnet kein Layout; geprüft werden die Klassen.
 */
describe('Touch-Ziele', () => {
  it.each([
    ['sm', 'lg:min-h-8'],
    ['md', 'lg:min-h-10'],
    ['lg', 'min-h-11'],
  ] as const)('Button %s hat mobil min-h-11 und ab lg das alte Mass', (size, desktop) => {
    render(<Button size={size}>Los</Button>);
    const cls = screen.getByRole('button', { name: 'Los' }).className;
    expect(cls).toContain('min-h-11');
    expect(cls).toContain(desktop);
  });

  it('IconButton ist mobil 44 px und ab lg 36 bzw. 30 px', () => {
    render(
      <>
        <IconButton Icon={Plus} label="Normal" />
        <IconButton Icon={Plus} label="Klein" size="small" />
      </>,
    );
    expect(screen.getByRole('button', { name: 'Normal' }).className).toMatch(/h-11 w-11 lg:h-9 lg:w-9/);
    expect(screen.getByRole('button', { name: 'Klein' }).className).toMatch(/h-11 w-11 lg:h-\[30px\] lg:w-\[30px\]/);
  });
});
