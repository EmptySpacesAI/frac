// The largest file an upload takes, for the browser and the server alike.
//
// NEXT_PUBLIC_MAX_FILE_MB is for a host that turns a big request away before
// it reaches the app, with an error the app can't word: AWS Amplify stops at
// 6 MB a request, so there it is 5, which leaves room for the form around the
// file. Read at build time, as every NEXT_PUBLIC_ name is.
const HOST_MB = Number(process.env.NEXT_PUBLIC_MAX_FILE_MB) || Infinity;

/** `mb`, or what the host lets through if that is less. */
export const fileMb = (mb: number): number => Math.min(mb, HOST_MB);

/** The same in bytes. */
export const fileBytes = (mb: number): number => fileMb(mb) * 1024 * 1024;

/** A file sent inside JSON as base64, which is a third bigger than the file. */
export const base64FileMb = (mb: number): number => (HOST_MB < Infinity ? Math.min(mb, Math.floor(HOST_MB * 0.75)) : mb);
