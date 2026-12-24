// When an error about a connection string can be passed on as it is.
//
// PostgreSQL, Node.js and `pg` name the database, the user, the host, the port,
// the socket or a parameter in their messages. That helps as long as `pg` read
// the string the way it was meant. But `pg` accepts almost any string, and takes
// what it cannot place for a name: `user:pw@host/db`, with the scheme left off,
// is a database called `w@host/db` on localhost, in `?user=me?password=pw` the
// user is `me?password=pw`, and in `user:12#34@host` the port is 12. The message
// then repeats the password.
//
// So this lists the forms that are known to be read as they look, each part with
// few characters in it. A string that is right but has another character in it is
// judged unsafe too, and loses no more than the reason.

const PLAIN = '\\p{L}\\p{M}\\p{N}_.~$\\-';
const NAME = `(?:[${PLAIN}]|%[0-9a-f]{2})*`;

// Another character typed for the ":" makes the password part of the user name, so
// that name has the fewest. `pg` takes the last "@" before the first "/", "?" or
// "#", so the rest can be in the password.
const CREDENTIALS = '(?:[\\w.-]|%[0-9a-f]{2})*(?::[^/?#]*)?@';
const HOST = `(?:${NAME}|\\[[0-9a-f:.]+\\])(?::[0-9]*)?`;

// No message names the password. The other values may. `(?!password=)` keeps the
// two apart, so that there is only one way to match a string.
const PARAMETER = `(?:password=[^&#@]*|(?!password=)[\\w.-]+=(?:[${PLAIN}:/+]|%[0-9a-f]{2})*)`;
const PARAMETERS = `(?:\\?${PARAMETER}(?:&${PARAMETER})*)?`;

const directory = (also: string): string => `(?:/(?:[${PLAIN}+${also}]|%[0-9a-f]{2})+)+/?`;
// Cloud SQL has ":" in the directory. With an "@" as well, it can also be a user
// and a password.
const DIRECTORY = `(?:${directory(':')}|${directory('@')})`;

const SAFE_FORMS = [
  `(?:postgres(?:ql)?|pg)://(?:${CREDENTIALS})?${HOST}(?:/${NAME})?${PARAMETERS}`,
  `socket:(?://)?${DIRECTORY}${PARAMETERS}`,
  `socket://${CREDENTIALS}${directory(':')}${PARAMETERS}`,
  // The directory, a space and the database.
  `${DIRECTORY}(?: ${NAME})?`,
].map((form) => new RegExp(`^${form}$`, 'iu'));

/** For Kozou's own packages. It can change or go away in any release.
 *
 *  Whether `pg` is known to read the string as it looks, so that an error can repeat
 *  the names in it. `true` does not mean that there is no password in the string, so
 *  it is no reason to print the string: `postgres://me:pw@host/db` is `true`. */
export function namesAreSafeToQuote(connectionString: string): boolean {
  return SAFE_FORMS.some((form) => form.test(connectionString));
}

/** For Kozou's own packages. It can change or go away in any release.
 *
 *  For any other string: the message to use in place of the reason, with what to look
 *  for. `code` is an error code such as `28P01`. Do not pass the text of an error,
 *  because `code` is repeated as it is. The name of the database is not among the
 *  parts to encode, because `pg` does not decode it. */
export function describeWithoutQuoting(code: string | undefined): string {
  return (
    `Failed to connect to PostgreSQL${code === undefined ? '' : ` (${code})`}. ` +
    'The reason is left out because it can repeat part of the connection string, which may not ' +
    'have the form postgres://user:password@host:5432/database?name=value&name=value. Check the ' +
    'scheme and the separators, and percent-encode characters such as "/", "?", "#", "@", "&", ' +
    '"=" and ":" in the user name, the password and the values.'
  );
}
