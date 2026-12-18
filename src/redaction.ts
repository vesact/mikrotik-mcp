/**
 * Credential redaction for RouterOS records.
 *
 * RouterOS returns stored credentials in clear text over REST to an account
 * with the `sensitive` policy. Every record read from a device passes through
 * here before any tool returns it.
 *
 * Two layers:
 * - a field-name rule for every menu (password, secret, passphrase, …),
 *   matching both `-` and `.` separators (`security.passphrase` on wifi);
 * - per-menu fields whose name is too generic for a global rule: `key`,
 *   `private-key` (a real key on WireGuard, a yes/no flag on certificates),
 *   SNMP community strings.
 *
 * The field list comes from inspecting every add/set command on RouterOS
 * 7.22.1 (`/console/inspect`). Over-redacting is acceptable; leaking is not.
 */

export const REDACTED = '[REDACTED]';

/** Field names that hold a credential in any menu. */
const SECRET_FIELD =
  /(^|[-.])(password|secret|secrets|passphrase|pre-shared-key|preshared-key|md5-key|auth-key|key-val)$/;

/** Fields that hold a credential only in the menus named here. */
const MENU_SECRET_FIELDS: Readonly<Record<string, readonly string[]>> = {
  '/interface/wireguard': ['private-key'],
  '/interface/wireguard/peers': ['private-key'],
  '/ip/cloud/back-to-home-user': ['private-key'],
  '/ip/ipsec/key/psk': ['key'],
  '/routing/rip/keys': ['key'],
  '/user/ssh-keys/private': ['key', 'private-key'],
  // SNMP v1/v2c community strings act as passwords.
  '/snmp': ['trap-community'],
  '/snmp/community': ['name'],
  // Live SA keys: auth-key is caught by the global rule, enc-key is not.
  '/ip/ipsec/installed-sa': ['enc-key'],
  // Legacy wireless package (not on the 7.22.1 hEX the inventory came from;
  // field names from the RouterOS manual).
  '/interface/wireless/security-profiles': [
    'static-key-0',
    'static-key-1',
    'static-key-2',
    'static-key-3',
    'static-sta-private-key',
    'management-protection-key',
  ],
  '/interface/wireless/access-list': ['private-key'],
  // Container environment variables commonly hold credentials (DB_PASSWORD=…).
  '/container/envs': ['value'],
  '/container/env': ['value'],
};

/** `/ip/ipsec/key/psk/*1?x=y` → `/ip/ipsec/key/psk`. */
export function menuOf(path: string): string {
  const bare = path.split('?')[0].replace(/\/+$/, '');
  const withSlash = bare.startsWith('/') ? bare : `/${bare}`;
  return withSlash.replace(/\/\*[0-9A-Fa-f]+$/, '').toLowerCase();
}

/** Whether `field` holds a credential in `menu` (a path from {@link menuOf}). */
export function isSecretField(field: string, menu?: string): boolean {
  if (SECRET_FIELD.test(field)) return true;
  // REST also serves one record by name (/interface/wireguard/wg0), so a menu's
  // rules apply to every path below it.
  for (let m = menu; m; m = m.slice(0, m.lastIndexOf('/'))) {
    if (MENU_SECRET_FIELDS[m]?.includes(field)) return true;
  }
  return false;
}

/**
 * Replace credential values with `[REDACTED]`. Empty values stay empty, so
 * "no password set" remains visible. Pass the REST path the record came from
 * to apply the per-menu rules; without it only the field-name rule applies.
 */
export function redactSecrets(
  record: Record<string, string>,
  path?: string,
): Record<string, string> {
  const menu = path === undefined ? undefined : menuOf(path);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = value !== '' && isSecretField(key, menu) ? REDACTED : value;
  }
  return out;
}
