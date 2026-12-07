// What to look at before work leaves this machine: credentials on the lines a diff adds, and files that hold them by
// their name. A finding names the file, the line and the kind, and shows the start of the match and its length, never
// the value.

export interface SecretFinding {
  file: string;
  /** The line in the new file; none for a finding by name. */
  line?: number;
  /** What it looks like: "a GitHub token", "a private key". */
  what: string;
  excerpt?: string;
}

// Every repetition is bounded: an added line can be a megabyte of minified code, and a pattern that may run to the end
// of the line from each place it starts takes the square of that.

/** Patterns of credentials that are rarely anything else. */
const PATTERNS: { what: string; re: RegExp }[] = [
  { what: 'an AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { what: 'a GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255})\b/ },
  { what: 'a Slack token', re: /\bxox[abeoprs]-[A-Za-z0-9-]{10,255}/ },
  { what: 'a private key', re: /-----BEGIN (?:[A-Z]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----/ },
  { what: 'a Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { what: 'a Stripe live key', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{24,255}\b/ },
  { what: 'an npm token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { what: 'an Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{20,255}/ },
  { what: 'an OpenAI API key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,255}/ },
  { what: 'an Atlassian API token', re: /\bATATT3[A-Za-z0-9_=-]{40,255}/ },
  { what: 'a Slack webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,255}/ },
];

/** A password in a URL (`postgres://app:s3cret@db.prod…`), except to this machine or a placeholder host. */
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^/\s:@'"]{0,255}:([^/\s@'"]{1,255})@([^/\s:'"?#]{1,255})/i;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal|[^.]+|.*\.(example|test|local|invalid))$/i;
const PLACEHOLDER = /^(\$\{?\w+\}?|<[^>]*>|\*+|x+|password|pass|secret|changeme|\{\{.*\}\})$/i;

/** Files that hold credentials by what they are called. */
const SECRET_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$|dist$|defaults?$)[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|key|p12|pfx|keystore|jks)|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.json)?)$/i;

const excerptOf = (match: string): string => `${match.slice(0, 6)}… (${match.length} characters)`;

function scanAdded({ added, file, line, found }: { added: string; file: string; line: number; found: SecretFinding[] }): void {
  for (const { what, re } of PATTERNS) {
    const m = added.match(re);
    if (m) found.push({ file, line, what, excerpt: excerptOf(m[0]) });
  }
  const url = added.match(URL_PASSWORD);
  const password = url?.[1];
  const host = url?.[2];
  if (url && password !== undefined && host !== undefined && !LOCAL_HOST.test(host) && !PLACEHOLDER.test(password)) {
    found.push({ file, line, what: 'a password in a URL', excerpt: excerptOf(url[0]) });
  }
}

/** Looks at a whole file that would leave: credentials on any of its lines, and its name. */
export function scanText({ file, text }: { file: string; text: string }): SecretFinding[] {
  const found: SecretFinding[] = [];
  if (SECRET_FILE.test(file)) found.push({ file, what: 'a file that holds credentials by its name' });
  text.split('\n').forEach((added, i) => scanAdded({ added, file, line: i + 1, found }));
  return found;
}

/** Reads a unified diff (`git diff base head`): credentials on the lines it adds, and added files that hold them by name. */
export function scanDiff(diff: string): SecretFinding[] {
  const found: SecretFinding[] = [];
  let file: string | null = null;
  let line = 0;
  // What is left of the hunk, by its header's counts: a line in it is the file's, even one that reads `+++ …` (an
  // added line that starts with `++`), which would otherwise be taken for the next file's header.
  let oldLeft = 0;
  let newLeft = 0;
  for (const text of diff.split('\n')) {
    if (text !== '' && !/^[ +\-\\]/.test(text)) oldLeft = newLeft = 0;
    if (oldLeft > 0 || newLeft > 0) {
      if (text.startsWith('\\')) continue;
      if (text.startsWith('+')) {
        if (file !== null) scanAdded({ added: text.slice(1), file, line, found });
        line++;
        newLeft--;
      } else if (text.startsWith('-')) {
        oldLeft--;
      } else {
        line++;
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (text.startsWith('+++ ')) {
      const name = text.slice(4).replace(/^b\//, '').replace(/\t.*$/, '');
      file = name === '/dev/null' ? null : name;
      if (file !== null && SECRET_FILE.test(file)) found.push({ file, what: 'a file that holds credentials by its name' });
      continue;
    }
    const hunk = text.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    }
  }
  return found;
}
