import { describe, expect, it } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { renderWithI18n as render } from '../test-support/render-with-i18n';
import { AppIcon, appInitials } from './AppIcon';

describe('AppIcon', () => {
  it('zeigt das Bild mit dem App-Namen als Alternativtext', () => {
    render(<AppIcon name="SozioLog" iconUrl="/api/apps/soziolog/icon" />);
    expect(screen.getByRole('img', { name: 'SozioLog' })).toHaveAttribute('src', '/api/apps/soziolog/icon');
  });

  it('fällt ohne Icon auf Initialen zurück', () => {
    const { container } = render(<AppIcon name="Gesunder Richtungswechsel" iconUrl={null} />);
    expect(screen.queryByRole('img')).toBeNull();
    expect(container).toHaveTextContent('GR');
  });

  it('fällt auf Initialen zurück, wenn das Bild nicht lädt', () => {
    const { container } = render(<AppIcon name="Termind" iconUrl="/kaputt" />);
    fireEvent.error(screen.getByRole('img', { name: 'Termind' }));
    expect(screen.queryByRole('img')).toBeNull();
    expect(container).toHaveTextContent('T');
  });

  it('bildet Initialen robust', () => {
    expect(appInitials('SozioLog')).toBe('S');
    expect(appInitials('  ')).toBe('?');
  });
});

describe('AppIcon: neue Adresse nach Ladefehler', () => {
  it('versucht das Bild erneut, wenn sich die Adresse ändert', () => {
    const { rerender } = render(<AppIcon name="Termind" iconUrl="/a.png" />);
    fireEvent.error(screen.getByRole('img', { name: 'Termind' }));
    expect(screen.queryByRole('img')).toBeNull();
    rerender(<AppIcon name="Termind" iconUrl="/b.png" />);
    expect(screen.getByRole('img', { name: 'Termind' })).toHaveAttribute('src', '/b.png');
  });
});
