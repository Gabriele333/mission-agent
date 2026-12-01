import type { Theme } from '../../appearance.js';

/**
 * The HTML shells of the pages. They hold no data and no inline script or style: the script files
 * build the content from the JSON routes, with `textContent` and `createElement` only (§J.3).
 * Each shell is a function of the theme so the right theme applies before the first paint.
 * The progress page is served by the maintenance program, so this module uses no package.
 */

function themeAttr(theme: Theme): string {
  return theme === 'light' || theme === 'dark' ? ` data-theme="${theme}"` : '';
}

function shell(options: {
  title: string;
  theme: Theme;
  scripts: readonly string[];
  crumbsHtml: string;
  mainClass?: string;
}): string {
  const cls = options.mainClass ? ` class="${options.mainClass}"` : '';
  return `<!doctype html>
<html lang="en"${themeAttr(options.theme)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${options.title}</title>
<link rel="stylesheet" href="/pages/style.css">
<script src="/pages/common.js" defer></script>
${options.scripts.map((s) => `<script src="/pages/${s}" defer></script>`).join('\n')}
</head>
<body>
<header class="top">
<nav class="crumbs" aria-label="Breadcrumb"><ol id="crumbs">${options.crumbsHtml}</ol></nav>
</header>
<main id="app"${cls}>
<p class="muted">Loading.</p>
<noscript><p>This page needs JavaScript. JavaScript runs only from this computer: the page loads nothing from the internet.</p></noscript>
</main>
</body>
</html>
`;
}

/** The Dashboard page (chapter 6). */
export function dashboardHtml(theme: Theme = 'system'): string {
  return shell({
    title: 'Dashboard',
    theme,
    scripts: ['dashboard.js'],
    crumbsHtml: '<li aria-current="page">Dashboard</li>',
    mainClass: 'dashboard-main',
  });
}

/**
 * The Settings page (chapter 5). It loads the shell, which draws the side bar and the first
 * setup, and one script for each group of sections. Each section script adds its sections to
 * `MAS.sections` before the shell starts. A later section adds one more script here.
 */
export const SETTINGS_SCRIPTS = [
  'settings.js',
  'settings-missions.js',
  'settings-memory.js',
  'settings-tools.js',
  'settings-skills.js',
  'settings-mcp.js',
  'settings-google.js',
  'settings-x.js',
  'settings-records.js',
  'settings-start.js',
];

export function settingsHtml(theme: Theme = 'system'): string {
  return shell({
    title: 'Settings',
    theme,
    scripts: SETTINGS_SCRIPTS,
    crumbsHtml: '<li><a href="/dashboard">Dashboard</a></li><li aria-current="page">Settings</li>',
    mainClass: 'wide',
  });
}

/** The page of the maintenance program that shows an update or a repair as it runs (chapter 7.5). */
export function progressHtml(theme: Theme = 'system'): string {
  return shell({
    title: 'Update',
    theme,
    scripts: ['progress.js'],
    crumbsHtml: '<li aria-current="page">Update</li>',
  });
}
