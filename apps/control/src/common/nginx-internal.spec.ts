import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * /api/internal darf nie über den öffentlichen Rand. Express/Nest vergleichen Pfade ohne Groß-/Kleinschreibung,
 * also muss auch die Sperre es tun (`~*`) und als ERSTE Regex-Route stehen (nginx nimmt die erste passende).
 */
const nginx = readFileSync(join(__dirname, '../../nginx.conf'), 'utf8');

describe('nginx.conf: /api/internal', () => {
  const sperre = nginx.search(/^\s*location ~\* \^\/api\/internal\s*\{\s*return 404;\s*\}/m);

  it('ist eine Regex-Sperre ohne Groß-/Kleinschreibung mit return 404', () => {
    expect(sperre).toBeGreaterThan(-1);
  });

  it('steht vor der ersten anderen Regex-Route und vor /api/', () => {
    expect(sperre).toBeLessThan(nginx.indexOf('location ~ ^/api/(?:registration|organisation)/confirm/'));
    expect(sperre).toBeLessThan(nginx.indexOf('location /api/ {'));
    const firstRegex = nginx.search(/^\s*location\s+~/m);
    expect(firstRegex).toBe(nginx.lastIndexOf('\n', sperre) + 1);
  });

  it('keine ^~-Regel auf /api/internal mehr', () => {
    expect(nginx).not.toMatch(/location\s+\^~\s+\/api\/internal/);
  });
});
