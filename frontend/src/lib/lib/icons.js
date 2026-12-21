const wrap = (inner, extra = '') =>
  `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" ${extra}>${inner}</svg>`;

export const ICONS = {
  app: wrap(
    '<rect x="1.5" y="2.5" width="13" height="11" rx="1.6"/><path d="M1.5 5.6h13"/><path d="M4 8.4l2 1.7-2 1.7M8 11.8h3.6"/>'
  ),
  newSession: wrap(
    '<rect x="1.5" y="3.4" width="9.6" height="9.6" rx="1.3"/><path d="M1.5 6.3h9.6"/><path d="M12.8 8.4h3M14.3 6.9v3"/>'
  ),
  bolt: wrap('<path d="M9.2 1.6L3.6 9.1h3.7l-.6 5.3 5.7-7.6h-3.8z"/>'),
  connect: wrap(
    '<path d="M3 8h6.4"/><path d="M7.4 5.4L10 8l-2.6 2.6"/><path d="M11.4 3.2h2.4v9.6h-2.4"/>'
  ),
  disconnect: wrap(
    '<path d="M3 8h5.2"/><path d="M6.2 5.4L8.8 8l-2.6 2.6"/><path d="M11.2 3.2h2.2v9.6h-2.2"/><path d="M11.2 8l2.2-2.2M11.2 8l2.2 2.2"/>'
  ),
  reconnect: wrap(
    '<path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.7"/><path d="M13.2 2.4v3.4H9.8"/>'
  ),
  sftp: wrap(
    '<path d="M1.6 5.2V4a1 1 0 0 1 1-1h3l1.2 1.4h5.6a1 1 0 0 1 1 1v.8"/><path d="M1.6 5.2h12.8l-1.1 7.1a1 1 0 0 1-1 .9H3.7a1 1 0 0 1-1-.9z"/><path d="M6 8.6l1.6 1.5L6 11.6M10 8.6l-1.6 1.5L10 11.6"/>'
  ),
  log: wrap(
    '<path d="M4 1.8h5.6L13 5.2v9H4z"/><path d="M9.4 1.9v3.5h3.4"/><path d="M6.2 8.6h5M6.2 11h3.6"/>'
  ),
  settings: wrap(
    '<path d="M2 4.4h8M12.8 4.4h1.2M2 11.6h2.2M7 11.6h7"/><circle cx="10.6" cy="4.4" r="1.6"/><circle cx="5.2" cy="11.6" r="1.6"/>'
  ),
  search: wrap('<circle cx="6.8" cy="6.8" r="4.2"/><path d="M10 10l4 4"/>'),
  fontUp: wrap(
    '<path d="M2.2 12.4L5.6 3.6h.9l3.4 8.8M3.7 9.4h4.7"/><path d="M12.6 12.4V5.2M10.4 7.3l2.2-2.2 2.2 2.2"/>'
  ),
  fontDown: wrap(
    '<path d="M2.2 12.4L5.6 3.6h.9l3.4 8.8M3.7 9.4h4.7"/><path d="M12.6 5.2v7.2M10.4 10.3l2.2 2.2 2.2-2.2"/>'
  ),
  newFolder: wrap(
    '<path d="M1.6 5.1V4a1 1 0 0 1 1-1h3l1.2 1.4h5.6a1 1 0 0 1 1 1v1.7"/><path d="M1.6 5.1h12.8l-1 7.2a1 1 0 0 1-1 .9H3.6a1 1 0 0 1-1-.9z"/><path d="M8 8.4v3M6.5 9.9h3"/>'
  ),
  trash: wrap(
    '<path d="M2.8 4.4h10.4M6 4.4V2.8h4v1.6M4.2 4.4l.7 9a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.7-9"/><path d="M6.7 7.2v4.4M9.3 7.2v4.4"/>'
  ),
  refresh: wrap('<path d="M2.8 8a5.2 5.2 0 0 1 8.9-3.7"/><path d="M12 1.8v3.1H8.9"/><path d="M13.2 8a5.2 5.2 0 0 1-8.9 3.7"/><path d="M4 14.2v-3.1h3.1"/>'),
  close: wrap('<path d="M4 4l8 8M12 4l-8 8"/>'),
  copy: wrap(
    '<rect x="5.4" y="5.4" width="8.2" height="8.2" rx="1.4"/><path d="M10.8 5.4V3.4a1.4 1.4 0 0 0-1.4-1.4H3.4a1.4 1.4 0 0 0-1.4 1.4v6a1.4 1.4 0 0 0 1.4 1.4h1.8"/>'
  ),
  paste: wrap(
    '<rect x="3" y="2.6" width="10" height="11.2" rx="1.6"/><rect x="5.8" y="1.4" width="4.4" height="2.6" rx="1"/><path d="M5.6 7.4h4.8M5.6 10.2h3.2"/>'
  ),
  up: wrap('<path d="M8 13V3.6M4.2 7.4L8 3.6l3.8 3.8"/><path d="M3.4 14.4h9.2"/>'),
  go: wrap('<path d="M8 3v9.4M4.2 8.6L8 12.4l3.8-3.8"/><path d="M3.4 1.6h9.2"/>'),
  download: wrap('<path d="M8 2.2v7.6M4.6 6.6L8 10l3.4-3.4"/><path d="M2.8 12.6h10.4v1.4H2.8z"/>'),
  upload: wrap('<path d="M8 10V2.4M4.6 5.8L8 2.4l3.4 3.4"/><path d="M2.8 12.6h10.4v1.4H2.8z"/>'),
  edit: wrap('<path d="M10.6 2.4l3 3L5.8 13.2l-3.6.6.6-3.6z"/><path d="M9.2 3.8l3 3"/>'),
  folder: wrap('<path d="M1.6 4.4a1 1 0 0 1 1-1h3.1l1.3 1.5h5.4a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.6a1 1 0 0 1-1-1z"/>'),
  folderOpen: wrap(
    '<path d="M1.6 12.4V4.4a1 1 0 0 1 1-1h3.1l1.3 1.5h5.4a1 1 0 0 1 1 1v1.3"/><path d="M1.6 12.4l2-5.1a1 1 0 0 1 .9-.6h9.3a.6.6 0 0 1 .6.8l-1.9 4.9z"/>'
  ),
  server: wrap(
    '<rect x="2" y="2.8" width="12" height="4.4" rx="1"/><rect x="2" y="8.8" width="12" height="4.4" rx="1"/><path d="M4.4 5h.02M4.4 11h.02M7 5h3M7 11h3"/>'
  ),
  monitor: wrap(
    '<rect x="1.8" y="2.8" width="12.4" height="8.4" rx="1"/><path d="M6 14h4M8 11.2V14"/>'
  ),
  terminal: wrap('<rect x="1.6" y="2.6" width="12.8" height="10.8" rx="1.3"/><path d="M4.4 6.4L6.6 8.4 4.4 10.4M8 10.6h3.6"/>'),
  chevronRight: wrap('<path d="M6 3.5L10.5 8 6 12.5"/>', 'stroke-width="1.6"'),
  chevronLeft: wrap('<path d="M10 3.5L5.5 8 10 12.5"/>', 'stroke-width="1.6"'),
  chevronDown: wrap('<path d="M3.5 6L8 10.5 12.5 6"/>', 'stroke-width="1.6"'),
  chevronUp: wrap('<path d="M3.5 10L8 5.5 12.5 10"/>', 'stroke-width="1.6"'),
  check: wrap('<path d="M3 8.4l3.2 3.2L13 4.4"/>', 'stroke-width="1.8"'),
  key: wrap('<circle cx="5" cy="8" r="2.6"/><path d="M7.6 8H14M11.4 8v2.4M13.2 8v1.8"/>'),
  plug: wrap('<path d="M5.4 2.2v3.2M10.6 2.2v3.2M3.6 5.4h8.8v1.8a4.4 4.4 0 0 1-8.8 0z"/><path d="M8 11.4v2.6"/>'),
  sync: wrap('<path d="M2.6 6.6a5.4 5.4 0 0 1 9.2-2"/><path d="M12 1.8v3.2H8.8"/><path d="M13.4 9.4a5.4 5.4 0 0 1-9.2 2"/><path d="M4 14.2v-3.2h3.2"/>'),
  agent: wrap(
    '<rect x="3" y="4.8" width="10" height="7.8" rx="2"/><path d="M8 2.2v2.6"/><circle cx="8" cy="1.9" r="0.9" fill="currentColor" stroke="none"/><circle cx="6" cy="8.6" r="0.9" fill="currentColor" stroke="none"/><circle cx="10" cy="8.6" r="0.9" fill="currentColor" stroke="none"/><path d="M5.6 12.6v1.6M10.4 12.6v1.6"/>'
  ),
  fileText: wrap('<path d="M4 1.8h5.6L13 5.2v9H4z"/><path d="M9.4 1.9v3.5h3.4"/><path d="M6.2 8.6h5M6.2 11h3.6"/>'),
  warning: wrap('<path d="M8 2.2L14.4 13.2H1.6z"/><path d="M8 6.4v3.2M8 11.4h.02"/>'),
  info: wrap('<circle cx="8" cy="8" r="6.2"/><path d="M8 7.2v4M8 4.9h.02"/>'),
  splitRight: wrap('<rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.4"/><path d="M8 2.8v10.4"/>'),
  splitDown: wrap('<rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.4"/><path d="M2 8h12"/>'),
  menu: wrap('<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>'),
  command: wrap('<path d="M5.5 3.5a2 2 0 1 0 2 2v5a2 2 0 1 0-2-2h5a2 2 0 1 0-2-2v5a2 2 0 1 0 2-2h-5"/>'),
  moon: wrap('<path d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8z"/>'),
  sun: wrap('<circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M12.6 3.4l-1 1M4.4 11.6l-1 1"/>'),
  palette: wrap(
    '<path d="M8 1.8a6.2 6.2 0 1 0 0 12.4c.9 0 1.5-.6 1.5-1.4 0-.4-.2-.7-.2-1 0-.6.5-1.1 1.1-1.1h1.2A3.3 3.3 0 0 0 14.2 7 5.7 5.7 0 0 0 8 1.8z"/><circle cx="5.1" cy="6.1" r=".85" fill="currentColor" stroke="none"/><circle cx="8" cy="4.5" r=".85" fill="currentColor" stroke="none"/><circle cx="10.9" cy="6.1" r=".85" fill="currentColor" stroke="none"/><circle cx="5.3" cy="9.2" r=".85" fill="currentColor" stroke="none"/>'
  ),
};

export function setIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((el) => {
    const name = el.getAttribute('data-icon');
    if (name && ICONS[name]) el.innerHTML = ICONS[name];
  });
}

export function icon(name) {
  return ICONS[name] || '';
}
