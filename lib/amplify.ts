/**
 * Whether this is running on AWS Amplify with its database (docs/amplify.md).
 * Amplify sets the name for the app; the scripts set it to reach the same
 * database from elsewhere. There the app's only login owns the tables, so
 * Postgres's row-level security doesn't bind it, and companies are kept apart
 * by lib/db.ts alone.
 */
export const onAmplify = (): boolean => Boolean(process.env.AMPLIFY_BACKEND_BRANCH_ARN);
