// © 2026 The Sensible Studio. All rights reserved. Not licensed for copying, reuse or redistribution.
// Which AI model each kind of Librarian visit uses. The Librarian and the weekly price check both
// read this, so Admin always shows what's really in use.
//
// Chosen Nov 30, 2026: the smallest, least expensive model for both. Sorting pages into folders,
// merging and renaming is simple work, and nothing changes until the person accepts a suggestion.
export const FILE_MODEL = "claude-haiku-5-5";     // File Unfiled Pagemarks
export const REVIEW_MODEL = "claude-haiku-5-5";   // Review the whole library

// This model costs five times as much when one request is over 100,000 tokens, so a whole-library
// review sends at most this many characters (about 90,000 tokens even for dense titles and addresses).
export const MAX_PROMPT_CHARS = 270000;
