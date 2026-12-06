import { useEffect, useState } from 'react';

/** Zwei Buchstaben aus dem Namen: „Gesunder Richtungswechsel" → „GR", „SozioLog" → „S". */
export function appInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => w !== '');
  const letters = words.length > 1 ? words.slice(0, 2).map((w) => w[0]) : [words[0]?.[0] ?? '?'];
  return letters.join('').toUpperCase();
}

/**
 * Das Icon einer App: das Bild aus dem Manifest (`iconUrl`), sonst die
 * Initialen. Auch wenn das Bild nicht lädt, fallen die Initialen ein — eine
 * App ohne Symbol bleibt erkennbar.
 *
 * Das Bild trägt den App-Namen als Alternativtext; die Initialen sind reine
 * Dekoration (neben dem Namen steht ohnehin der Text).
 */
export function AppIcon({
  name,
  iconUrl,
  size = 'md',
  className,
}: {
  name: string;
  /** `null` oder fehlend: Initialen. */
  iconUrl?: string | null;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  // Eine neue Adresse bekommt eine neue Chance, auch nachdem die vorige nicht ladbar war.
  useEffect(() => setBroken(false), [iconUrl]);
  const box = { sm: 'h-8 w-8 text-xs', md: 'h-10 w-10 text-sm', lg: 'h-14 w-14 text-lg' }[size];
  const base = `grid shrink-0 place-items-center overflow-hidden rounded-lg ${box} ${className ?? ''}`;
  if (iconUrl && !broken) {
    return (
      <img
        src={iconUrl}
        alt={name}
        onError={() => setBroken(true)}
        className={`${base} border border-rahmen bg-flaeche object-contain`}
      />
    );
  }
  return (
    <span aria-hidden="true" className={`${base} bg-primaer-soft font-semibold text-primaer-softtext`}>
      {appInitials(name)}
    </span>
  );
}
