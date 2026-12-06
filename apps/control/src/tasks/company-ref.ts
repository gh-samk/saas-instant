/** Auswahl einer Organisation für `Task.company` — der Status wird aus den Phasen der Abos abgeleitet (`derivedStatus`). */
export const COMPANY_REF_SELECT = {
  id: true,
  name: true,
  subscriptions: { select: { phase: true } },
} as const;
