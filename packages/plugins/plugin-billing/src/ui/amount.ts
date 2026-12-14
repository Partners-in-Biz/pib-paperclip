/** "1 234,50" / "1234.5" / "R 99" → minor units. */
export function toMinor(value: string): number {
  const minor = tryMinor(value);
  if (minor == null) throw new Error("Enter a valid amount");
  return minor;
}

/** Like `toMinor`, but null for an empty or invalid amount. Use it while rendering: `toMinor` throws. */
export function tryMinor(value: string): number | null {
  const cleaned = String(value).replace(/[^\d,.-]/g, "").replace(/,(?=\d{1,2}$)/, ".").replace(/,/g, "");
  const amount = Number(cleaned);
  if (!cleaned || !Number.isFinite(amount)) return null;
  return Math.round(amount * 100);
}

/** "15" / "12,5" / "12.25%" → basis points (1500 / 1250 / 1225). Null unless more than 0, at most 100, at most 2 decimals. */
export function tryRateBp(value: string): number | null {
  const cleaned = String(value).replace(/%/g, "").trim().replace(",", ".");
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(cleaned)) return null;
  const bp = Math.round(Number(cleaned) * 100);
  return bp >= 1 && bp <= 10_000 ? bp : null;
}

/** base × rate, half up, exact for any base (BigInt). Same rule as the server's computePercentageMinor, for the live preview only. */
export function previewPercentageMinor(baseMinor: number, rateBp: number): number {
  return Number((2n * BigInt(baseMinor) * BigInt(rateBp) + 10_000n) / 20_000n);
}

/** 1500 → "15%", 1250 → "12.5%", 1225 → "12.25%". */
export function rateLabel(rateBp: number): string {
  const whole = Math.trunc(rateBp / 100);
  const cents = rateBp % 100;
  return cents === 0 ? `${whole}%` : `${whole}.${String(cents).padStart(2, "0").replace(/0$/, "")}%`;
}
