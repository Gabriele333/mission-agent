/**
 * The pages. They hold no data and no inline script or style: the script files build the
 * content from the JSON routes, with `textContent` and `createElement` only (§J.3).
 * The progress page is served by the maintenance program, so this module uses no package.
 */

function page(title: string, script: string, otherLink?: { href: string; text: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<link rel="stylesheet" href="/pages/style.css">
<script src="/pages/common.js" defer></script>
<script src="/pages/${script}" defer></script>
</head>
<body>
<header class="top">
<h1 id="page-title">${title}</h1>
${otherLink === undefined ? '' : `<nav><a href="${otherLink.href}">${otherLink.text}</a></nav>`}
</header>
<main id="app">
<p class="muted">Loading.</p>
<noscript><p>This page needs JavaScript. JavaScript runs only from this computer: the page loads nothing from the internet.</p></noscript>
</main>
</body>
</html>
`;
}

export const DASHBOARD_HTML = page('Dashboard', 'dashboard.js', { href: '/settings', text: 'Settings' });

/**
 * The Settings page (chapter 5). It loads the shell, which draws the side bar and the first
 * setup, and one script for each group of sections. Each section script adds its sections to
 * `MAS.sections` before the shell starts. A later section adds one more script here.
 */
export const SETTINGS_SCRIPTS = ['settings.js', 'settings-missions.js', 'settings-memory.js', 'settings-tools.js', 'settings-skills.js', 'settings-mcp.js', 'settings-google.js', 'settings-x.js', 'settings-records.js', 'settings-start.js'];

export const SETTINGS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Settings</title>
<link rel="stylesheet" href="/pages/style.css">
<script src="/pages/common.js" defer></script>
${SETTINGS_SCRIPTS.map((s) => `<script src="/pages/${s}" defer></script>`).join('\n')}
</head>
<body>
<header class="top">
<h1 id="page-title">Settings</h1>
<nav><a href="/dashboard">Dashboard</a></nav>
</header>
<main id="app" class="wide">
<p class="muted">Loading.</p>
<noscript><p>This page needs JavaScript. JavaScript runs only from this computer: the page loads nothing from the internet.</p></noscript>
</main>
</body>
</html>
`;
/** The page of the maintenance program that shows an update or a repair as it runs (chapter 7.5). */
export const PROGRESS_HTML = page('Update', 'progress.js');
