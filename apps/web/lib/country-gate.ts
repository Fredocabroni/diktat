// US pre-launch country gate. Single source of truth for the countries
// eligible to sign up: the 50 US states + the five permanently inhabited
// US territories (PR, GU, VI, AS, MP — US persons in Puerto Rico, Guam,
// US Virgin Islands, American Samoa, Northern Mariana Islands).
//
// Mirrored in supabase/migrations/20261207000000_signup_us_territories.sql
// as `v_allowed_countries`. A change to one list must change the other;
// the SQL hook is defense-in-depth below the edge/client gate here.

export const ALLOWED_COUNTRIES = ['US', 'PR', 'GU', 'VI', 'AS', 'MP'] as const;

export function isAllowedCountry(country: string): boolean {
  return (ALLOWED_COUNTRIES as readonly string[]).includes(country.toUpperCase());
}
