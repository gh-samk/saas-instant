import { defineConfig } from 'vitest/config';

// `tsc --build` legt die Tests zusätzlich als CommonJS nach dist/ ab; Vitest 5 lässt
// CommonJS-Testdateien nicht mehr zu. Geprüft wird die TypeScript-Quelle.
export default defineConfig({
  test: { include: ['src/**/*.test.ts'] },
});
