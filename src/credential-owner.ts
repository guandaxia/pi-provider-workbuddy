/**
 * Who owns a stored credential, and therefore whether the plugin may renew it.
 *
 * `source` records which FILE a credential was read from; this records which
 * SESSION it belongs to. The two differ for a desktop-scanned credential the
 * plugin copied into its vault, and for imported entries that live in the vault
 * but must not be treated like the plugin's own sign-in.
 *
 * `plugin`  — issued by the plugin's own `/login`; the plugin renews it.
 * `desktop` — read from the WorkBuddy desktop app's auth file; read-only.
 * `import`  — added by the user from a copied/exported credential file;
 *              read-only.
 * `unknown` — a legacy entry that cannot be attributed; untrusted, read-only.
 *
 * WHY THE RENEWAL GATE EXISTS
 *
 * The upstream's refresh token is single-use: presenting it yields a NEW
 * refresh token and invalidates the old one immediately. A refresh token read
 * out of the desktop app's file IS the desktop app's refresh token, so
 * renewing it here would silently invalidate the desktop app's session — the
 * desktop app would then be logged out with `12153 invalid_grant` while this
 * plugin carried on with the new pair. "The plugin never writes the desktop
 * file" is therefore NOT enough: not touching the file still does not mean
 * not taking the session.
 *
 * The same holds for an imported credential: its refresh token belongs to
 * whichever session issued it (often another machine's), and rotating it
 * breaks that session too. Only the plugin's own sign-in may be renewed.
 *
 * A SECOND REASON, stronger: the upstream keeps ONE active session per
 * account per client channel. Signing in on a second machine revokes the
 * first one's session (measured: a `/login` on macOS made the Windows
 * desktop app's stored token answer 401 while its `expiresAt` still read
 * 2027-01-20). A credential whose session was revoked cannot be revived by
 * refreshing — the refresh is refused with `invalid_grant` too.
 */

export type WorkBuddyCredentialOwner = 'plugin' | 'desktop' | 'import' | 'unknown'

export const WORKBUDDY_CREDENTIAL_OWNERS: readonly WorkBuddyCredentialOwner[] = [
  'plugin',
  'desktop',
  'import',
  'unknown',
]

export function isWorkBuddyCredentialOwner(value: unknown): value is WorkBuddyCredentialOwner {
  return typeof value === 'string'
    && (WORKBUDDY_CREDENTIAL_OWNERS as readonly string[]).includes(value)
}

/** Every owner the plugin must not renew. */
export type WorkBuddyReadOnlyCredentialOwner = 'desktop' | 'import' | 'unknown'

/**
 * Whether the plugin may renew this owner's session.
 *
 * Only the plugin's own sign-in may be renewed.
 */
export function isRenewableCredentialOwner(owner: WorkBuddyCredentialOwner): boolean {
  return owner === 'plugin'
}

/** Whether the owner is read-only for the plugin. */
export function isReadOnlyCredentialOwner(
  owner: WorkBuddyCredentialOwner,
): owner is WorkBuddyReadOnlyCredentialOwner {
  return owner !== 'plugin'
}

/**
 * Whether an owner is authoritative for the account it names.
 *
 * An explicit plugin sign-in or an imported credential is the user's own
 * choice and outranks a desktop file that happens to describe the same
 * account: the desktop file may be older, or its session may have been
 * revoked elsewhere. Replacing the chosen session with the desktop one would
 * silently move the request onto a session the user did not pick.
 */
export function isAuthoritativeVaultOwner(owner: WorkBuddyCredentialOwner): boolean {
  return owner === 'plugin' || owner === 'import'
}

/**
 * The owner a credential carries, derived from where it was read.
 *
 * The plugin's own copy (`source: 'plugin'`) and the OAuth vault
 * (`source: 'oauth'`) are the plugin's own sessions; the desktop file
 * (`source: 'desktop'`) belongs to the desktop app.
 */
export function ownerOfSource(source: 'desktop' | 'plugin' | 'oauth' | 'env'): WorkBuddyCredentialOwner {
  switch (source) {
    case 'plugin': return 'plugin'
    case 'oauth': return 'plugin'
    case 'desktop': return 'desktop'
    case 'env': return 'unknown'
    default: return 'unknown'
  }
}
