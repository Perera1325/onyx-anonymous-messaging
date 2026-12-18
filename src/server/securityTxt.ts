/**
 * RFC 9116 security.txt, served at /.well-known/security.txt (express.static ignores dot-directories, so it
 * has its own route). The contact is GitHub private vulnerability reporting, which the repository owner must
 * enable. No email address is published. Renew `Expires` at least yearly.
 */
export const SECURITY_TXT = [
  'Contact: https://github.com/Perera1325/onyx-anonymous-messaging/security/advisories/new',
  'Expires: 2027-12-18T00:00:00.000Z',
  'Preferred-Languages: en',
  'Policy: https://github.com/Perera1325/onyx-anonymous-messaging/blob/main/SECURITY.md',
  '',
].join('\n');
