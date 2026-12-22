export const nextAlarm = (heardAt: number, graceMs: number, alarm: number | null): number | null =>
  alarm !== null && alarm >= heardAt + graceMs ? null : heardAt + 2 * graceMs;
