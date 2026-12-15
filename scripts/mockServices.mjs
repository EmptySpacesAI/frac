// The stand-ins scripts/verifyAuth.sh loads into its throwaway server, as one
// --import: next dev mangles NODE_OPTIONS with two of them. Each wraps
// globalThis.fetch around the one before, so both answer.
import "./mockOAuth.mjs";
import "./mockResend.mjs";
