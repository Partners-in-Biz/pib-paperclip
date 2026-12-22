/**
 * The cold send window (Explee Stage 5, PAR-22262), shared by Campaigns and Mailbox: Monday to Friday, 09:00 to 16:30 in
 * the lead's own time. Public holidays are not covered. It is not the SMS window (`plugin-campaigns/src/channels.ts`),
 * and it never falls back to another zone: a lead whose zone is unknown is not sent. All pure.
 */

/** Minutes after local midnight, `[from, to)`: 09:00 to 16:30. */
export const COLD_WINDOW: readonly [number, number] = Object.freeze([9 * 60, 16 * 60 + 30] as const);

const zones = (...names: string[]): readonly string[] => Object.freeze(names);

/**
 * ISO 3166-1 alpha-2 country -> the time zones of its mainland. A country with several sends only when the window is open
 * in all of them. A country that is not listed is not sent. The US is the 48 contiguous states (no Alaska or Hawaii);
 * Canada includes Newfoundland. Russia's zones are too far apart to share any hour, so it never sends.
 */
export const COUNTRY_TIME_ZONES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // Africa
  AO: zones("Africa/Luanda"),
  BW: zones("Africa/Gaborone"),
  CD: zones("Africa/Kinshasa", "Africa/Lubumbashi"),
  CI: zones("Africa/Abidjan"),
  DZ: zones("Africa/Algiers"),
  EG: zones("Africa/Cairo"),
  ET: zones("Africa/Addis_Ababa"),
  GH: zones("Africa/Accra"),
  KE: zones("Africa/Nairobi"),
  LS: zones("Africa/Maseru"),
  MA: zones("Africa/Casablanca"),
  MU: zones("Indian/Mauritius"),
  MW: zones("Africa/Blantyre"),
  MZ: zones("Africa/Maputo"),
  NA: zones("Africa/Windhoek"),
  NG: zones("Africa/Lagos"),
  RW: zones("Africa/Kigali"),
  SN: zones("Africa/Dakar"),
  SZ: zones("Africa/Mbabane"),
  TN: zones("Africa/Tunis"),
  TZ: zones("Africa/Dar_es_Salaam"),
  UG: zones("Africa/Kampala"),
  ZA: zones("Africa/Johannesburg"),
  ZM: zones("Africa/Lusaka"),
  ZW: zones("Africa/Harare"),
  // Europe
  AT: zones("Europe/Vienna"),
  BE: zones("Europe/Brussels"),
  BG: zones("Europe/Sofia"),
  CH: zones("Europe/Zurich"),
  CY: zones("Asia/Nicosia"),
  CZ: zones("Europe/Prague"),
  DE: zones("Europe/Berlin"),
  DK: zones("Europe/Copenhagen"),
  EE: zones("Europe/Tallinn"),
  ES: zones("Europe/Madrid"),
  FI: zones("Europe/Helsinki"),
  FR: zones("Europe/Paris"),
  GB: zones("Europe/London"),
  GR: zones("Europe/Athens"),
  HR: zones("Europe/Zagreb"),
  HU: zones("Europe/Budapest"),
  IE: zones("Europe/Dublin"),
  IS: zones("Atlantic/Reykjavik"),
  IT: zones("Europe/Rome"),
  LT: zones("Europe/Vilnius"),
  LU: zones("Europe/Luxembourg"),
  LV: zones("Europe/Riga"),
  MT: zones("Europe/Malta"),
  NL: zones("Europe/Amsterdam"),
  NO: zones("Europe/Oslo"),
  PL: zones("Europe/Warsaw"),
  PT: zones("Europe/Lisbon"),
  RO: zones("Europe/Bucharest"),
  RS: zones("Europe/Belgrade"),
  SE: zones("Europe/Stockholm"),
  SI: zones("Europe/Ljubljana"),
  SK: zones("Europe/Bratislava"),
  UA: zones("Europe/Kyiv"),
  // Asia and the Middle East
  AE: zones("Asia/Dubai"),
  BD: zones("Asia/Dhaka"),
  CN: zones("Asia/Shanghai"),
  HK: zones("Asia/Hong_Kong"),
  ID: zones("Asia/Jakarta", "Asia/Makassar", "Asia/Jayapura"),
  IL: zones("Asia/Jerusalem"),
  IN: zones("Asia/Kolkata"),
  JP: zones("Asia/Tokyo"),
  KR: zones("Asia/Seoul"),
  LK: zones("Asia/Colombo"),
  MN: zones("Asia/Ulaanbaatar", "Asia/Hovd"),
  MY: zones("Asia/Kuala_Lumpur"),
  PH: zones("Asia/Manila"),
  PK: zones("Asia/Karachi"),
  QA: zones("Asia/Qatar"),
  SA: zones("Asia/Riyadh"),
  SG: zones("Asia/Singapore"),
  TH: zones("Asia/Bangkok"),
  TR: zones("Europe/Istanbul"),
  TW: zones("Asia/Taipei"),
  VN: zones("Asia/Ho_Chi_Minh"),
  RU: zones("Europe/Kaliningrad", "Europe/Moscow", "Asia/Yekaterinburg", "Asia/Novosibirsk", "Asia/Vladivostok", "Asia/Kamchatka"),
  // Oceania
  AU: zones("Australia/Sydney", "Australia/Brisbane", "Australia/Adelaide", "Australia/Darwin", "Australia/Perth"),
  NZ: zones("Pacific/Auckland"),
  // Americas
  AR: zones("America/Argentina/Buenos_Aires"),
  BR: zones("America/Sao_Paulo", "America/Cuiaba", "America/Manaus", "America/Rio_Branco"),
  CA: zones("America/St_Johns", "America/Halifax", "America/Toronto", "America/Winnipeg", "America/Regina", "America/Edmonton", "America/Vancouver", "America/Whitehorse"),
  CL: zones("America/Santiago", "America/Punta_Arenas"),
  CO: zones("America/Bogota"),
  CR: zones("America/Costa_Rica"),
  EC: zones("America/Guayaquil"),
  MX: zones("America/Cancun", "America/Mexico_City", "America/Chihuahua", "America/Mazatlan", "America/Hermosillo", "America/Tijuana"),
  PA: zones("America/Panama"),
  PE: zones("America/Lima"),
  US: zones("America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles"),
  UY: zones("America/Montevideo"),
});

/** The time zones for a country code (`UK` reads as `GB`); empty when the country is missing or not in the table. */
export function coldTimeZones(country: string | null | undefined): string[] {
  const code = (country ?? "").trim().toUpperCase();
  const key = code === "UK" ? "GB" : code;
  return Object.hasOwn(COUNTRY_TIME_ZONES, key) ? [...COUNTRY_TIME_ZONES[key]!] : [];
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Throws a RangeError for a zone name the runtime does not know. */
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timeZone, f);
  }
  return f;
}

function openIn(at: Date, timeZone: string): boolean {
  try {
    const parts: Record<string, string> = {};
    for (const part of formatter(timeZone).formatToParts(at)) parts[part.type] = part.value;
    const minute = Number(parts.hour) * 60 + Number(parts.minute);
    return parts.weekday !== "Sat" && parts.weekday !== "Sun" && minute >= COLD_WINDOW[0] && minute < COLD_WINDOW[1];
  } catch {
    return false;
  }
}

/** True when the window is open at `at` in every zone. No zones, an unknown zone or an invalid date: false. */
export function isInColdWindow(at: Date, timeZones: readonly string[]): boolean {
  return timeZones.length > 0 && timeZones.every((timeZone) => openIn(at, timeZone));
}

/**
 * `at` when the window is open, else the next opening in every zone; null when there is none in the next 8 days (no
 * zones, an unknown zone, zones that share no hour, or an invalid date). Steps by quarter hour: every zone's offset and
 * both window edges fall on one.
 */
export function nextColdWindow(at: Date, timeZones: readonly string[]): Date | null {
  if (isInColdWindow(at, timeZones)) return at;
  if (timeZones.length === 0 || Number.isNaN(at.getTime())) return null;
  const quarter = 15 * 60_000;
  const first = (Math.floor(at.getTime() / quarter) + 1) * quarter;
  for (let i = 0; i < 8 * 96; i += 1) {
    const candidate = new Date(first + i * quarter);
    if (isInColdWindow(candidate, timeZones)) return candidate;
  }
  return null;
}
