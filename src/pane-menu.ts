// The menu Claude waits at, read off its pane as the terminal draws it: a question it asks, or a tool it asks to use.
// The transcript has no such line until it is answered, so the pane is the one place that shows it.

export interface MenuOption {
  /** The key that picks it. */
  n: number;
  label: string;
}

export interface PaneMenu {
  question: string;
  /** What it is asked about, as the menu shows it above the question: the command to run, the change to a file. */
  about: string;
  options: MenuOption[];
}

const MAX_OPTIONS = 9;
const MAX_LABEL = 200;
const MAX_QUESTION = 1000;
/** What the terminal draws around it, not says. */
const FRAME = /[│┃╭╮╰╯─━═┌┐└┘▔▁╌]/g;
/** The line across the terminal a menu starts under. */
const TOP = /^\s*[╭┌]?[─━═▔]{20,}[╮┐]?\s*$/;
/** The heading of a question Claude asks, which says no more than the question. */
const ASK_HEADING = /^Ask\b/;
const OPTION_LINE = /^(❯\s*)?([1-9])\.\s+(\S.*)$/;
/** Under every menu of Claude Code; a numbered list Claude wrote, or one typed to it, has no such line. */
const FOOTER = /\bEsc to cancel\b/i;
/** Options that take text or start another talk: a key alone does not answer with them. */
const TAKES_TEXT = /^(Type something|Chat about this)\b/;

/** Where the menu's last line is, when the pane ends with one; one answered already may still be seen above. */
function footerOf(lines: readonly string[]): number {
  const footer = lines.findLastIndex((l) => FOOTER.test(l));
  return lines.slice(footer + 1).filter((l) => l !== '').length > 1 ? -1 : footer;
}

/** Whether Claude waits at a menu, one read here or not: text typed there would press its keys. */
export const atMenu = (tail: string): boolean => footerOf(tail.split('\n').map((l) => l.trim())) >= 0;

/** The menu the pane ends with, or null: none, one not all seen, or one where several are ticked before it is sent. */
export function menuOf(tail: string): PaneMenu | null {
  const drawn = tail.split('\n');
  const lines = drawn.map((l) => l.replace(FRAME, ' ').trim());
  const footer = footerOf(lines);
  if (footer < 0) return null;
  const options: MenuOption[] = [];
  let first = -1;
  let cursor = false;
  for (let i = footer - 1; i >= 0; i--) {
    const m = OPTION_LINE.exec(lines[i] ?? '');
    if (m === null) continue;
    const n = Number(m[2]);
    // Read upwards, they count down to 1; anything else belongs to what is above the menu.
    if (options[0] !== undefined && n !== options[0].n - 1) return null;
    options.unshift({ n, label: (m[3] ?? '').slice(0, MAX_LABEL) });
    cursor ||= m[1] !== undefined;
    if (n === 1) {
      first = i;
      break;
    }
  }
  if (first < 0 || !cursor || options.length < 2 || options.length > MAX_OPTIONS || options.some((o) => /^\[.?\]/.test(o.label))) return null;
  let top = first - 1;
  while (top >= 0 && !TOP.test(drawn[top] ?? '')) top--;
  // Its top is out of the pane's end: what is asked about may be cut, and is not to be answered unseen.
  if (top < 0) return null;
  const said = lines.slice(top + 1, first).filter((l) => l !== '');
  const question = said.pop() ?? '';
  const answers = options.filter((o) => !TAKES_TEXT.test(o.label));
  return answers.length === 0 ? null : { question: question.slice(0, MAX_QUESTION), about: said.filter((l) => !ASK_HEADING.test(l)).join('\n'), options: answers };
}
