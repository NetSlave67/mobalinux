// Small inline SVG icons (stroke style, 24x24 grid). Static markup only, never user input.
const PATHS = {
  // Terminal window with a prompt.
  ssh: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3"/><path d="M12 15h5"/>',
  // Network switch with ports.
  telnet:
    '<rect x="2" y="7" width="20" height="10" rx="2"/><path d="M6 11v2M10 11v2M14 11v2"/><circle cx="18" cy="12" r="0.6"/>',
  // Monitor.
  rdp: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  // Globe.
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  // Two stacked chevrons pointing in: collapse all.
  collapse: '<path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/>',
  // Pointing out: expand all.
  expand: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
  // Checkbox with a tick: select.
  select: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m8 12 3 3 5-6"/>',
  // Tab layouts: one pane, two columns, two rows, four.
  'layout-single': '<rect x="3" y="4" width="18" height="16" rx="2"/>',
  'layout-columns': '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
  'layout-rows': '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/>',
  'layout-grid': '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M3 12h18"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName, size = 14, className = ''): SVGSVGElement {
  const tpl = document.createElement('template');
  tpl.innerHTML =
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"` +
    `${className ? ` class="${className}"` : ''}>${PATHS[name]}</svg>`;
  return tpl.content.firstElementChild as SVGSVGElement;
}

export const PROTOCOL_LABELS = { ssh: 'SSH', telnet: 'Telnet', rdp: 'RDP', web: 'Web' } as const;
