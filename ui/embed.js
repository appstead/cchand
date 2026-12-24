// The page the Claudestrator plugin shows: cchand on this laptop. The editor opens it with the session token in the
// query; the page takes it out of the address at once (no history, no Referer keeps it) and sends it as a header.
import { startConsole } from './console/app.js';
import { ownHeader } from './console/header.js';
import { caller, claudestrator, followTheme, hostHeader, takeToken } from './console/host.js';

const { token, page, item, embedded, bar } = takeToken();
const host = claudestrator();
const openUrl = (url) => (embedded ? host.openUrl(url) : window.open(url, '_blank', 'noopener,noreferrer'));
if (embedded) {
  document.documentElement.classList.add('embed');
  followTheme();
  host.passShortcuts();
}
const header = bar ? hostHeader() : ownHeader({ page, tabs: !embedded });
const { first } = startConsole({ root: document.getElementById('app'), call: caller(token), page, item, header, openUrl });
// Told once the first list is drawn: Claudestrator sends its theme then, and stops showing its own loading.
void first.finally(() => (embedded ? host.ready() : undefined));
