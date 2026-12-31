// Share Anywhere — LocalShare desktop UI
(function () {
  let peers = [];
  let stagedFiles = [];
  let selectedPeer = null;
  let connectedLivePeer = null;
  let currentTheme = localStorage.getItem('localshare_desktop_theme') || 'daylight';
  let activeCategory = 'recent';
  let currentView = 'pair'; // 'files', 'clipboard', 'screencast', 'pair', 'transfers', 'radar', 'received', 'share', 'settings'
  let galleryItems = [];
  let selectedFilePaths = new Set();
  let currentLightboxItem = null;
  let heroRemotePath = '';
  let heroParentPath = null;
  let categoryTotal = 0;
  let categoryOffset = 0;
  let categoryRequestSeq = 0;
  let isLoadingMore = false;
  let lastSelectedCardIdx = -1;
  let lastSelfInfo = null;
  let lastTransfers = [];
  let lastReceivedFiles = [];
  let lastClipboardHistory = [];
  let lastPairedDevices = [];
  const CATEGORY_PAGE_SIZE = 200;

  // Apply Theme
  document.documentElement.setAttribute('data-theme', currentTheme);

  // SVG Shapes
  const ICON_SHAPES = {
    android: '<path d="M6 10.5a6 6 0 0 1 12 0v5a3.5 3.5 0 0 1-3.5 3.5h-5A3.5 3.5 0 0 1 6 15.5z"/><path d="M8.4 5.2L6.7 2.6"/><path d="M15.6 5.2l1.7-2.6"/><path d="M9.6 10.4h.01"/><path d="M14.4 10.4h.01"/>',
    desktop: '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
    ios: '<path d="M16.4 12.7c0-1.9 1.5-2.8 1.6-2.9-.9-1.3-2.3-1.5-2.8-1.5-1.2-.1-2.3.7-2.9.7-.6 0-1.5-.7-2.5-.7-1.3 0-2.5.8-3.1 1.9-1.4 2.3-.4 5.8.9 7.7.7.9 1.4 2 2.4 1.9 1 0 1.3-.6 2.5-.6s1.5.6 2.5.6 1.7-.9 2.3-1.8c.7-1.1 1-2.1 1-2.2-.1 0-1.9-.8-1.9-3.1z"/><path d="M14.3 6.6c.5-.6.9-1.5.8-2.4-.8 0-1.8.5-2.4 1.2-.5.6-.9 1.5-.8 2.4.9.1 1.8-.5 2.4-1.2z"/>',
    localsend: '<path d="M13 2L3 14h7l-1 8 10-12h-7l1-8z"/>',
    devices: '<rect x="2" y="6" width="8" height="15" rx="2"/><path d="M6 17.5h.01"/><rect x="13" y="4" width="9" height="7" rx="1.5"/><path d="M17.5 11v4"/><path d="M15 16.5h5"/>',
    radar: '<circle cx="12" cy="12" r="2"/><path d="M12 12l6.4-6.4"/><path d="M12 6.5a5.5 5.5 0 0 1 5.5 5.5"/><path d="M12 2.8a9.2 9.2 0 0 1 9.2 9.2"/>',
    folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
    file: '<path d="M13 2H6.5A2.5 2.5 0 0 0 4 4.5v15A2.5 2.5 0 0 0 6.5 22h11a2.5 2.5 0 0 0 2.5-2.5V9z"/><path d="M13 2v7h7"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2.5"/><circle cx="8.5" cy="8.5" r="1.6"/><path d="M21 15.5l-4.5-4.5L5.5 22"/>',
    video: '<rect x="2" y="6" width="14" height="12" rx="2.5"/><path d="M16 10.5l6-3.2v9.4l-6-3.2z"/>',
    audio: '<path d="M9 18V5.5l12-2V16"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    document: '<path d="M14 2H6.5A2.5 2.5 0 0 0 4 4.5v15A2.5 2.5 0 0 0 6.5 22h11a2.5 2.5 0 0 0 2.5-2.5V8z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/>',
    archive: '<rect x="2" y="3.5" width="20" height="5" rx="1.5"/><path d="M4 8.5v10A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-10"/><path d="M10 13h4"/>',
    transfers: '<path d="M3 8.5l4-4 4 4"/><path d="M7 4.5v9"/><path d="M21 15.5l-4 4-4-4"/><path d="M17 19.5v-9"/>',
    received: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.1z"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4.2A1.2 1.2 0 0 1 9.2 3h5.6A1.2 1.2 0 0 1 16 4.2V6"/><path d="M19 6l-.9 13.1A2 2 0 0 1 16.1 21H7.9a2 2 0 0 1-2-1.9L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    close: '<path d="M18 6L6 18"/><path d="M6 6l12 12"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20.5 20.5L16.2 16.2"/>',
    share: '<path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/>',
    'arrow-right': '<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/>',
    open: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    cut: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/>',
    paste: '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/>',
    refresh: '<path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>',
    power: '<path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/>'
  };

  function icon(name, size = 18, strokeWidth = 2) {
    const shapes = ICON_SHAPES[name] || ICON_SHAPES.file;
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes}</svg>`;
  }

  function getPlatformIcon(platform) {
    switch (platform) {
      case 'android': return icon('android', 20, 1.9);
      case 'ios': return icon('ios', 20, 1.9);
      case 'desktop': return icon('desktop', 20, 1.9);
      case 'localsend': return icon('localsend', 20, 1.9);
      default: return icon('devices', 20, 1.9);
    }
  }

  function remoteEntryIcon(entry) {
    if (entry.isDirectory) return 'folder';
    const mime = entry.mimeType || '';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime === 'application/pdf') return 'document';
    if (mime.includes('zip') || mime.includes('compressed')) return 'archive';
    return 'file';
  }

  function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatDateKey(timestamp) {
    if (!timestamp) return '0000/00/00';
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return '0000/00/00';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}/${m}/${day}`;
  }

  /** "Today", "Yesterday", "Monday", or "23 Nov 2025" for a YYYY/MM/DD key. */
  function formatDateLabel(dateKey) {
    if (!dateKey || dateKey === '0000/00/00') return 'Unknown date';
    const [y, m, d] = dateKey.split('/').map(Number);
    const date = new Date(y, m - 1, d);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const days = Math.round((today.getTime() - date.getTime()) / 86400000);
    if (days === 0) return 'Today';
    if (days === 1) return 'Yesterday';
    if (days > 1 && days < 7) return date.toLocaleDateString(undefined, { weekday: 'long' });
    const sameYear = date.getFullYear() === today.getFullYear();
    return date.toLocaleDateString(undefined, sameYear
      ? { weekday: 'short', day: 'numeric', month: 'short' }
      : { day: 'numeric', month: 'short', year: 'numeric' });
  }

  /** "just now", "5 min ago", "3 h ago", or a date. */
  function formatRelativeTime(timestamp) {
    if (!timestamp) return '';
    const diff = Date.now() - Number(timestamp);
    if (!Number.isFinite(diff)) return '';
    if (diff < 45000) return 'just now';
    if (diff < 3600000) return `${Math.max(1, Math.round(diff / 60000))} min ago`;
    if (diff < 86400000) return `${Math.round(diff / 3600000)} h ago`;
    return new Date(Number(timestamp)).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }

  function fileKindIcon(name) {
    const n = String(name || '').toLowerCase();
    if (/\.(jpe?g|png|gif|webp|bmp|heic|heif|svg)$/.test(n)) return 'image';
    if (/\.(mp4|mkv|webm|mov|avi|3gp|m4v)$/.test(n)) return 'video';
    if (/\.(mp3|wav|ogg|m4a|flac|aac)$/.test(n)) return 'audio';
    if (/\.(zip|rar|7z|tar|gz|bz2|iso|apk|xapk)$/.test(n)) return 'archive';
    if (/\.(pdf|txt|md|docx?|xlsx?|pptx?|csv|json|xml|html)$/.test(n)) return 'document';
    return 'file';
  }

  function isApk(name) {
    return /\.apk$/i.test(name) || /\.xapk$/i.test(name);
  }

  // ========================================================
  // DESKTOP TOAST SYSTEM & GLASS CONFIRM MODAL
  // ========================================================

  function showToast(message, type = 'info') {
    const container = document.getElementById('desktop-toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `desktop-toast toast-${type}`;
    let iconSvg = '';
    if (type === 'success') {
      iconSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
    } else if (type === 'error') {
      iconSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>';
    } else if (type === 'warning') {
      iconSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
    } else {
      iconSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
    }
    toast.innerHTML = `${iconSvg}<span>${escapeHtml(message)}</span>`;
    container.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('toast-hide');
      setTimeout(() => toast.remove(), 250);
    }, 3500);
  }

  function showConfirmModal({ title = 'Confirm Action', message, confirmLabel = 'Confirm', danger = false }) {
    return new Promise((resolve) => {
      const modal = document.getElementById('desktop-confirm-modal');
      const titleEl = document.getElementById('confirm-modal-title');
      const msgEl = document.getElementById('confirm-modal-message');
      const btnConfirm = document.getElementById('confirm-modal-confirm');
      const btnCancel = document.getElementById('confirm-modal-cancel');
      const backdrop = document.getElementById('confirm-modal-backdrop');

      if (!modal || !btnConfirm || !btnCancel) {
        resolve(true);
        return;
      }

      if (titleEl) titleEl.textContent = title;
      if (msgEl) msgEl.textContent = message;
      btnConfirm.textContent = confirmLabel;
      if (danger) {
        btnConfirm.className = 'op-btn-danger op-btn-sm';
      } else {
        btnConfirm.className = 'op-btn-primary op-btn-sm';
      }

      modal.style.display = 'flex';

      function cleanup(result) {
        modal.style.display = 'none';
        btnConfirm.removeEventListener('click', onConfirm);
        btnCancel.removeEventListener('click', onCancel);
        if (backdrop) backdrop.removeEventListener('click', onCancel);
        resolve(result);
      }

      function onConfirm() { cleanup(true); }
      function onCancel() { cleanup(false); }

      btnConfirm.addEventListener('click', onConfirm);
      btnCancel.addEventListener('click', onCancel);
      if (backdrop) backdrop.addEventListener('click', onCancel);
    });
  }

  function isVideo(name, mime) {
    return (mime && mime.startsWith('video/')) || /\.(mp4|mkv|webm|mov|avi|3gp)$/i.test(name);
  }

  function isImage(name, mime) {
    return (mime && mime.startsWith('image/')) || /\.(jpg|jpeg|png|gif|webp|bmp|heic|heif|svg)$/i.test(name);
  }

  // ========================================================
  // VIEW NAVIGATION (O+ CONNECT 3-PANE)
  // ========================================================

  function switchView(viewName) {
    currentView = viewName;
    const catSidebar = document.getElementById('op-category-sidebar');

    // Only show secondary category sidebar in 'files' mode
    if (catSidebar) {
      catSidebar.style.display = viewName === 'files' ? 'flex' : 'none';
    }

    // Toggle active state on view panes
    document.querySelectorAll('.op-view-pane').forEach((pane) => {
      pane.classList.remove('active');
    });
    const activePane = document.getElementById(`view-${viewName}`);
    if (activePane) activePane.classList.add('active');

    // Update primary sidebar subnav buttons
    document.querySelectorAll('.op-subnav-item, .op-nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    if (viewName === 'files') {
      loadCategory(activeCategory);
    } else if (viewName === 'transfers') {
      loadTransfers();
    } else if (viewName === 'received') {
      loadReceivedFiles();
    } else if (viewName === 'radar') {
      renderRadar();
    } else if (viewName === 'clipboard') {
      loadClipboardHistory();
    } else if (viewName === 'settings') {
      loadPairedDevices();
    } else if (viewName === 'share') {
      if (!selectedPeer && connectedLivePeer) {
        selectPeer(connectedLivePeer);
      } else {
        renderRecipientChips();
      }
    }
  }

  // Bind Sidebar Navigation Buttons
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      switchView(btn.dataset.view);
    });
  });

  // Bind Header Transfers button
  const btnHdrTransfers = document.getElementById('btn-header-transfers');
  if (btnHdrTransfers) {
    btnHdrTransfers.addEventListener('click', () => switchView('transfers'));
  }

  // Back button on Files canvas
  const btnFilesBack = document.getElementById('btn-files-back');
  if (btnFilesBack) {
    btnFilesBack.addEventListener('click', () => {
      if (activeCategory !== 'recent') {
        loadCategory('recent');
      } else {
        switchView('pair');
      }
    });
  }

  // Sidebar Collapse Toggle
  const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
  if (btnToggleSidebar) {
    btnToggleSidebar.addEventListener('click', () => {
      document.getElementById('op-sidebar').classList.toggle('collapsed');
    });
  }

  // ========================================================
  // CATEGORIES & DATE-GROUPED GALLERY (O+ CONNECT SIGNATURE)
  // ========================================================

  function updateAccessNotice(hasAllFilesAccess) {
    const noticeEl = document.getElementById('op-access-notice');
    const noticeText = document.getElementById('op-access-notice-text');
    if (!noticeEl || !noticeText) return;
    if (hasAllFilesAccess === false) {
      noticeText.textContent = 'Limited file access on phone — open LocalShare on your phone and tap Allow on "All files access" to browse Documents, APKs, Archives, and WhatsApp files.';
      noticeEl.style.display = 'flex';
    } else {
      noticeEl.style.display = 'none';
    }
  }

  async function loadCategory(cat) {
    const reqSeq = ++categoryRequestSeq;
    activeCategory = cat;
    categoryTotal = 0;
    categoryOffset = 0;
    isLoadingMore = false;
    selectedFilePaths.clear();
    updateBatchActionBar();
    const titleEl = document.getElementById('files-view-title');
    const pathBar = document.getElementById('hero-path-bar');
    const gallery = document.getElementById('op-gallery-container');

    // Update active category pills
    document.querySelectorAll('.op-category-pill, .op-cat-item').forEach((el) => {
      el.classList.toggle('active', el.dataset.cat === cat);
    });

    const categoryTitles = {
      recent: 'Recent files',
      all: 'All files',
      images: 'Images',
      photos: 'Images',
      videos: 'Videos',
      audio: 'Audio',
      documents: 'Documents',
      archives: 'Archives',
      apks: 'APKs',
      whatsapp: 'WhatsApp',
      downloads: 'Downloads',
      bluetooth: 'Bluetooth'
    };
    if (titleEl) titleEl.textContent = categoryTitles[cat] || 'Files';

    if (cat === 'all') {
      if (pathBar) pathBar.style.display = 'flex';
      loadRemoteDirectory(heroRemotePath || '');
      return;
    }

    if (pathBar) pathBar.style.display = 'none';
    if (gallery) {
      gallery.innerHTML = '<div class="op-empty-card"><div class="op-spinner"></div><p>Loading files from your phone…</p></div>';
    }

    const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
    if (!peer) {
      if (gallery) {
        gallery.innerHTML = `
          <div class="op-empty-card">
            ${icon('radar', 36, 1.7)}
            <h3>No phone connected</h3>
            <p>Pair your phone to browse its photos, videos and documents here.</p>
            <button class="op-btn-primary" style="margin-top: 12px;" onclick="window.__switchView('pair')">Pair Phone</button>
          </div>
        `;
      }
      return;
    }

    try {
      const typeParam = (cat === 'recent') ? 'recent' : cat;
      const res = await fetch(`/api/remote-categories?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&type=${encodeURIComponent(typeParam)}&limit=${CATEGORY_PAGE_SIZE}&offset=0`);
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (reqSeq !== categoryRequestSeq || activeCategory !== cat) return;
      const entries = data.entries || [];
      galleryItems = entries;
      categoryTotal = typeof data.total === 'number' ? data.total : entries.length;
      categoryOffset = entries.length;
      updateAccessNotice(data.hasAllFilesAccess);
      renderDateGroupedGallery(galleryItems, peer);
      updateCategoryCounts(peer);
    } catch (err) {
      if (reqSeq !== categoryRequestSeq || activeCategory !== cat) return;
      if (gallery) {
        gallery.innerHTML = `<div class="op-empty-card"><p style="color: var(--danger);">Failed to load files: ${escapeHtml(err.message)}</p></div>`;
      }
    }
  }

  async function loadMoreCategoryFiles(peer) {
    if (isLoadingMore || !peer || activeCategory === 'all') return;
    if (galleryItems.length >= categoryTotal) return;
    isLoadingMore = true;
    const reqSeq = categoryRequestSeq;
    const cat = activeCategory;
    const loadBtn = document.getElementById('btn-load-more-files');
    if (loadBtn) {
      loadBtn.disabled = true;
      loadBtn.textContent = 'Loading…';
    }
    try {
      const typeParam = (cat === 'recent') ? 'recent' : cat;
      const res = await fetch(`/api/remote-categories?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&type=${encodeURIComponent(typeParam)}&limit=${CATEGORY_PAGE_SIZE}&offset=${categoryOffset}`);
      const data = await res.json();
      if (reqSeq !== categoryRequestSeq || activeCategory !== cat) return;
      const more = data.entries || [];
      const seen = new Set(galleryItems.map((i) => i.path || i.name));
      more.forEach((entry) => {
        const key = entry.path || entry.name;
        if (!seen.has(key)) {
          seen.add(key);
          galleryItems.push(entry);
        }
      });
      categoryOffset += more.length;
      if (typeof data.total === 'number') categoryTotal = data.total;
      renderDateGroupedGallery(galleryItems, peer);
    } catch (err) {
      showToast(`Failed to load more files: ${err.message}`, 'error');
    } finally {
      isLoadingMore = false;
    }
  }

  window.__switchView = switchView;

  function renderDateGroupedGallery(items, peer) {
    const gallery = document.getElementById('op-gallery-container');
    if (!gallery) return;

    if (!items || items.length === 0) {
      gallery.innerHTML = `
        <div class="op-empty-card">
          ${icon('folder', 40, 1.8)}
          <h3>Nothing here</h3>
          <p>Your phone has no files of this type.</p>
        </div>
      `;
      return;
    }

    // Group items by Date (YYYY/MM/DD)
    const groups = {};
    items.forEach((item) => {
      const dateKey = formatDateKey(item.lastModified);
      if (!groups[dateKey]) groups[dateKey] = [];
      groups[dateKey].push(item);
    });

    // Sort date keys descending
    const sortedDates = Object.keys(groups).sort().reverse();

    let html = '';
    sortedDates.forEach((dateKey) => {
      const dateItems = groups[dateKey];
      html += `
        <div class="op-date-section" data-date="${dateKey}">
          <div class="op-date-header">
            <input type="checkbox" class="op-date-checkbox" data-date="${dateKey}" title="Select all from ${escapeHtml(formatDateLabel(dateKey))}" />
            <span class="op-date-title">${escapeHtml(formatDateLabel(dateKey))}</span>
            <span class="op-date-count">${dateItems.length}</span>
          </div>
          <div class="op-date-grid">
      `;

      dateItems.forEach((item) => {
        const itemPath = item.path || item.name;
        const itemName = item.name;
        const isDir = Boolean(item.isDirectory);
        const itemSize = item.size || 0;
        const isSelected = !isDir && selectedFilePaths.has(itemPath);

        let previewHtml = '';
        if (isDir) {
          previewHtml = `
            <div class="op-doc-sheet">
              ${icon('folder', 34, 1.8)}
            </div>
          `;
        } else if (isApk(itemName)) {
          previewHtml = `
            <div class="op-apk-sheet">
              <svg viewBox="0 0 24 24" width="48" height="48" fill="#22c55e">
                <path d="M6 10.5a6 6 0 0 1 12 0v5a3.5 3.5 0 0 1-3.5 3.5h-5A3.5 3.5 0 0 1 6 15.5z"/>
                <path d="M8.4 5.2L6.7 2.6" stroke="#22c55e" stroke-width="1.8"/>
                <path d="M15.6 5.2l1.7-2.6" stroke="#22c55e" stroke-width="1.8"/>
                <circle cx="9.5" cy="11.5" r="1" fill="#ffffff"/>
                <circle cx="14.5" cy="11.5" r="1" fill="#ffffff"/>
              </svg>
            </div>
          `;
        } else if (isVideo(itemName, item.mimeType)) {
          const thumbUrl = `/api/remote-fs/thumbnail?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&path=${encodeURIComponent(itemPath)}`;
          previewHtml = `
            <img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(itemName)}" loading="lazy" />
            <div class="op-play-overlay">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <polygon points="6 4 20 12 6 20 6 4"/>
              </svg>
            </div>
          `;
        } else if (isImage(itemName, item.mimeType)) {
          const thumbUrl = `/api/remote-fs/thumbnail?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&path=${encodeURIComponent(itemPath)}`;
          previewHtml = `<img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(itemName)}" loading="lazy" />`;
        } else {
          previewHtml = `
            <div class="op-doc-sheet">
              ${icon(remoteEntryIcon(item), 32, 1.8)}
            </div>
          `;
        }

        html += `
          <div class="op-file-card ${isSelected ? 'selected' : ''}" data-path="${escapeHtml(itemPath)}" data-name="${escapeHtml(itemName)}" data-size="${escapeHtml(String(itemSize))}" data-is-dir="${isDir ? '1' : '0'}">
            ${isDir ? '' : `
            <div class="op-card-select">
              <input type="checkbox" class="op-card-checkbox" data-path="${escapeHtml(itemPath)}" ${isSelected ? 'checked' : ''} />
            </div>
            <div class="op-card-actions">
              <button class="op-quick-btn op-quick-dl" title="Download to PC" data-path="${escapeHtml(itemPath)}" data-name="${escapeHtml(itemName)}" data-size="${escapeHtml(String(itemSize))}">
                ${icon('download', 13, 2)}
              </button>
              <button class="op-quick-btn op-quick-del" title="Delete from Phone" data-path="${escapeHtml(itemPath)}" data-name="${escapeHtml(itemName)}">
                ${icon('trash', 13, 2)}
              </button>
            </div>`}
            <div class="op-card-preview">
              ${previewHtml}
            </div>
            <div class="op-card-meta">
              <span class="op-card-filename" title="${escapeHtml(itemName)}">${escapeHtml(itemName)}</span>
              <span class="op-card-filesize">${isDir ? 'Folder' : formatBytes(itemSize)}</span>
            </div>
          </div>
        `;
      });

      html += `
          </div>
        </div>
      `;
    });

    if (activeCategory !== 'all' && categoryTotal > items.length) {
      const remaining = categoryTotal - items.length;
      html += `
        <div class="op-load-more-wrap">
          <span class="op-load-more-meta">Showing ${items.length} of ${categoryTotal}</span>
          <button type="button" class="op-btn-secondary op-btn-sm" id="btn-load-more-files">
            Load more (${remaining} left)
          </button>
        </div>
      `;
    }

    gallery.innerHTML = html;

    const btnLoadMore = document.getElementById('btn-load-more-files');
    if (btnLoadMore) {
      btnLoadMore.addEventListener('click', () => loadMoreCategoryFiles(peer));
    }

    lastSelectedCardIdx = -1;
    // Attach Event Handlers
    // 1. Card Click -> Ctrl/Shift Multi-Select, Open Folder, or Lightbox
    const cardNodes = Array.from(gallery.querySelectorAll('.op-file-card'));
    cardNodes.forEach((card, idx) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.op-card-select') || e.target.closest('.op-card-actions')) return;
        const isDir = card.dataset.isDir === '1';

        if (!isDir && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          const nextSelected = !selectedFilePaths.has(card.dataset.path);
          setCardSelectionState(card, nextSelected);
          lastSelectedCardIdx = idx;
          updateBatchActionBar();
          return;
        }

        if (!isDir && e.shiftKey) {
          e.preventDefault();
          const anchor = lastSelectedCardIdx >= 0 ? lastSelectedCardIdx : idx;
          const start = Math.min(anchor, idx);
          const end = Math.max(anchor, idx);
          for (let i = start; i <= end; i += 1) {
            if (cardNodes[i].dataset.isDir !== '1') {
              setCardSelectionState(cardNodes[i], true);
            }
          }
          lastSelectedCardIdx = idx;
          updateBatchActionBar();
          return;
        }

        const path = card.dataset.path;
        const name = card.dataset.name;
        const size = Number(card.dataset.size);
        if (isDir) {
          loadRemoteDirectory(path);
          return;
        }
        lastSelectedCardIdx = idx;
        openLightbox({ path, name, size }, peer);
      });
    });

    // 2. Card Checkbox Click
    gallery.querySelectorAll('.op-card-checkbox').forEach((chk) => {
      chk.addEventListener('click', (e) => {
        e.stopPropagation();
        const card = chk.closest('.op-file-card');
        if (card) {
          setCardSelectionState(card, chk.checked);
          lastSelectedCardIdx = cardNodes.indexOf(card);
        }
        updateBatchActionBar();
      });
    });

    // 3. Date Header Checkbox Click
    gallery.querySelectorAll('.op-date-checkbox').forEach((dateChk) => {
      dateChk.addEventListener('click', (e) => {
        e.stopPropagation();
        const dateKey = dateChk.dataset.date;
        const section = gallery.querySelector(`.op-date-section[data-date="${dateKey}"]`);
        if (!section) return;
        const checked = dateChk.checked;
        section.querySelectorAll('.op-card-checkbox').forEach((chk) => {
          chk.checked = checked;
          const p = chk.dataset.path;
          if (checked) selectedFilePaths.add(p);
          else selectedFilePaths.delete(p);
          const card = chk.closest('.op-file-card');
          if (card) card.classList.toggle('selected', checked);
        });
        updateBatchActionBar();
      });
    });

    // 4. Download Quick-button
    gallery.querySelectorAll('.op-quick-dl').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        pullRemoteFile(btn.dataset.path, btn.dataset.name, btn.dataset.size);
      });
    });

    // 5. Delete Quick-button (remove directly in DOM without reloading all items)
    gallery.querySelectorAll('.op-quick-del').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const targetPath = btn.dataset.path;
        const targetName = btn.dataset.name;
        const confirmed = await showConfirmModal({
          title: 'Delete Remote File',
          message: `Delete "${targetName}" from phone?`,
          confirmLabel: 'Delete',
          danger: true
        });
        if (confirmed) {
          const ok = await remoteFsAction('/api/remote-fs/delete', { path: targetPath });
          if (ok) {
            showToast(`Deleted "${targetName}"`, 'info');
            removeDeletedPathsFromUI([targetPath]);
          }
        }
      });
    });
  }

  function removeDeletedPathsFromUI(pathsToRemove) {
    const removeSet = new Set(Array.isArray(pathsToRemove) ? pathsToRemove : [pathsToRemove]);
    if (removeSet.size === 0) return;

    const prevCount = galleryItems.length;
    galleryItems = galleryItems.filter((item) => !removeSet.has(item.path || item.name));
    const removedCount = prevCount - galleryItems.length;
    if (removedCount > 0 && categoryTotal >= removedCount) {
      categoryTotal -= removedCount;
    }
    if (categoryOffset >= removedCount) {
      categoryOffset -= removedCount;
    }

    removeSet.forEach((p) => selectedFilePaths.delete(p));
    updateBatchActionBar();

    const gallery = document.getElementById('op-gallery-container');
    if (gallery) {
      gallery.querySelectorAll('.op-file-card').forEach((card) => {
        if (removeSet.has(card.dataset.path)) {
          card.remove();
        }
      });

      gallery.querySelectorAll('.op-date-section').forEach((section) => {
        const remainingCards = section.querySelectorAll('.op-file-card').length;
        if (remainingCards === 0) {
          section.remove();
        } else {
          const countEl = section.querySelector('.op-date-count');
          if (countEl) countEl.textContent = String(remainingCards);
        }
      });

      const metaEl = gallery.querySelector('.op-load-more-meta');
      const loadBtn = document.getElementById('btn-load-more-files');
      if (metaEl && loadBtn) {
        const remaining = Math.max(0, categoryTotal - galleryItems.length);
        if (remaining > 0) {
          metaEl.textContent = `Showing ${galleryItems.length} of ${categoryTotal}`;
          loadBtn.textContent = `Load more (${remaining} left)`;
        } else {
          const wrap = gallery.querySelector('.op-load-more-wrap');
          if (wrap) wrap.remove();
        }
      }

      if (gallery.querySelectorAll('.op-file-card').length === 0) {
        if (activeCategory !== 'all' && categoryTotal > 0) {
          loadCategory(activeCategory);
        } else {
          gallery.innerHTML = `
            <div class="op-empty-card">
              ${icon('folder', 40, 1.8)}
              <h3>Nothing here</h3>
              <p>Your phone has no files of this type.</p>
            </div>
          `;
        }
      }
    }

    const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
    if (peer) updateCategoryCounts(peer);
  }

  function setCardSelectionState(card, selected) {
    const p = card.dataset.path;
    if (selected) selectedFilePaths.add(p);
    else selectedFilePaths.delete(p);
    card.classList.toggle('selected', selected);
    const chk = card.querySelector('.op-card-checkbox');
    if (chk) chk.checked = selected;
  }
  function updateBatchActionBar() {
    const bar = document.getElementById('batch-actions-bar');
    const selectAllChk = document.getElementById('chk-select-all');
    const labelText = document.getElementById('select-all-label');
    const count = selectedFilePaths.size;

    if (count > 0) {
      if (bar) bar.style.display = 'flex';
      if (labelText) labelText.textContent = `${count} selected`;
      if (selectAllChk) selectAllChk.checked = (count === galleryItems.length && galleryItems.length > 0);
    } else {
      if (bar) bar.style.display = 'none';
      if (labelText) labelText.textContent = 'Select all';
      if (selectAllChk) selectAllChk.checked = false;
    }
  }

  // Select all checkbox
  const chkSelectAll = document.getElementById('chk-select-all');
  if (chkSelectAll) {
    chkSelectAll.addEventListener('change', () => {
      const checked = chkSelectAll.checked;
      selectedFilePaths.clear();
      document.querySelectorAll('.op-card-checkbox').forEach((chk) => {
        chk.checked = checked;
        if (checked) selectedFilePaths.add(chk.dataset.path);
        const card = chk.closest('.op-file-card');
        if (card) card.classList.toggle('selected', checked);
      });
      document.querySelectorAll('.op-date-checkbox').forEach((chk) => {
        chk.checked = checked;
      });
      updateBatchActionBar();
    });
  }

  async function runWithConcurrency(items, limit, worker) {
    const queue = Array.from(items);
    const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        await worker(next);
      }
    });
    await Promise.all(workers);
  }

  // Batch Download
  const btnBatchDownload = document.getElementById('btn-batch-download');
  if (btnBatchDownload) {
    btnBatchDownload.addEventListener('click', async () => {
      const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
      if (!peer || selectedFilePaths.size === 0) return;
      btnBatchDownload.disabled = true;
      btnBatchDownload.textContent = 'Downloading...';
      await runWithConcurrency(Array.from(selectedFilePaths), 3, async (p) => {
        const item = galleryItems.find((i) => i.path === p);
        const name = item ? item.name : p.split(/[\\/]/).pop();
        const size = item ? item.size : 0;
        await pullRemoteFile(p, name, size);
      });
      btnBatchDownload.disabled = false;
      btnBatchDownload.textContent = 'Download';
      selectedFilePaths.clear();
      updateBatchActionBar();
    });
  }

  // Batch Delete
  const btnBatchDelete = document.getElementById('btn-batch-delete');
  if (btnBatchDelete) {
    btnBatchDelete.addEventListener('click', async () => {
      if (selectedFilePaths.size === 0) return;
      const confirmed = await showConfirmModal({
        title: 'Delete Selected Files',
        message: `Delete ${selectedFilePaths.size} selected file(s) from phone?`,
        confirmLabel: 'Delete All',
        danger: true
      });
      if (confirmed) {
        const targets = Array.from(selectedFilePaths);
        const deleted = [];
        for (const p of targets) {
          const ok = await remoteFsAction('/api/remote-fs/delete', { path: p });
          if (ok) deleted.push(p);
        }
        if (deleted.length > 0) {
          showToast(`Deleted ${deleted.length} file(s)`, 'info');
          removeDeletedPathsFromUI(deleted);
        }
      }
    });
  }

  // Category counts updating (Single fast HTTP request including bluetooth)
  async function updateCategoryCounts(peer) {
    if (!peer) return;
    try {
      const res = await fetch(`/api/remote-category-counts?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}`);
      const data = await res.json();
      const cats = ['images', 'videos', 'audio', 'documents', 'archives', 'apks', 'whatsapp', 'downloads', 'bluetooth'];
      cats.forEach((c) => {
        const countEl = document.getElementById(`count-${c}`);
        if (countEl && typeof data[c] === 'number') {
          countEl.textContent = String(data[c]);
        }
      });
      if (typeof data.hasAllFilesAccess === 'boolean') {
        updateAccessNotice(data.hasAllFilesAccess);
      }
    } catch (err) {
      console.warn('Failed to load category counts:', err);
    }
  }

  // Bind Category Sub-sidebar Buttons
  document.querySelectorAll('.op-category-pill, .op-cat-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      loadCategory(btn.dataset.cat);
    });
  });

  // Collapsible Group Headers in Category Sidebar
  document.querySelectorAll('.op-group-header').forEach((hdr) => {
    hdr.addEventListener('click', () => {
      const toggleTarget = hdr.dataset.toggle;
      const body = document.getElementById(`group-${toggleTarget}-body`);
      if (body) {
        const isHidden = body.style.display === 'none';
        body.style.display = isHidden ? 'flex' : 'none';
        const chevron = hdr.querySelector('.op-group-chevron');
        if (chevron) chevron.textContent = isHidden ? '\u2304' : '\u203A';
      }
    });
  });

  // Refresh files button
  const btnRefreshFiles = document.getElementById('btn-refresh-files');
  if (btnRefreshFiles) {
    btnRefreshFiles.addEventListener('click', () => {
      loadCategory(activeCategory);
    });
  }

  // View Mode Toggles (Grid vs List)
  const btnViewGrid = document.getElementById('btn-view-grid');
  const btnViewList = document.getElementById('btn-view-list');
  const galleryContainer = document.getElementById('op-gallery-container');

  if (btnViewGrid && btnViewList) {
    btnViewGrid.addEventListener('click', () => {
      btnViewGrid.classList.add('active');
      btnViewList.classList.remove('active');
      if (galleryContainer) galleryContainer.classList.remove('op-gallery-list-view');
    });

    btnViewList.addEventListener('click', () => {
      btnViewList.classList.add('active');
      btnViewGrid.classList.remove('active');
      if (galleryContainer) galleryContainer.classList.add('op-gallery-list-view');
    });
  }

  // ========================================================
  // + IMPORT FILES (DIRECT STREAMING TO PHONE)
  // ========================================================

  const btnImport = document.getElementById('btn-import-files');
  const importInput = document.getElementById('op-import-file-input');

  if (btnImport && importInput) {
    btnImport.addEventListener('click', async () => {
      const targetPeer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
      if (!targetPeer) {
        showToast('Please pair or connect your phone first before importing files.', 'warning');
        switchView('pair');
        return;
      }

      if (window.electronAPI && typeof window.electronAPI.selectFiles === 'function') {
        const files = await window.electronAPI.selectFiles();
        if (files && files.length > 0) {
          sendFilesDirectlyToPeer(targetPeer, files);
        }
      } else {
        importInput.click();
      }
    });

    importInput.addEventListener('change', () => {
      const targetPeer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
      if (targetPeer && importInput.files.length > 0) {
        sendFilesDirectlyToPeer(targetPeer, importInput.files);
        importInput.value = '';
      }
    });
  }

  // ========================================================
  // ALL FILES (REMOTE DIRECTORY LISTING)
  // ========================================================

  async function loadRemoteDirectory(path) {
    const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
    if (!peer) return;

    const gallery = document.getElementById('op-gallery-container');
    const pathText = document.getElementById('hero-path-text');
    const btnUp = document.getElementById('btn-hero-path-up');
    if (gallery) gallery.innerHTML = '<div class="op-empty-card"><div class="op-spinner"></div><p>Loading folder…</p></div>';

    try {
      const res = await fetch(`/api/remote-fs/list?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&path=${encodeURIComponent(path || '')}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to list directory');
      heroRemotePath = data.currentPath || '';
      heroParentPath = data.parentPath || null;
      if (pathText) pathText.textContent = heroRemotePath || '/';
      if (btnUp) btnUp.disabled = !heroParentPath;
      updateAccessNotice(data.hasAllFilesAccess);
      const entries = data.entries || [];
      galleryItems = entries.filter((e) => !e.isDirectory);
      categoryTotal = galleryItems.length;
      renderDateGroupedGallery(entries, peer);
    } catch (err) {
      if (gallery) {
        gallery.innerHTML = `<div class="op-empty-card"><p style="color: var(--danger);">Failed: ${escapeHtml(err.message)}</p></div>`;
      }
    }
  }

  const btnPathUp = document.getElementById('btn-hero-path-up');
  if (btnPathUp) {
    btnPathUp.addEventListener('click', () => {
      if (heroParentPath) {
        loadRemoteDirectory(heroParentPath);
      }
    });
  }

  const btnPathRefresh = document.getElementById('btn-hero-path-refresh');
  if (btnPathRefresh) {
    btnPathRefresh.addEventListener('click', () => loadRemoteDirectory(heroRemotePath));
  }

  // ========================================================
  // LIGHTBOX FULLSCREEN PREVIEW
  // ========================================================

  function openLightbox(item, peer) {
    currentLightboxItem = item;
    const modal = document.getElementById('modal-lightbox');
    const titleEl = document.getElementById('lightbox-filename');
    const sizeEl = document.getElementById('lightbox-filesize');
    const bodyEl = document.getElementById('lightbox-media-container');
    const btnDl = document.getElementById('btn-lightbox-download');
    const btnDel = document.getElementById('btn-lightbox-delete');
    if (btnDl) btnDl.style.display = '';
    if (btnDel) btnDel.style.display = '';

    if (titleEl) titleEl.textContent = item.name;
    if (sizeEl) sizeEl.textContent = formatBytes(item.size);

    const streamUrl = `/api/remote-fs/stream?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&path=${encodeURIComponent(item.path)}`;

    if (isVideo(item.name)) {
      if (bodyEl) bodyEl.innerHTML = `<video src="${escapeHtml(streamUrl)}" controls autoplay style="max-width: 100%; max-height: 75vh; border-radius: 8px;"></video>`;
    } else if (isImage(item.name)) {
      if (bodyEl) bodyEl.innerHTML = `<img src="${escapeHtml(streamUrl)}" alt="${escapeHtml(item.name)}" style="max-width: 100%; max-height: 75vh; border-radius: 8px;">`;
    } else {
      if (bodyEl) bodyEl.innerHTML = `<div style="padding: 40px; color: #ffffff; text-align: center;">${icon(remoteEntryIcon(item), 64, 1.8)}<p style="margin-top: 14px;">${escapeHtml(item.name)}</p></div>`;
    }

    if (modal) modal.style.display = 'flex';
  }

  function closeLightbox() {
    const modal = document.getElementById('modal-lightbox');
    if (modal) modal.style.display = 'none';
    const bodyEl = document.getElementById('lightbox-media-container');
    if (bodyEl) bodyEl.innerHTML = '';
    currentLightboxItem = null;
  }

  const btnCloseLightbox = document.getElementById('btn-lightbox-close');
  if (btnCloseLightbox) btnCloseLightbox.addEventListener('click', closeLightbox);

  const btnDlLightbox = document.getElementById('btn-lightbox-download');
  if (btnDlLightbox) {
    btnDlLightbox.addEventListener('click', () => {
      const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
      if (currentLightboxItem && peer) {
        pullRemoteFile(currentLightboxItem.path, currentLightboxItem.name, currentLightboxItem.size);
      }
    });
  }

  const btnDelLightbox = document.getElementById('btn-lightbox-delete');
  if (btnDelLightbox) {
    btnDelLightbox.addEventListener('click', async () => {
      if (currentLightboxItem) {
        const confirmed = await showConfirmModal({
          title: 'Delete Photo',
          message: `Delete "${currentLightboxItem.name}" from phone?`,
          confirmLabel: 'Delete',
          danger: true
        });
        if (confirmed) {
          const targetPath = currentLightboxItem.path;
          const targetName = currentLightboxItem.name;
          const ok = await remoteFsAction('/api/remote-fs/delete', { path: targetPath });
          if (ok) {
            showToast(`Deleted "${targetName}"`, 'info');
            closeLightbox();
            removeDeletedPathsFromUI([targetPath]);
          }
        }
      }
    });
  }

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (isContextMenuOpen()) {
        closeContextMenu();
        return;
      }
      closeLightbox();
    }
  });

  // ========================================================
  // LIVE PEER CONNECTION & PAIRING
  // ========================================================

  async function updateLiveStatus() {
    try {
      const res = await fetch('/api/live/status');
      const data = await res.json();

      if (data.connected && data.peer) {
        connectedLivePeer = data.peer;

        // Update UI elements
        const nameEl = document.getElementById('op-connected-device-name');
        if (nameEl) nameEl.textContent = data.peer.displayName || 'Connected Device';

        const treeConnected = document.getElementById('op-device-tree-connected');
        if (treeConnected) treeConnected.style.display = 'flex';
        const unconnPrompt = document.getElementById('op-unconnected-prompt');
        if (unconnPrompt) unconnPrompt.style.display = 'none';

        const clipTag = document.getElementById('op-clip-tag');
        if (clipTag) {
          clipTag.textContent = data.clipboardSync ? 'On' : 'Off';
          clipTag.classList.toggle('is-off', !data.clipboardSync);
        }
        const clipBtnText = document.getElementById('btn-hero-clip-text');
        if (clipBtnText) clipBtnText.textContent = data.clipboardSync ? 'Pause sync' : 'Resume sync';
        const liveBadge = document.querySelector('.op-badge-live');
        if (liveBadge) {
          liveBadge.textContent = data.clipboardSync ? 'Syncing' : 'Paused';
          liveBadge.classList.toggle('is-off', !data.clipboardSync);
        }

        if (!selectedPeer && connectedLivePeer) {
          selectPeer(connectedLivePeer);
        } else {
          renderRecipientChips();
        }

        if (currentView === 'pair') {
          switchView('files');
        }
      } else {
        const previousLive = connectedLivePeer;
        connectedLivePeer = null;
        if (selectedPeer && previousLive && selectedPeer.deviceId === previousLive.deviceId && !peers.some((p) => p.deviceId === selectedPeer.deviceId)) {
          selectPeer(null);
        } else {
          renderRecipientChips();
        }
        const treeConnected = document.getElementById('op-device-tree-connected');
        if (treeConnected) treeConnected.style.display = 'none';
        const unconnPrompt = document.getElementById('op-unconnected-prompt');
        if (unconnPrompt) unconnPrompt.style.display = 'flex';
        if (currentView === 'files') {
          switchView('pair');
        }
      }
    } catch (err) {
      console.warn('Failed to refresh live status:', err);
    }
  }

  async function connectToPeerLive(peer) {
    try {
      const name = (peer && (peer.displayName || peer.address)) || 'device';
      showToast(`Connecting to ${name}… Approve on phone if prompted`, 'info');
      const res = await fetch('/api/live/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peer })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        await updateLiveStatus();
        switchView('files');
      } else {
        showToast(data.error || `Couldn't connect to ${name}`, 'error');
      }
    } catch (err) {
      console.error('Live connect failed', err);
      showToast(`Couldn't connect: ${err.message}`, 'error');
    }
  }

  async function disconnectPeerLive() {
    try {
      await fetch('/api/live/disconnect', { method: 'POST' });
      offlineConnected = false;
      await updateLiveStatus();
      if (currentView === 'files' || currentView === 'clipboard') {
        switchView('pair');
      }
      showToast('Disconnected from device', 'info');
    } catch (err) {
      console.error('Live disconnect failed', err);
      showToast(`Couldn't disconnect: ${err.message}`, 'error');
    }
  }

  async function toggleLiveClipboard() {
    try {
      await fetch('/api/live/toggle-clipboard', { method: 'POST' });
      await updateLiveStatus();
    } catch (err) {
      console.error('Toggle clipboard failed', err);
    }
  }

  const btnHeroClip = document.getElementById('btn-hero-clip');
  if (btnHeroClip) {
    btnHeroClip.addEventListener('click', toggleLiveClipboard);
  }

  [
    'btn-hero-disconnect',
    'btn-sidebar-disconnect',
    'btn-canvas-disconnect',
    'btn-clipboard-disconnect'
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', disconnectPeerLive);
  });

  // ========================================================
  // SELF DEVICE & PAIRING QR/PIN
  // ========================================================

  async function loadSelfInfo() {
    try {
      const res = await fetch('/api/self');
      const data = await res.json();
      lastSelfInfo = data;

      const selfNameEl = document.getElementById('self-name');
      if (selfNameEl) selfNameEl.textContent = data.displayName || 'PC Device';
      const opProfileUser = document.getElementById('op-profile-username');
      if (opProfileUser) opProfileUser.textContent = (data.displayName || 'This PC').replace(/\s*\(PC\)$/i, '');

      const infoHost = document.getElementById('info-hostname');
      if (infoHost) infoHost.textContent = data.displayName;
      const inputName = document.getElementById('input-device-name');
      if (inputName && document.activeElement !== inputName) {
        inputName.value = data.displayName || '';
      }
      const infoIp = document.getElementById('info-ip');
      if (infoIp) infoIp.textContent = data.address;
      const infoFolder = document.getElementById('info-folder');
      if (infoFolder) infoFolder.textContent = data.storageDir || 'Downloads/LocalShare';

      // 6-digit PIN & SVG QR Code
      const pinDisplay = document.getElementById('pairing-code-display');
      if (pinDisplay && data.pairingCode) {
        pinDisplay.textContent = data.pairingCode;
      }

      const qrBox = document.getElementById('qr-code-box');
      if (qrBox && data.qrSvg) {
        qrBox.innerHTML = data.qrSvg;
      }
    } catch (err) {
      console.warn('Failed to load self device info:', err);
    }
  }

  // Copy 6-digit PIN
  const btnCopyCode = document.getElementById('btn-copy-code');
  if (btnCopyCode) {
    btnCopyCode.addEventListener('click', () => {
      const pin = document.getElementById('pairing-code-display').textContent;
      navigator.clipboard.writeText(pin).then(() => {
        btnCopyCode.textContent = 'Copied';
        setTimeout(() => { btnCopyCode.textContent = 'Copy'; }, 2000);
      });
    });
  }

  // ========================================================
  // PEERS & DISCOVERY
  // ========================================================

  async function loadPeers() {
    try {
      const res = await fetch('/api/peers');
      peers = await res.json();
      renderPeers();
      renderRadar();
      renderRecipientChips();
    } catch (err) {
      console.warn('Failed to load peers:', err);
    }
  }

  function renderPeers() {
    const list = document.getElementById('devices-list');
    if (!list) return;

    if (peers.length === 0) {
      list.innerHTML = `
        <div class="op-empty-card" style="padding: 24px;">
          ${icon('radar', 28, 1.8)}
          <h3>Looking for devices…</h3>
          <p>Open LocalShare on your phone and make sure it's on the same Wi-Fi as this PC.</p>
        </div>
      `;
      return;
    }

    list.innerHTML = peers.map((p) => `
      <div class="op-device-card" data-device-id="${escapeHtml(p.deviceId)}">
        <div class="op-device-avatar-circle">${getPlatformIcon(p.platform)}</div>
        <div class="op-device-meta-info">
          <h4 class="op-device-main-title">${escapeHtml(p.displayName)}</h4>
          <p class="op-device-ip-sub">${escapeHtml(p.address)}:${escapeHtml(String(p.port || 53318))} • ${escapeHtml(p.platform)}</p>
        </div>
        <div style="display: flex; gap: 8px;">
          <button class="op-btn-primary op-btn-sm btn-connect-peer" data-device-id="${escapeHtml(p.deviceId)}">Connect</button>
          <button class="op-btn-secondary op-btn-sm btn-send-peer" data-device-id="${escapeHtml(p.deviceId)}">Send</button>
        </div>
      </div>
    `).join('');

    list.querySelectorAll('.btn-connect-peer').forEach((btn) => {
      btn.addEventListener('click', () => {
        const peer = peers.find((p) => p.deviceId === btn.dataset.deviceId);
        if (peer) connectToPeerLive(peer);
      });
    });

    list.querySelectorAll('.btn-send-peer').forEach((btn) => {
      btn.addEventListener('click', () => {
        const peer = peers.find((p) => p.deviceId === btn.dataset.deviceId);
        if (peer) {
          selectPeer(peer);
          switchView('share');
        }
      });
    });
  }

  // Scan Network Button
  const btnScan = document.getElementById('btn-scan');
  if (btnScan) {
    btnScan.addEventListener('click', async () => {
      btnScan.disabled = true;
      btnScan.innerHTML = '<span>Scanning…</span>';
      await fetch('/api/scan', { method: 'POST' });
      setTimeout(() => {
        btnScan.disabled = false;
        btnScan.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="2"/><path d="M12 12l6.4-6.4"/></svg><span>Scan</span>`;
        loadPeers();
      }, 2000);
    });
  }

  // Manual IP Modal
  const modalManual = document.getElementById('modal-manual');
  const btnManual = document.getElementById('btn-manual');
  const btnCancelManual = document.getElementById('btn-cancel-manual');
  const btnConfirmManual = document.getElementById('btn-confirm-manual');

  if (btnManual && modalManual) {
    btnManual.addEventListener('click', () => modalManual.classList.add('active'));
  }
  if (btnCancelManual && modalManual) {
    btnCancelManual.addEventListener('click', () => modalManual.classList.remove('active'));
  }
  if (btnConfirmManual && modalManual) {
    btnConfirmManual.addEventListener('click', async () => {
      const ip = document.getElementById('manual-ip-input').value.trim();
      const port = document.getElementById('manual-port-input').value.trim();
      const name = document.getElementById('manual-name-input').value.trim();
      if (ip) {
        await fetch('/api/manual-peer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ip, port, name })
        });
        modalManual.classList.remove('active');
        loadPeers();
      }
    });
  }

  // ========================================================
  // LIVE CLIPBOARD SYNC
  // ========================================================

  async function loadClipboardHistory() {
    try {
      const res = await fetch('/api/clipboard-history');
      if (!res.ok) return;
      const history = await res.json();
      lastClipboardHistory = Array.isArray(history) ? history : [];
      const countEl = document.getElementById('clipboard-history-count');
      if (countEl) countEl.textContent = history.length === 1 ? '1 item' : `${history.length} items`;

      const listEl = document.getElementById('drawer-clip-list');
      if (!listEl) return;

      if (!history || history.length === 0) {
        listEl.innerHTML = '<p class="op-empty-text">Nothing yet. Copy text on either device and it shows up here.</p>';
        return;
      }

      listEl.innerHTML = history.map((item, idx) => `
        <div class="op-clip-item" data-index="${idx}">
          <span class="op-clip-text">${escapeHtml(item.text)}</span>
          <button class="op-clip-copy-btn" data-clip="${escapeHtml(item.text)}">Copy</button>
        </div>
      `).join('');

      listEl.querySelectorAll('.op-clip-copy-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          navigator.clipboard.writeText(btn.dataset.clip).then(() => {
            const orig = btn.textContent;
            btn.textContent = 'Copied';
            setTimeout(() => { btn.textContent = orig; }, 1500);
          });
        });
      });
    } catch (err) {
      console.warn('Failed to load clipboard history:', err);
    }
  }

  const btnSendClipboard = document.getElementById('btn-send-clipboard');
  const clipSendInput = document.getElementById('clip-send-input');
  if (btnSendClipboard && clipSendInput) {
    btnSendClipboard.addEventListener('click', async () => {
      const text = clipSendInput.value.trim();
      const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
      if (!text || !peer) return;

      try {
        const res = await fetch('/api/remote-clipboard/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ip: peer.address, port: peer.port || 53318, text })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        clipSendInput.value = '';
        btnSendClipboard.textContent = 'Sent';
        setTimeout(() => { btnSendClipboard.textContent = 'Send to phone'; }, 1500);
      } catch (err) {
        showToast(`Failed to push clipboard: ${err.message}`, 'error');
      }
    });
  }

  // ========================================================
  // FILE TRANSFERS & STREAMING
  // ========================================================

  async function sendFilesDirectlyToPeer(peer, files) {
    if (!peer || !files || files.length === 0) return;
    const getPath = (f) => {
      if (f.path) return f.path;
      if (window.electronAPI && typeof window.electronAPI.getPathForFile === 'function') {
        return window.electronAPI.getPathForFile(f) || '';
      }
      return '';
    };
    // Register real dropped/picked File objects with the main process before
    // the control API will read them from disk.
    if (window.electronAPI && typeof window.electronAPI.stageFiles === 'function') {
      const realFiles = Array.from(files).filter((f) => typeof File !== 'undefined' && f instanceof File);
      if (realFiles.length > 0) {
        try {
          await window.electronAPI.stageFiles(realFiles);
        } catch (err) {
          showToast(`Couldn't read the selected files: ${err.message}`, 'error');
          return;
        }
      }
    }
    const filePayloads = Array.from(files).map((f) => ({
      path: getPath(f),
      name: f.name,
      size: f.size
    }));
    if (filePayloads.some((f) => !f.path)) {
      showToast('Some files could not be read from disk. Try adding them again.', 'error');
      return;
    }

    try {
      const res = await fetch('/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peer, files: filePayloads })
      });
      if (res.ok) {
        switchView('transfers');
      } else {
        const data = await res.json().catch(() => ({}));
        showToast(`Couldn't start the transfer: ${data.error || `HTTP ${res.status}`}`, 'error');
      }
    } catch (err) {
      console.error('Send files failed:', err);
      showToast(`Couldn't start the transfer: ${err.message}`, 'error');
    }
  }

  async function pullRemoteFile(path, name, size) {
    const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
    if (!peer) return;
    try {
      const res = await fetch('/api/remote-fs/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: peer.address, port: peer.port, path, name, size: Number(size) })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Pull failed');
      showToast(`Saved "${name}" to Downloads/LocalShare`, 'success');
    } catch (err) {
      showToast(`Download failed: ${err.message}`, 'error');
    }
  }

  function openLocalPreview(item) {
    currentLightboxItem = null;
    const modal = document.getElementById('modal-lightbox');
    const titleEl = document.getElementById('lightbox-filename');
    const sizeEl = document.getElementById('lightbox-filesize');
    const bodyEl = document.getElementById('lightbox-media-container');
    const btnDl = document.getElementById('btn-lightbox-download');
    const btnDel = document.getElementById('btn-lightbox-delete');

    if (titleEl) titleEl.textContent = item.name;
    if (sizeEl) sizeEl.textContent = formatBytes(item.size || 0);
    if (btnDl) btnDl.style.display = 'none';
    if (btnDel) btnDel.style.display = 'none';

    const localUrl = `/api/received/file?path=${encodeURIComponent(item.path)}`;
    if (isVideo(item.name)) {
      if (bodyEl) bodyEl.innerHTML = `<video src="${escapeHtml(localUrl)}" controls autoplay style="max-width: 100%; max-height: 75vh; border-radius: 8px;"></video>`;
    } else if (isImage(item.name)) {
      if (bodyEl) bodyEl.innerHTML = `<img src="${escapeHtml(localUrl)}" alt="${escapeHtml(item.name)}" style="max-width: 100%; max-height: 75vh; border-radius: 8px;">`;
    } else {
      if (bodyEl) bodyEl.innerHTML = `<div style="padding: 40px; color: #ffffff; text-align: center;">${icon(fileKindIcon(item.name), 64, 1.8)}<p style="margin-top: 14px;">${escapeHtml(item.name)}</p></div>`;
    }
    if (modal) modal.style.display = 'flex';
  }

  async function remoteFsAction(endpoint, payload) {
    const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
    if (!peer) return false;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: peer.address, port: peer.port, ...payload })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Operation failed');
      }
      return true;
    } catch (err) {
      console.error('Remote action failed:', err);
      showToast(`Operation failed: ${err.message}`, 'error');
      return false;
    }
  }

  function computeTransferDisplay(t) {
    const status = String(t.status || '');
    const isDone = status === 'completed';
    const isFailed = status === 'failed' || status === 'rejected' || status === 'cancelled';
    const isActive = !isDone && !isFailed;
    const isReceive = t.direction === 'receive' || String(t.id || '').startsWith('pull-');
    const pct = Math.max(0, Math.min(100, Math.round(Number(t.progress) || 0)));
    const names = Array.isArray(t.files) && t.files.length > 0 ? t.files : ['File'];
    const title = names.length > 1 ? `${names[0]} and ${names.length - 1} more` : names[0];
    let label;
    if (isDone) label = isReceive ? 'Received' : 'Sent';
    else if (isFailed) label = status === 'failed' ? 'Failed' : status.charAt(0).toUpperCase() + status.slice(1);
    else if (status === 'connecting' || status === 'queued' || status === 'pending') label = 'Waiting';
    else label = `${pct}%`;
    const stateClass = isDone ? 'is-done' : isFailed ? 'is-failed' : 'is-active';
    const speed = isActive && Number(t.speed) > 0 ? `<span class="op-meta-sep">·</span><span>${formatBytes(Number(t.speed))}/s</span>` : '';
    const sizes = isDone
      ? formatBytes(Number(t.totalBytes) || 0)
      : `${formatBytes(Number(t.bytesTransferred) || 0)} of ${formatBytes(Number(t.totalBytes) || 0)}`;
    const metaHtml = `<span>${isReceive ? 'From' : 'To'} ${escapeHtml(t.peer || 'device')}</span><span class="op-meta-sep">·</span><span>${sizes}</span>${speed}<span class="op-meta-end">${escapeHtml(formatRelativeTime(t.startTime))}</span>`;
    return { isDone, isFailed, isActive, isReceive, pct, names, title, label, stateClass, metaHtml };
  }

  function renderTransferRowHtml(t) {
    const d = computeTransferDisplay(t);
    const savedPath = t.savedPath || '';
    const canPreview = d.isDone && Boolean(savedPath);
    const thumbHtml = canPreview && isImage(d.names[0])
      ? `<img class="op-transfer-thumb" src="${escapeHtml(`/api/received/file?path=${encodeURIComponent(savedPath)}`)}" alt="${escapeHtml(d.names[0])}" loading="lazy" />`
      : `<div class="op-transfer-icon">${icon(d.isReceive ? 'download' : 'upload', 16, 2)}</div>`;
    const actionHtml = canPreview
      ? `<button class="op-btn-secondary op-btn-sm btn-preview-transfer" data-path="${escapeHtml(savedPath)}" data-name="${escapeHtml(d.names[0])}" data-size="${escapeHtml(String(t.totalBytes || 0))}">${isImage(d.names[0]) || isVideo(d.names[0]) ? 'Preview' : 'Open'}</button>`
      : `<span class="op-status-chip ${d.stateClass}">${escapeHtml(d.label)}</span>`;
    return `
      <div class="op-transfer-row ${d.stateClass}" data-id="${escapeHtml(String(t.id || ''))}" data-path="${escapeHtml(savedPath)}" data-name="${escapeHtml(d.names[0])}" data-size="${escapeHtml(String(t.totalBytes || 0))}">
        ${thumbHtml}
        <div class="op-transfer-main">
          <div class="op-transfer-top">
            <span class="op-transfer-name" title="${escapeHtml(d.names.join(', '))}">${escapeHtml(d.title)}</span>
            ${actionHtml}
          </div>
          ${d.isDone ? '' : `<div class="op-progress"><div class="op-progress-fill" style="width: ${d.pct}%;"></div></div>`}
          <div class="op-transfer-meta">${d.metaHtml}</div>
        </div>
      </div>
    `;
  }

  function bindTransferRowHandlers(container) {
    container.querySelectorAll('.btn-preview-transfer').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const filePath = btn.dataset.path;
        const fileName = btn.dataset.name;
        const fileSize = Number(btn.dataset.size || 0);
        if (isImage(fileName) || isVideo(fileName)) {
          openLocalPreview({ path: filePath, name: fileName, size: fileSize });
        } else if (window.electronAPI && typeof window.electronAPI.showInFolder === 'function') {
          await window.electronAPI.showInFolder(filePath);
        } else {
          await fetch('/api/open-file', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filePath })
          });
        }
      });
    });
  }

  function renderTransfersList() {
    const list = document.getElementById('transfers-list');
    const badge = document.getElementById('transfers-badge');
    if (badge) badge.textContent = String(lastTransfers.length);
    if (!list) return;
    if (lastTransfers.length === 0) {
      list.innerHTML = `
        <div class="op-empty-card">
          ${icon('transfers', 36, 1.7)}
          <h3>No transfers yet</h3>
          <p>Files you send or receive show up here with live progress.</p>
        </div>
      `;
      return;
    }
    list.innerHTML = `<div class="op-transfer-list">${lastTransfers.map(renderTransferRowHtml).join('')}</div>`;
    bindTransferRowHandlers(list);
    applyLocalSearchFilter();
  }

  function upsertTransferInUI(transfer) {
    if (!transfer || !transfer.id) {
      loadTransfers();
      return;
    }
    const idx = lastTransfers.findIndex((t) => String(t.id) === String(transfer.id));
    if (idx >= 0) lastTransfers[idx] = transfer;
    else {
      lastTransfers.unshift(transfer);
      if (lastTransfers.length > 100) lastTransfers.length = 100;
    }

    const badge = document.getElementById('transfers-badge');
    if (badge) badge.textContent = String(lastTransfers.length);

    if (currentView !== 'transfers') return;
    const list = document.getElementById('transfers-list');
    if (!list) return;
    const existingRow = Array.from(list.querySelectorAll('.op-transfer-row')).find((el) => el.dataset.id === String(transfer.id));
    const d = computeTransferDisplay(transfer);
    if (existingRow && d.isActive && existingRow.classList.contains('is-active')) {
      const fill = existingRow.querySelector('.op-progress-fill');
      if (fill) fill.style.width = `${d.pct}%`;
      const chip = existingRow.querySelector('.op-status-chip');
      if (chip) chip.textContent = d.label;
      const meta = existingRow.querySelector('.op-transfer-meta');
      if (meta) meta.innerHTML = d.metaHtml;
      return;
    }
    renderTransfersList();
  }

  async function loadTransfers() {
    try {
      const res = await fetch('/api/transfers');
      const transfers = await res.json();
      lastTransfers = Array.isArray(transfers) ? transfers : [];
      renderTransfersList();
    } catch (err) {
      console.warn('Failed to load transfers:', err);
    }
  }

  async function loadReceivedFiles() {
    try {
      const res = await fetch('/api/received');
      const files = await res.json();
      lastReceivedFiles = Array.isArray(files) ? files : [];
      const grid = document.getElementById('received-list');
      if (!grid) return;

      if (files.length === 0) {
        grid.innerHTML = `
          <div class="op-empty-card">
            ${icon('folder', 36, 1.7)}
            <h3>Nothing received yet</h3>
            <p>Files your devices send to this PC are saved here.</p>
          </div>
        `;
        return;
      }

      grid.innerHTML = `<div class="op-received-list">${files.map((f) => {
        const previewTile = isImage(f.name)
          ? `<img class="op-transfer-thumb" src="${escapeHtml(`/api/received/file?path=${encodeURIComponent(f.path)}`)}" alt="${escapeHtml(f.name)}" loading="lazy" />`
          : `<div class="op-file-tile">${icon(fileKindIcon(f.name), 16, 1.9)}</div>`;
        const canPreviewMedia = isImage(f.name) || isVideo(f.name);
        return `
          <div class="op-received-row" data-path="${escapeHtml(f.path)}" data-name="${escapeHtml(f.name)}" data-size="${escapeHtml(String(f.size || 0))}">
            ${previewTile}
            <div class="op-received-info">
              <div class="op-received-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
              <div class="op-received-meta">${formatBytes(f.size)} · ${escapeHtml(formatRelativeTime(f.receivedAt))}</div>
            </div>
            ${canPreviewMedia ? `<button class="op-btn-secondary op-btn-sm btn-preview-rcvd-file" data-path="${escapeHtml(f.path)}" data-name="${escapeHtml(f.name)}" data-size="${escapeHtml(String(f.size || 0))}">Preview</button>` : ''}
            <button class="op-btn-secondary op-btn-sm btn-open-rcvd-file" data-path="${escapeHtml(f.path)}">Show in folder</button>
          </div>
        `;
      }).join('')}</div>`;

      grid.querySelectorAll('.btn-preview-rcvd-file').forEach((btn) => {
        btn.addEventListener('click', () => {
          openLocalPreview({
            path: btn.dataset.path,
            name: btn.dataset.name,
            size: Number(btn.dataset.size || 0)
          });
        });
      });

      applyLocalSearchFilter();
      grid.querySelectorAll('.btn-open-rcvd-file').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const filePath = btn.dataset.path;
          if (window.electronAPI && typeof window.electronAPI.showInFolder === 'function') {
            await window.electronAPI.showInFolder(filePath);
          } else {
            await fetch('/api/open-file', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ filePath })
            });
          }
        });
      });
    } catch (err) {
      console.warn('Failed to load received files:', err);
    }
  }

  const btnOpenReceivedFolder = document.getElementById('btn-open-received-folder');
  if (btnOpenReceivedFolder) {
    btnOpenReceivedFolder.addEventListener('click', () => {
      fetch('/api/open-folder', { method: 'POST' });
    });
  }

  // ========================================================
  // RADAR DISCOVERY
  // ========================================================

  function buildRadarTicks() {
    const container = document.getElementById('radar-ticks');
    if (!container || container.childElementCount > 0) return;
    const ticks = [];
    for (let i = 0; i < 24; i += 1) {
      const major = i % 6 === 0;
      ticks.push(
        `<div class="radar-tick-anchor" style="transform: rotate(${i * 15}deg);">
           <span class="radar-tick${major ? ' major' : ''}" style="height:${major ? 9 : 4}px; margin-top:2px;"></span>
         </div>`
      );
    }
    container.innerHTML = ticks.join('');
  }

  function renderRadar() {
    buildRadarTicks();
    const container = document.getElementById('radar-blips-container');
    if (!container) return;

    container.innerHTML = peers.map((p, idx) => {
      const angle = (idx / Math.max(1, peers.length)) * 2 * Math.PI - Math.PI / 2;
      const radius = 120;
      const x = Math.cos(angle) * radius;
      const y = Math.sin(angle) * radius;
      return `
        <div class="radar-blip" data-device-id="${escapeHtml(p.deviceId)}" style="position: absolute; transform: translate(${x}px, ${y}px); display: flex; flex-direction: column; align-items: center; cursor: pointer;" title="${escapeHtml(p.displayName)}">
          <div class="radar-blip-node">${getPlatformIcon(p.platform)}</div>
          <span style="font-size: 11px; font-weight: 600; color: var(--text-main); background: var(--bg-card); padding: 1px 6px; border-radius: 4px; margin-top: 4px;">
            ${escapeHtml(p.displayName)}
          </span>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.radar-blip').forEach((blip) => {
      blip.addEventListener('click', () => {
        const peer = peers.find((p) => p.deviceId === blip.dataset.deviceId);
        if (peer) connectToPeerLive(peer);
      });
    });

    const peersEl = document.getElementById('telem-peers');
    if (peersEl) peersEl.textContent = String(peers.length);
    applyLocalSearchFilter();
  }

  // ========================================================
  // SHARE HUB (MANUAL STAGING)
  // ========================================================

  function getAvailableRecipients() {
    const combined = Array.isArray(peers) ? [...peers] : [];
    if (connectedLivePeer) {
      const exists = combined.some((p) =>
        (connectedLivePeer.deviceId && p.deviceId === connectedLivePeer.deviceId) ||
        (connectedLivePeer.address && p.address === connectedLivePeer.address)
      );
      if (!exists) {
        combined.unshift(connectedLivePeer);
      }
    }
    return combined;
  }

  function selectPeer(peer) {
    selectedPeer = peer || null;
    const box = document.getElementById('selected-peer-box');
    if (box) {
      if (!selectedPeer) {
        box.innerHTML = '<p style="font-size: 12.5px; color: var(--text-muted);">Select a device below to start sending files.</p>';
      } else {
        const isLive = Boolean(
          connectedLivePeer &&
          ((selectedPeer.deviceId && connectedLivePeer.deviceId === selectedPeer.deviceId) ||
            (selectedPeer.address && connectedLivePeer.address === selectedPeer.address))
        );
        box.innerHTML = `
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <div>
              <strong style="font-size: 14px;">${getPlatformIcon(selectedPeer.platform)} ${escapeHtml(selectedPeer.displayName)}${isLive ? ' <span style="color: var(--success, #22c55e); font-size: 11px; font-weight: 600;">• Connected</span>' : ''}</strong>
              <p style="font-size: 11.5px; color: var(--text-muted);">${escapeHtml(selectedPeer.address)}:${escapeHtml(String(selectedPeer.port || 53318))}</p>
            </div>
            <button class="op-btn-secondary op-btn-sm" id="btn-change-peer">Change</button>
          </div>
        `;
        const btnChange = document.getElementById('btn-change-peer');
        if (btnChange) btnChange.addEventListener('click', () => selectPeer(null));
      }
    }
    renderRecipientChips();
    updateSendButtonState();
  }

  function renderRecipientChips() {
    const list = document.getElementById('recipient-chips');
    if (!list) return;
    const recipients = getAvailableRecipients();
    if (recipients.length === 0) {
      list.innerHTML = '<p style="font-size: 12.5px; color: var(--text-muted);">No devices found yet. Open LocalShare on your phone.</p>';
      return;
    }
    list.innerHTML = recipients.map((p) => {
      const isSelected = Boolean(
        selectedPeer &&
        ((p.deviceId && selectedPeer.deviceId === p.deviceId) ||
          (p.address && selectedPeer.address === p.address))
      );
      const isLive = Boolean(
        connectedLivePeer &&
        ((p.deviceId && connectedLivePeer.deviceId === p.deviceId) ||
          (p.address && connectedLivePeer.address === p.address))
      );
      const label = escapeHtml(p.displayName || p.address || 'Device');
      return `
        <button class="${isSelected ? 'op-btn-primary' : 'op-btn-secondary'} op-btn-sm recipient-chip" data-device-id="${escapeHtml(p.deviceId || '')}" data-address="${escapeHtml(p.address || '')}">
          ${getPlatformIcon(p.platform)} <span>${label}${isLive ? ' • Connected' : ''}</span>
        </button>
      `;
    }).join('');

    list.querySelectorAll('.recipient-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const listNow = getAvailableRecipients();
        const p = listNow.find((peer) =>
          (btn.dataset.deviceId && peer.deviceId === btn.dataset.deviceId) ||
          (btn.dataset.address && peer.address === btn.dataset.address)
        );
        if (p) selectPeer(p);
      });
    });
  }

  function updateSendButtonState() {
    const sendBtn = document.getElementById('btn-send-files');
    if (sendBtn) {
      sendBtn.disabled = !selectedPeer || stagedFiles.length === 0;
    }
  }

  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('file-input');
  const btnBrowse = document.getElementById('btn-browse-files');

  if (btnBrowse && fileInput) {
    btnBrowse.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      addStagedFiles(fileInput.files);
      fileInput.value = '';
    });
  }

  if (dropzone) {
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('drag-over'); });
    dropzone.addEventListener('dragleave', (e) => { e.preventDefault(); dropzone.classList.remove('drag-over'); });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('drag-over');
      addStagedFiles(e.dataTransfer.files);
    });
  }

  function addStagedFiles(fileList) {
    const list = Array.from(fileList || []);
    list.forEach((f) => {
      if (!stagedFiles.some((s) => s.name === f.name && s.size === f.size)) {
        stagedFiles.push(f);
      }
    });
    renderStagedFiles();
  }

  function renderStagedFiles() {
    const countEl = document.getElementById('staged-count');
    const sizeEl = document.getElementById('staged-size');
    const listEl = document.getElementById('staged-list');

    if (countEl) countEl.textContent = String(stagedFiles.length);
    const totalBytes = stagedFiles.reduce((acc, f) => acc + f.size, 0);
    if (sizeEl) sizeEl.textContent = formatBytes(totalBytes);

    if (!listEl) return;
    if (stagedFiles.length === 0) {
      listEl.innerHTML = '<li class="empty-list-notice">No files added yet.</li>';
      updateSendButtonState();
      return;
    }

    listEl.innerHTML = stagedFiles.map((f, idx) => `
      <li class="staged-item" data-idx="${idx}">
        <span class="op-file-tile">${icon(fileKindIcon(f.name), 15, 1.9)}</span>
        <span class="staged-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
        <span class="staged-size">${formatBytes(f.size)}</span>
        <button class="btn-remove-staged" data-idx="${idx}" title="Remove" aria-label="Remove ${escapeHtml(f.name)}">&times;</button>
      </li>
    `).join('');

    listEl.querySelectorAll('.btn-remove-staged').forEach((btn) => {
      btn.addEventListener('click', () => {
        stagedFiles.splice(Number(btn.dataset.idx), 1);
        renderStagedFiles();
      });
    });

    updateSendButtonState();
  }

  const btnSendFiles = document.getElementById('btn-send-files');
  if (btnSendFiles) {
    btnSendFiles.addEventListener('click', async () => {
      if (!selectedPeer || stagedFiles.length === 0) return;
      btnSendFiles.disabled = true;
      btnSendFiles.textContent = 'Sending…';
      try {
        await sendFilesDirectlyToPeer(selectedPeer, stagedFiles);
        stagedFiles = [];
        renderStagedFiles();
      } finally {
        btnSendFiles.textContent = 'Send';
        updateSendButtonState();
      }
    });
  }

  // ========================================================
  // PAIRED DEVICES
  // ========================================================

  function platformLabel(platform) {
    switch (platform) {
      case 'android': return 'Android';
      case 'ios': return 'iPhone';
      case 'desktop': return 'Computer';
      default: return 'Device';
    }
  }

  async function loadPairedDevices() {
    const list = document.getElementById('paired-devices-list');
    const toggle = document.getElementById('chk-auto-accept-paired');
    const keepAliveToggle = document.getElementById('chk-keep-alive');
    const backgroundToggle = document.getElementById('chk-run-in-background');
    try {
      const [res, settingsRes] = await Promise.all([
        fetch('/api/paired-devices'),
        fetch('/api/settings')
      ]);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (toggle) toggle.checked = data.autoAcceptPaired !== false;
      if (settingsRes.ok) {
        const settingsData = await settingsRes.json();
        if (keepAliveToggle) keepAliveToggle.checked = settingsData.keepAlive !== false;
        if (backgroundToggle) backgroundToggle.checked = settingsData.runInBackground !== false;
      }
      if (!list) return;
      const devices = Array.isArray(data.devices) ? data.devices : [];
      lastPairedDevices = devices;
      if (devices.length === 0) {
        list.innerHTML = '<p class="op-empty-text">No paired devices yet. Phones you connect show up here.</p>';
        return;
      }
      list.innerHTML = devices.map((d) => `
        <div class="op-paired-row" data-id="${escapeHtml(d.id)}" data-name="${escapeHtml(d.displayName || 'Unnamed device')}">
          <div class="op-file-tile">${getPlatformIcon(d.platform)}</div>
          <div class="op-received-info">
            <div class="op-received-name">${escapeHtml(d.displayName || 'Unnamed device')}</div>
            <div class="op-received-meta">${escapeHtml(platformLabel(d.platform))} · last seen ${escapeHtml(formatRelativeTime(d.lastSeen))}</div>
          </div>
          <button class="op-btn-secondary op-btn-sm btn-forget-device" data-id="${escapeHtml(d.id)}" data-name="${escapeHtml(d.displayName || 'this device')}">Forget</button>
        </div>
      `).join('');
      list.querySelectorAll('.btn-forget-device').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const ok = await showConfirmModal({
            title: `Forget ${btn.dataset.name}?`,
            message: 'It will need your approval, or the pairing code, to connect again.',
            confirmLabel: 'Forget',
            danger: true
          });
          if (!ok) return;
          try {
            const r = await fetch('/api/paired-devices/forget', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: btn.dataset.id })
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            showToast(`Forgot ${btn.dataset.name}`, 'info');
          } catch (err) {
            showToast(`Couldn't forget the device: ${err.message}`, 'error');
          }
          loadPairedDevices();
        });
      });
    } catch (err) {
      console.warn('Failed to load paired devices:', err);
      if (list) list.innerHTML = '<p class="op-empty-text">Couldn\'t load paired devices.</p>';
    }
  }

  const autoAcceptToggle = document.getElementById('chk-auto-accept-paired');
  if (autoAcceptToggle) {
    autoAcceptToggle.addEventListener('change', async () => {
      const wanted = autoAcceptToggle.checked;
      try {
        const r = await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ autoAcceptPaired: wanted })
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      } catch (err) {
        autoAcceptToggle.checked = !wanted;
        showToast(`Couldn't save the setting: ${err.message}`, 'error');
      }
    });
  }

  function bindBooleanSetting(checkboxId, fieldName) {
    const el = document.getElementById(checkboxId);
    if (!el) return;
    el.addEventListener('change', async () => {
      const wanted = el.checked;
      try {
        const r = await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [fieldName]: wanted })
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      } catch (err) {
        el.checked = !wanted;
        showToast(`Couldn't save the setting: ${err.message}`, 'error');
      }
    });
  }

  bindBooleanSetting('chk-keep-alive', 'keepAlive');
  bindBooleanSetting('chk-run-in-background', 'runInBackground');

  async function saveDeviceName() {
    const input = document.getElementById('input-device-name');
    const btn = document.getElementById('btn-save-device-name');
    if (!input) return;
    const nextName = input.value.trim();
    if (!nextName) {
      showToast('Enter a name for this PC', 'warning');
      input.focus();
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: nextName })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      await loadSelfInfo();
      showToast(`Device name updated to "${data.displayName || nextName}"`, 'success');
    } catch (err) {
      showToast(`Couldn't save device name: ${err.message}`, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  const btnSaveDeviceName = document.getElementById('btn-save-device-name');
  const inputDeviceName = document.getElementById('input-device-name');
  if (btnSaveDeviceName) {
    btnSaveDeviceName.addEventListener('click', saveDeviceName);
  }
  if (inputDeviceName) {
    inputDeviceName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveDeviceName();
      }
    });
  }
  const btnEditProfileName = document.getElementById('btn-edit-profile-name');
  if (btnEditProfileName) {
    btnEditProfileName.addEventListener('click', () => {
      switchView('settings');
      setTimeout(() => {
        const input = document.getElementById('input-device-name');
        if (input) {
          input.focus();
          input.select();
        }
      }, 60);
    });
  }

  // ========================================================
  // THEME SWITCHING (4 THEMES PERSISTED)
  // ========================================================

  document.querySelectorAll('.theme-card').forEach((card) => {
    card.addEventListener('click', () => {
      const themeId = card.dataset.themeId;
      currentTheme = themeId;
      document.documentElement.setAttribute('data-theme', themeId);
      localStorage.setItem('localshare_desktop_theme', themeId);
      document.querySelectorAll('.theme-card').forEach((c) => c.classList.remove('active'));
      card.classList.add('active');
    });
  });

  // ========================================================
  // WINDOW TITLEBAR CONTROLS (ELECTRON IPC)
  // ========================================================

  const btnMin = document.getElementById('op-btn-minimize');
  const btnMax = document.getElementById('op-btn-maximize');
  const btnClose = document.getElementById('op-btn-close');

  if (btnMin) {
    btnMin.addEventListener('click', () => {
      if (window.electronAPI && typeof window.electronAPI.minimizeWindow === 'function') {
        window.electronAPI.minimizeWindow();
      }
    });
  }
  if (btnMax) {
    btnMax.addEventListener('click', () => {
      if (window.electronAPI && typeof window.electronAPI.maximizeWindow === 'function') {
        window.electronAPI.maximizeWindow();
      }
    });
  }
  if (btnClose) {
    btnClose.addEventListener('click', () => {
      if (window.electronAPI && typeof window.electronAPI.closeWindow === 'function') {
        window.electronAPI.closeWindow();
      } else {
        window.close();
      }
    });
  }

  // ========================================================
  // CONNECT WITHOUT WI-FI (BLE handshake + phone hotspot)
  // ========================================================
  // The renderer only moves Bluetooth bytes; the engine does the crypto and the Wi-Fi join
  // (desktop/engine/offline-bootstrap.js, offline-session.js, wifi-join.js).
  const OFFLINE_BLE = {
    service: '6c4c6f63-616c-7368-6172-650000000010',
    info: '6c4c6f63-616c-7368-6172-650000000011',
    hello: '6c4c6f63-616c-7368-6172-650000000012',
    status: '6c4c6f63-616c-7368-6172-650000000013',
    creds: '6c4c6f63-616c-7368-6172-650000000014'
  };
  const OFFLINE_STATUS = { WAITING: 1, READY: 2, DECLINED: 3, ERROR: 4 };
  const OFFLINE_STEPS = ['bluetooth', 'code', 'joining', 'connecting'];
  const OFFLINE_PANES = ['intro', 'picker', 'code', 'progress', 'manual'];
  const modalOffline = document.getElementById('modal-offline');
  const offlineTitle = document.getElementById('offline-title');
  const offlineError = document.getElementById('offline-error');
  const btnOfflinePrimary = document.getElementById('btn-offline-primary');
  const btnOfflineCancel = document.getElementById('btn-offline-cancel');
  const btnOfflineManual = document.getElementById('btn-offline-manual');
  const btnOfflineSettings = document.getElementById('btn-offline-settings');
  let offlinePrimaryAction = null;
  let offlineSettingsUri = '';
  let offlineConnected = false;
  /** @type {null | { cancelled: boolean, device: any }} */
  let offlineBle = null;
  let stopBluetoothDeviceListener = null;

  function dataViewToBase64(view) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function offlineApi(path, body) {
    const res = await fetch(path, body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let data = {};
    try {
      data = await res.json();
    } catch (err) {
      console.warn(`Offline API ${path} returned no JSON:`, err);
    }
    if (!res.ok) {
      const error = new Error(data.error || `HTTP ${res.status}`);
      error.code = data.code;
      error.settingsUri = data.settingsUri;
      throw error;
    }
    return data;
  }

  function setOfflineButtons({ primary, onPrimary, cancel = 'Cancel', manual = false }) {
    btnOfflinePrimary.style.display = primary ? '' : 'none';
    if (primary) btnOfflinePrimary.textContent = primary;
    offlinePrimaryAction = onPrimary || null;
    btnOfflineCancel.textContent = cancel;
    btnOfflineManual.style.display = manual ? '' : 'none';
  }

  function showOfflinePane(name) {
    OFFLINE_PANES.forEach((pane) => {
      const el = document.getElementById(`offline-${pane}`);
      if (el) el.style.display = pane === name ? '' : 'none';
    });
  }

  function setOfflineError(message, settingsUri) {
    offlineError.textContent = message || '';
    offlineError.style.display = message ? '' : 'none';
    offlineSettingsUri = settingsUri || '';
    btnOfflineSettings.style.display = offlineSettingsUri && window.electronAPI && window.electronAPI.openWindowsSettings ? '' : 'none';
  }

  function markOfflineStep(active) {
    const activeIndex = OFFLINE_STEPS.indexOf(active);
    document.querySelectorAll('.offline-steps li').forEach((li) => {
      const index = OFFLINE_STEPS.indexOf(li.dataset.step);
      li.classList.toggle('done', active === 'done' || index < activeIndex);
      li.classList.toggle('active', index === activeIndex);
    });
  }

  function stopDeviceListener() {
    if (stopBluetoothDeviceListener) {
      stopBluetoothDeviceListener();
      stopBluetoothDeviceListener = null;
    }
  }

  function renderBluetoothDevices(devices) {
    const list = document.getElementById('offline-device-list');
    if (!list) return;
    list.innerHTML = '';
    if (!devices.length) {
      const p = document.createElement('p');
      p.className = 'op-empty-text';
      p.textContent = 'Searching over Bluetooth… Keep the phone on the "Connect a PC" screen.';
      list.appendChild(p);
      return;
    }
    devices.forEach((d) => {
      const btn = document.createElement('button');
      btn.className = 'offline-device';
      btn.type = 'button';
      const label = document.createElement('span');
      label.textContent = d.name || 'LocalShare phone';
      const hint = document.createElement('span');
      hint.className = 'op-empty-text';
      hint.textContent = 'Connect';
      btn.appendChild(label);
      btn.appendChild(hint);
      btn.addEventListener('click', () => {
        if (window.electronAPI && window.electronAPI.selectBluetoothDevice) {
          window.electronAPI.selectBluetoothDevice(d.id);
        }
      });
      list.appendChild(btn);
    });
  }

  function resetOfflineModal() {
    offlineConnected = false;
    offlineTitle.textContent = 'Connect without Wi-Fi';
    setOfflineError('');
    showOfflinePane('intro');
    markOfflineStep('none');
    setOfflineButtons({ primary: 'Search via Bluetooth', onPrimary: startOfflineBluetooth, manual: true });
  }

  function openOfflineModal() {
    if (!offlineConnected) resetOfflineModal();
    modalOffline.classList.add('active');
  }

  /**
   * Subscribe to STATUS, write HELLO, and wait for the phone user's answer.
   * Notifications are used when available; STATUS is also polled because some
   * adapters drop notifications.
   */
  async function waitForPhoneAnswer(statusChar, helloChar, helloBytes, session) {
    let notificationsOn = false;
    let resolveAnswer;
    const answer = new Promise((resolve) => { resolveAnswer = resolve; });
    const onChange = (event) => {
      const value = event.target.value.getUint8(0);
      if (value >= OFFLINE_STATUS.READY) resolveAnswer(value);
    };
    try {
      await statusChar.startNotifications();
      statusChar.addEventListener('characteristicvaluechanged', onChange);
      notificationsOn = true;
    } catch (err) {
      console.warn('Bluetooth notifications unavailable; polling the phone instead:', err);
    }
    if (typeof helloChar.writeValueWithResponse === 'function') {
      await helloChar.writeValueWithResponse(helloBytes);
    } else {
      await helloChar.writeValue(helloBytes);
    }
    const deadline = Date.now() + 130000;
    try {
      while (Date.now() < deadline) {
        if (session.cancelled) throw new Error('Cancelled');
        const winner = await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve(0), 2000))]);
        if (winner) return winner;
        try {
          const value = (await statusChar.readValue()).getUint8(0);
          if (value >= OFFLINE_STATUS.READY) return value;
        } catch (err) {
          console.warn('Reading the phone status failed:', err);
        }
      }
      throw new Error('No answer from the phone. Tap Allow on the phone within 2 minutes.');
    } finally {
      if (notificationsOn) {
        statusChar.removeEventListener('characteristicvaluechanged', onChange);
        statusChar.stopNotifications().catch((err) => console.warn('stopNotifications failed:', err));
      }
    }
  }

  async function startOfflineBluetooth() {
    setOfflineError('');
    if (!navigator.bluetooth || typeof navigator.bluetooth.requestDevice !== 'function') {
      setOfflineError('Bluetooth is not available on this PC. Use "Enter details" instead.');
      return;
    }
    const session = { cancelled: false, device: null };
    offlineBle = session;
    showOfflinePane('picker');
    renderBluetoothDevices([]);
    setOfflineButtons({ primary: '', manual: false });
    if (window.electronAPI && window.electronAPI.onBluetoothDevices) {
      stopDeviceListener();
      stopBluetoothDeviceListener = window.electronAPI.onBluetoothDevices(renderBluetoothDevices);
    }
    try {
      const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [OFFLINE_BLE.service] }] });
      session.device = device;
      stopDeviceListener();
      showOfflinePane('progress');
      markOfflineStep('bluetooth');
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(OFFLINE_BLE.service);
      const infoChar = await service.getCharacteristic(OFFLINE_BLE.info);
      const helloChar = await service.getCharacteristic(OFFLINE_BLE.hello);
      const statusChar = await service.getCharacteristic(OFFLINE_BLE.status);
      const credsChar = await service.getCharacteristic(OFFLINE_BLE.creds);

      const begin = await offlineApi('/api/offline/begin', { info: dataViewToBase64(await infoChar.readValue()) });
      offlineTitle.textContent = `Connecting to ${begin.phone && begin.phone.displayName ? begin.phone.displayName : 'your phone'}`;
      document.getElementById('offline-code-digits').textContent = begin.code;
      showOfflinePane('code');

      const status = await waitForPhoneAnswer(statusChar, helloChar, base64ToBytes(begin.hello), session);
      if (status === OFFLINE_STATUS.DECLINED) throw new Error('The phone declined this PC.');
      if (status !== OFFLINE_STATUS.READY) throw new Error('The phone could not start its hotspot. Check the phone for details.');

      const blob = dataViewToBase64(await credsChar.readValue());
      showOfflinePane('progress');
      markOfflineStep('joining');
      await offlineApi('/api/offline/creds', { blob });
      // The PC is moving to the phone's Wi-Fi; Bluetooth is no longer needed.
      if (device.gatt.connected) device.gatt.disconnect();
    } catch (err) {
      stopDeviceListener();
      if (session.device && session.device.gatt && session.device.gatt.connected) session.device.gatt.disconnect();
      if (session.cancelled) return;
      if (err && err.name === 'NotFoundError') {
        // The chooser was closed without picking a phone.
        resetOfflineModal();
        return;
      }
      const message = err && err.message ? err.message : String(err);
      offlineApi('/api/offline/cancel', { reason: message }).catch((cancelErr) => console.warn('Offline cancel failed:', cancelErr));
      showOfflinePane('intro');
      setOfflineError(message, err && err.settingsUri);
      setOfflineButtons({ primary: 'Try again', onPrimary: startOfflineBluetooth, manual: true, cancel: 'Close' });
    } finally {
      if (offlineBle === session) offlineBle = null;
    }
  }

  function showOfflineManual() {
    setOfflineError('');
    showOfflinePane('manual');
    setOfflineButtons({ primary: 'Connect', onPrimary: submitOfflineManual, manual: false });
  }

  async function submitOfflineManual() {
    const ssid = document.getElementById('offline-ssid').value.trim();
    const password = document.getElementById('offline-password').value;
    const address = document.getElementById('offline-address').value.trim();
    const match = address.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/);
    if (!ssid || !match) {
      setOfflineError('Enter the Wi-Fi name and the phone address exactly as the phone shows them.');
      return;
    }
    setOfflineError('');
    showOfflinePane('progress');
    markOfflineStep('joining');
    setOfflineButtons({ primary: '', manual: false });
    try {
      await offlineApi('/api/offline/manual', { ssid, password, ip: match[1], port: Number(match[2] || 53318) });
    } catch (err) {
      showOfflinePane('manual');
      setOfflineError(err.message, err.settingsUri);
      setOfflineButtons({ primary: 'Connect', onPrimary: submitOfflineManual, manual: false });
    }
  }

  async function cancelOffline() {
    if (offlineBle) {
      offlineBle.cancelled = true;
      if (window.electronAPI && window.electronAPI.selectBluetoothDevice) window.electronAPI.selectBluetoothDevice('');
      const device = offlineBle.device;
      if (device && device.gatt && device.gatt.connected) device.gatt.disconnect();
      offlineBle = null;
    }
    stopDeviceListener();
    try {
      if (offlineConnected) {
        await offlineApi('/api/offline/end', {});
        showToast('Disconnected. Your Wi-Fi is being restored.', 'info');
      } else {
        await offlineApi('/api/offline/cancel', {});
      }
    } catch (err) {
      showToast(`Couldn't restore your Wi-Fi: ${err.message}`, 'error');
    }
    offlineConnected = false;
    modalOffline.classList.remove('active');
  }

  /** Engine progress for the join (offline_state events). */
  function handleOfflineState(state) {
    if (!state || !state.step) return;
    const open = modalOffline.classList.contains('active');
    if (state.step === 'joining' || state.step === 'waiting') {
      if (open) {
        showOfflinePane('progress');
        markOfflineStep('joining');
      }
    } else if (state.step === 'connecting') {
      if (open) markOfflineStep('connecting');
    } else if (state.step === 'connected') {
      offlineConnected = true;
      const name = state.phone && state.phone.displayName ? state.phone.displayName : 'your phone';
      offlineTitle.textContent = `Connected to ${name}`;
      showOfflinePane('progress');
      markOfflineStep('done');
      setOfflineError('');
      setOfflineButtons({ primary: 'Done', onPrimary: () => modalOffline.classList.remove('active'), cancel: 'Disconnect' });
      showToast(`Connected to ${name} without Wi-Fi`, 'success');
      updateLiveStatus();
      loadPeers();
    } else if (state.step === 'failed') {
      offlineConnected = false;
      if (open && state.code !== 'ERR_OFFLINE_CANCELLED') {
        showOfflinePane('intro');
        setOfflineError(state.error || 'Connecting without Wi-Fi failed.', state.settingsUri);
        setOfflineButtons({ primary: 'Try again', onPrimary: startOfflineBluetooth, manual: true, cancel: 'Close' });
      } else if (!open && state.error) {
        showToast(state.error, 'error');
      }
    } else if (state.step === 'idle') {
      offlineConnected = false;
    }
  }

  const btnOfflineConnect = document.getElementById('btn-offline-connect');
  if (btnOfflineConnect && modalOffline) {
    btnOfflineConnect.addEventListener('click', openOfflineModal);
    btnOfflinePrimary.addEventListener('click', () => {
      if (offlinePrimaryAction) offlinePrimaryAction();
    });
    btnOfflineCancel.addEventListener('click', cancelOffline);
    btnOfflineManual.addEventListener('click', showOfflineManual);
    btnOfflineSettings.addEventListener('click', () => {
      if (offlineSettingsUri && window.electronAPI && window.electronAPI.openWindowsSettings) {
        window.electronAPI.openWindowsSettings(offlineSettingsUri);
      }
    });
  }

  // ========================================================
  // SSE REAL-TIME SYSTEM EVENTS
  // ========================================================

  function initSSE() {
    const sse = new EventSource('/events');
    sse.addEventListener('offline_state', (e) => {
      try {
        handleOfflineState(JSON.parse(e.data));
      } catch (err) {
        console.warn('Ignoring malformed offline_state event:', err);
      }
    });
    sse.addEventListener('peer_found', () => loadPeers());
    sse.addEventListener('peer_lost', () => loadPeers());
    sse.addEventListener('scan_state', () => loadPeers());
    sse.addEventListener('transfer_update', (e) => {
      try {
        upsertTransferInUI(JSON.parse(e.data));
      } catch (_err) {
        loadTransfers();
      }
    });
    sse.addEventListener('received_updated', () => {
      loadReceivedFiles();
      loadTransfers();
    });
    sse.addEventListener('live_connected', () => updateLiveStatus());
    sse.addEventListener('live_disconnected', () => updateLiveStatus());
    sse.addEventListener('self_updated', () => loadSelfInfo());
    sse.addEventListener('clipboard_sync', () => loadClipboardHistory());
    sse.addEventListener('incoming_request', (e) => {
      try {
        showIncomingRequest(JSON.parse(e.data));
      } catch (err) {
        console.warn('Ignoring malformed incoming_request event:', err);
      }
    });
    sse.addEventListener('incoming_request_closed', () => hideIncomingRequest());
    sse.addEventListener('paired_devices_changed', () => {
      if (currentView === 'settings') loadPairedDevices();
    });
    sse.addEventListener('transfer_auto_accepted', (e) => {
      try {
        const d = JSON.parse(e.data);
        const count = Number(d.fileCount) || 0;
        showToast(`Receiving ${count === 1 ? '1 file' : `${count} files`} from ${d.senderName || 'a paired device'}`, 'info');
      } catch (err) {
        console.warn('Ignoring malformed transfer_auto_accepted event:', err);
      }
      loadTransfers();
    });
  }

  // Incoming Modal
  const incomingModal = document.getElementById('modal-incoming');
  let activeRequestId = null;

  function showIncomingRequest(req) {
    activeRequestId = req.requestId;
    const sender = req.senderName || 'Nearby Device';
    document.getElementById('incoming-summary').textContent = req.kind === 'connect'
      ? `${sender} wants to connect to this PC. Approving lets it browse and download your files and sync the clipboard.`
      : `${sender} wants to send you ${req.fileCount || 0} file(s) (${formatBytes(req.totalBytes || 0)}).`;

    const list = document.getElementById('incoming-file-list');
    list.innerHTML = (req.files || [])
      .map((f) => `<li>${escapeHtml(f.fileName)} <span class="op-pill-tag">${formatBytes(f.fileSize)}</span></li>`)
      .join('');

    incomingModal.classList.add('active');
  }

  function hideIncomingRequest() {
    activeRequestId = null;
    incomingModal.classList.remove('active');
  }

  async function respondToIncoming(accepted) {
    if (!activeRequestId) return;
    const reqId = activeRequestId;
    hideIncomingRequest();
    await fetch('/api/respond-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: reqId, accepted })
    });
  }

  const btnAcceptInc = document.getElementById('btn-accept-incoming');
  const btnRejectInc = document.getElementById('btn-reject-incoming');
  if (btnAcceptInc) btnAcceptInc.addEventListener('click', () => respondToIncoming(true));
  if (btnRejectInc) btnRejectInc.addEventListener('click', () => respondToIncoming(false));

  // ========================================================
  // GLOBAL SEARCH & DEVICE SUBNAV TOGGLE
  // ========================================================

  const globalSearchInput = document.getElementById('op-global-search');

  function applyLocalSearchFilter() {
    const q = globalSearchInput ? globalSearchInput.value.trim().toLowerCase() : '';
    if (currentView === 'transfers') {
      const list = document.getElementById('transfers-list');
      if (list) {
        list.querySelectorAll('.op-transfer-row').forEach((item) => {
          item.style.display = !q || item.textContent.toLowerCase().includes(q) ? 'flex' : 'none';
        });
      }
    } else if (currentView === 'received') {
      const grid = document.getElementById('received-list');
      if (grid) {
        grid.querySelectorAll('.op-received-row').forEach((item) => {
          item.style.display = !q || item.textContent.toLowerCase().includes(q) ? 'flex' : 'none';
        });
      }
    } else if (currentView === 'radar' || currentView === 'share') {
      document.querySelectorAll('.recipient-chip, .radar-blip').forEach((c) => {
        c.style.display = !q || c.textContent.toLowerCase().includes(q) ? '' : 'none';
      });
    }
  }
  let searchDebounceTimer = null;

  if (globalSearchInput) {
    globalSearchInput.addEventListener('input', (e) => {
      const q = e.target.value.trim();
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(async () => {
        if (!q) {
          if (currentView === 'files') {
            loadCategory(activeCategory);
          } else if (currentView === 'transfers') {
            loadTransfers();
          } else if (currentView === 'received') {
            loadReceivedFiles();
          } else {
            applyLocalSearchFilter();
          }
          return;
        }

        const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
        if (currentView === 'files' && peer) {
          try {
            const gallery = document.getElementById('op-gallery-container');
            if (gallery) gallery.innerHTML = '<div class="op-empty-card"><div class="op-spinner"></div><p>Searching your phone…</p></div>';
            const res = await fetch(`/api/remote-search?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&q=${encodeURIComponent(q)}`);
            const data = await res.json();
            const entries = data.entries || [];
            galleryItems = entries;
            categoryTotal = entries.length;
            if (gallery) {
              if (entries.length === 0) {
                gallery.innerHTML = `<div class="op-empty-card"><p>No files match "${escapeHtml(q)}"</p><button class="op-btn-secondary op-btn-sm" style="margin-top:10px;" id="btn-clear-search">Clear Search</button></div>`;
                const btnClear = document.getElementById('btn-clear-search');
                if (btnClear) {
                  btnClear.addEventListener('click', () => {
                    globalSearchInput.value = '';
                    loadCategory(activeCategory);
                  });
                }
              } else {
                renderDateGroupedGallery(entries, peer);
              }
            }
          } catch (err) {
            console.error('Remote search error:', err);
          }
        } else {
          applyLocalSearchFilter();
        }
      }, 300);
    });
  }

  // Device Subnav Collapsible Toggle
  const deviceToggle = document.getElementById('op-device-toggle');
  const deviceSubnav = document.getElementById('op-device-subnav');
  const deviceChevron = document.getElementById('op-device-chevron');

  if (deviceToggle && deviceSubnav) {
    deviceToggle.addEventListener('click', () => {
      const isCollapsed = deviceSubnav.style.display === 'none';
      deviceSubnav.style.display = isCollapsed ? 'flex' : 'none';
      if (deviceChevron) {
        deviceChevron.style.display = 'inline-block';
        deviceChevron.style.transform = isCollapsed ? 'rotate(0deg)' : 'rotate(-90deg)';
        deviceChevron.style.transition = 'transform 0.2s ease';
      }
    });
  }

  // ========================================================
  // UNIVERSAL RIGHT-CLICK CONTEXT MENU
  // ========================================================

  const contextMenuEl = document.getElementById('op-context-menu');

  function isContextMenuOpen() {
    return Boolean(contextMenuEl && contextMenuEl.style.display !== 'none');
  }

  function closeContextMenu() {
    if (!contextMenuEl) return;
    contextMenuEl.style.display = 'none';
    contextMenuEl.setAttribute('aria-hidden', 'true');
    contextMenuEl.innerHTML = '';
  }

  async function copyTextToClipboard(text, successMessage = 'Copied to clipboard') {
    const value = String(text ?? '');
    if (!value) return false;
    try {
      if (window.electronAPI && typeof window.electronAPI.writeClipboardText === 'function') {
        await window.electronAPI.writeClipboardText(value);
      } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
      } else {
        throw new Error('Clipboard API unavailable');
      }
      showToast(successMessage, 'success');
      return true;
    } catch (err) {
      showToast(`Couldn't copy: ${err.message}`, 'error');
      return false;
    }
  }

  async function readClipboardTextSafe() {
    if (window.electronAPI && typeof window.electronAPI.readClipboardText === 'function') {
      return window.electronAPI.readClipboardText();
    }
    if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      return navigator.clipboard.readText();
    }
    throw new Error('Clipboard read unavailable');
  }

  async function fetchImageAsPngBlob(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (typeof createImageBitmap !== 'function') {
      throw new Error('Image bitmap conversion unavailable');
    }
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable');
      ctx.drawImage(bitmap, 0, 0);
      return await new Promise((resolve, reject) => {
        canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('PNG encode failed'))), 'image/png');
      });
    } finally {
      if (typeof bitmap.close === 'function') bitmap.close();
    }
  }

  async function copyImageToClipboard(primaryUrl, label, fallbackUrl = '') {
    if (typeof ClipboardItem !== 'function' || !navigator.clipboard || typeof navigator.clipboard.write !== 'function') {
      showToast('Image clipboard is not supported in this window', 'warning');
      return false;
    }
    try {
      let pngBlob;
      try {
        pngBlob = await fetchImageAsPngBlob(primaryUrl);
      } catch (primaryErr) {
        if (!fallbackUrl) throw primaryErr;
        pngBlob = await fetchImageAsPngBlob(fallbackUrl);
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      showToast(`Copied image "${label}"`, 'success');
      return true;
    } catch (err) {
      showToast(`Couldn't copy image: ${err.message}`, 'error');
      return false;
    }
  }

  async function openLocalFile(filePath) {
    if (!filePath) return;
    try {
      if (window.electronAPI && typeof window.electronAPI.openItem === 'function') {
        const res = await window.electronAPI.openItem(filePath);
        if (res) throw new Error(String(res));
        return;
      }
      await revealLocalFile(filePath);
    } catch (err) {
      showToast(`Couldn't open file: ${err.message}`, 'error');
    }
  }

  async function revealLocalFile(filePath) {
    if (!filePath) return;
    try {
      if (window.electronAPI && typeof window.electronAPI.showInFolder === 'function') {
        const ok = await window.electronAPI.showInFolder(filePath);
        if (!ok) throw new Error('File not found in Downloads/LocalShare');
        return;
      }
      const res = await fetch('/api/open-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      showToast(`Couldn't locate file: ${err.message}`, 'error');
    }
  }

  async function duplicateRemoteItem(itemPath, itemName) {
    const ok = await remoteFsAction('/api/remote-fs/copy', { sourcePath: itemPath });
    if (ok) {
      showToast(`Duplicated "${itemName}" on phone`, 'success');
      loadCategory(activeCategory);
    }
  }

  async function deleteRemoteItems(paths, label) {
    const list = Array.isArray(paths) ? paths.filter(Boolean) : [];
    if (list.length === 0) return;
    const confirmed = await showConfirmModal({
      title: list.length === 1 ? 'Delete Remote Item' : 'Delete Selected Files',
      message: list.length === 1
        ? `Delete "${label}" from phone?`
        : `Delete ${list.length} selected file(s) from phone?`,
      confirmLabel: list.length === 1 ? 'Delete' : 'Delete All',
      danger: true
    });
    if (!confirmed) return;
    const deleted = [];
    for (const p of list) {
      const ok = await remoteFsAction('/api/remote-fs/delete', { path: p });
      if (ok) deleted.push(p);
    }
    if (deleted.length > 0) {
      showToast(deleted.length === 1 ? `Deleted "${label}"` : `Deleted ${deleted.length} file(s)`, 'info');
      removeDeletedPathsFromUI(deleted);
    }
  }

  async function deleteReceivedFile(filePath, fileName) {
    const confirmed = await showConfirmModal({
      title: 'Delete Received File',
      message: `Delete "${fileName}" from this PC?`,
      confirmLabel: 'Delete',
      danger: true
    });
    if (!confirmed) return;
    try {
      const res = await fetch('/api/received/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showToast(`Deleted "${fileName}"`, 'info');
      loadReceivedFiles();
    } catch (err) {
      showToast(`Delete failed: ${err.message}`, 'error');
    }
  }

  async function sendReceivedFileToPeer(filePath, fileName, peer) {
    if (!peer) {
      showToast('Connect or discover a device first', 'warning');
      return;
    }
    try {
      const res = await fetch('/api/received/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peer, path: filePath })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showToast(`Sending "${fileName}" to ${peer.displayName || peer.address}`, 'info');
      switchView('transfers');
    } catch (err) {
      showToast(`Couldn't start transfer: ${err.message}`, 'error');
    }
  }

  async function forgetPairedDeviceById(deviceId, deviceName) {
    const ok = await showConfirmModal({
      title: `Forget ${deviceName}?`,
      message: 'It will need your approval, or the pairing code, to connect again.',
      confirmLabel: 'Forget',
      danger: true
    });
    if (!ok) return;
    try {
      const r = await fetch('/api/paired-devices/forget', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: deviceId })
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      showToast(`Forgot ${deviceName}`, 'info');
    } catch (err) {
      showToast(`Couldn't forget the device: ${err.message}`, 'error');
    }
    loadPairedDevices();
  }

  async function pushClipboardTextToPeer(text, peer) {
    if (!text) return false;
    if (!peer) {
      showToast('Connect a device first to send clipboard text', 'warning');
      return false;
    }
    try {
      const res = await fetch('/api/remote-clipboard/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: peer.address, port: peer.port || 53318, text })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      showToast('Sent text to phone clipboard', 'success');
      return true;
    } catch (err) {
      showToast(`Failed to send clipboard: ${err.message}`, 'error');
      return false;
    }
  }

  function showContextMenu(x, y, entries, headerLabel = '') {
    if (!contextMenuEl) return;
    const validEntries = (entries || []).filter((entry, idx, arr) => {
      if (!entry) return false;
      if (entry.type === 'separator') {
        const prev = arr[idx - 1];
        return idx > 0 && idx < arr.length - 1 && prev && prev.type !== 'separator';
      }
      return true;
    });
    if (validEntries.length === 0) {
      closeContextMenu();
      return;
    }

    contextMenuEl.innerHTML = '';
    if (headerLabel) {
      const hdr = document.createElement('div');
      hdr.className = 'op-ctx-header';
      hdr.textContent = headerLabel;
      hdr.title = headerLabel;
      contextMenuEl.appendChild(hdr);
    }

    validEntries.forEach((entry) => {
      if (entry.type === 'separator') {
        const sep = document.createElement('div');
        sep.className = 'op-ctx-separator';
        sep.setAttribute('role', 'separator');
        contextMenuEl.appendChild(sep);
        return;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `op-ctx-item${entry.danger ? ' is-danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      if (entry.disabled) btn.disabled = true;

      const iconWrap = entry.icon ? icon(entry.icon, 14, 2) : '';
      const hintHtml = entry.hint ? `<span class="op-ctx-item-hint">${escapeHtml(entry.hint)}</span>` : '';
      btn.innerHTML = `${iconWrap}<span class="op-ctx-item-label">${escapeHtml(entry.label)}</span>${hintHtml}`;

      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeContextMenu();
        if (typeof entry.action === 'function') {
          Promise.resolve(entry.action()).catch((err) => {
            showToast(err && err.message ? err.message : 'Action failed', 'error');
          });
        }
      });

      contextMenuEl.appendChild(btn);
    });

    contextMenuEl.style.visibility = 'hidden';
    contextMenuEl.style.display = 'flex';
    contextMenuEl.setAttribute('aria-hidden', 'false');

    const pad = 8;
    const width = contextMenuEl.offsetWidth || 220;
    const height = contextMenuEl.offsetHeight || 200;
    const left = Math.max(pad, Math.min(x, window.innerWidth - width - pad));
    const top = Math.max(pad, Math.min(y, window.innerHeight - height - pad));

    contextMenuEl.style.left = `${left}px`;
    contextMenuEl.style.top = `${top}px`;
    contextMenuEl.style.visibility = 'visible';
    contextMenuEl.focus({ preventScroll: true });
  }

  function buildEditableInputMenu(inputEl) {
    const isReadOnly = inputEl.readOnly || inputEl.disabled;
    const start = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : 0;
    const end = typeof inputEl.selectionEnd === 'number' ? inputEl.selectionEnd : 0;
    const selected = inputEl.value.slice(start, end);
    const hasSelection = selected.length > 0;
    return [
      {
        label: 'Cut',
        icon: 'cut',
        hint: 'Ctrl+X',
        disabled: isReadOnly || !hasSelection,
        action: async () => {
          await copyTextToClipboard(selected, 'Cut to clipboard');
          inputEl.setRangeText('', start, end, 'end');
          inputEl.dispatchEvent(new Event('input', { bubbles: true }));
          inputEl.focus();
        }
      },
      {
        label: 'Copy',
        icon: 'copy',
        hint: 'Ctrl+C',
        disabled: !hasSelection,
        action: () => copyTextToClipboard(selected, 'Copied text')
      },
      {
        label: 'Paste',
        icon: 'paste',
        hint: 'Ctrl+V',
        disabled: isReadOnly,
        action: async () => {
          const text = await readClipboardTextSafe();
          if (!text) return;
          const s = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : inputEl.value.length;
          const e = typeof inputEl.selectionEnd === 'number' ? inputEl.selectionEnd : inputEl.value.length;
          inputEl.setRangeText(text, s, e, 'end');
          inputEl.dispatchEvent(new Event('input', { bubbles: true }));
          inputEl.focus();
        }
      },
      { type: 'separator' },
      {
        label: 'Select all',
        icon: 'check',
        hint: 'Ctrl+A',
        disabled: !inputEl.value,
        action: () => {
          inputEl.focus();
          inputEl.select();
        }
      }
    ];
  }

  function buildRemoteFileCardMenu(card) {
    const peer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
    const itemPath = card.dataset.path || '';
    const itemName = card.dataset.name || 'Item';
    const itemSize = Number(card.dataset.size || 0);
    const isDir = card.dataset.isDir === '1';
    const itemObj = galleryItems.find((i) => (i.path || i.name) === itemPath) || {
      path: itemPath,
      name: itemName,
      size: itemSize,
      isDirectory: isDir
    };

    if (!isDir && selectedFilePaths.size > 1 && selectedFilePaths.has(itemPath)) {
      const selectedPaths = Array.from(selectedFilePaths);
      const selectedObjs = selectedPaths.map((p) => galleryItems.find((i) => (i.path || i.name) === p) || {
        path: p,
        name: p.split(/[\\/]/).pop() || p,
        size: 0
      });
      return {
        header: `${selectedPaths.length} files selected`,
        entries: [
          {
            label: `Download ${selectedPaths.length} selected`,
            icon: 'download',
            action: () => runWithConcurrency(selectedObjs, 3, (entry) => pullRemoteFile(entry.path, entry.name, entry.size))
          },
          {
            label: 'Copy selected names',
            icon: 'copy',
            action: () => copyTextToClipboard(
              selectedObjs.map((o) => o.name).join('\n'),
              `Copied ${selectedObjs.length} file names`
            )
          },
          {
            label: 'Copy selected paths',
            icon: 'copy',
            action: () => copyTextToClipboard(
              selectedPaths.join('\n'),
              `Copied ${selectedPaths.length} file paths`
            )
          },
          { type: 'separator' },
          {
            label: 'Clear selection',
            icon: 'close',
            action: () => {
              selectedFilePaths.clear();
              document.querySelectorAll('.op-file-card.selected').forEach((el) => {
                setCardSelectionState(el, false);
              });
              updateBatchActionBar();
            }
          },
          {
            label: `Delete ${selectedPaths.length} selected`,
            icon: 'trash',
            danger: true,
            action: () => deleteRemoteItems(selectedPaths, `${selectedPaths.length} files`)
          }
        ]
      };
    }

    if (isDir) {
      return {
        header: itemName,
        entries: [
          {
            label: 'Open folder',
            icon: 'folder',
            action: () => loadRemoteDirectory(itemPath)
          },
          { type: 'separator' },
          {
            label: 'Copy folder name',
            icon: 'copy',
            action: () => copyTextToClipboard(itemName, `Copied "${itemName}"`)
          },
          {
            label: 'Copy phone path',
            icon: 'copy',
            action: () => copyTextToClipboard(itemPath, 'Copied phone path')
          },
          {
            label: 'Duplicate on phone',
            icon: 'paste',
            action: () => duplicateRemoteItem(itemPath, itemName)
          },
          { type: 'separator' },
          {
            label: 'Delete from phone',
            icon: 'trash',
            danger: true,
            action: () => deleteRemoteItems([itemPath], itemName)
          }
        ]
      };
    }

    const canPreview = isImage(itemName, itemObj.mimeType) || isVideo(itemName, itemObj.mimeType);
    const isImg = isImage(itemName, itemObj.mimeType);
    const isSelected = selectedFilePaths.has(itemPath);
    const streamUrl = peer
      ? `/api/remote-fs/stream?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&path=${encodeURIComponent(itemPath)}`
      : '';
    const thumbUrl = peer
      ? `/api/remote-fs/thumbnail?ip=${encodeURIComponent(peer.address)}&port=${peer.port || 53318}&path=${encodeURIComponent(itemPath)}`
      : '';

    return {
      header: itemName,
      entries: [
        canPreview ? {
          label: 'Preview',
          icon: 'eye',
          action: () => {
            if (peer) openLightbox(itemObj, peer);
          }
        } : null,
        {
          label: 'Download to PC',
          icon: 'download',
          action: () => pullRemoteFile(itemPath, itemName, itemSize)
        },
        {
          label: isSelected ? 'Deselect' : 'Select',
          icon: 'check',
          action: () => {
            setCardSelectionState(card, !isSelected);
            updateBatchActionBar();
          }
        },
        { type: 'separator' },
        isImg && peer ? {
          label: 'Copy image',
          icon: 'image',
          action: () => copyImageToClipboard(streamUrl, itemName, thumbUrl)
        } : null,
        {
          label: 'Copy file name',
          icon: 'copy',
          action: () => copyTextToClipboard(itemName, `Copied "${itemName}"`)
        },
        {
          label: 'Copy phone path',
          icon: 'copy',
          action: () => copyTextToClipboard(itemPath, 'Copied phone path')
        },
        {
          label: 'Duplicate on phone',
          icon: 'paste',
          action: () => duplicateRemoteItem(itemPath, itemName)
        },
        { type: 'separator' },
        {
          label: 'Delete from phone',
          icon: 'trash',
          danger: true,
          action: () => deleteRemoteItems([itemPath], itemName)
        }
      ]
    };
  }

  function buildReceivedRowMenu(row) {
    const filePath = row.dataset.path || '';
    const fileName = row.dataset.name || 'File';
    const fileSize = Number(row.dataset.size || 0);
    const matched = lastReceivedFiles.find((f) => f.path === filePath) || { path: filePath, name: fileName, size: fileSize };
    const canPreview = isImage(matched.name) || isVideo(matched.name);
    const isImg = isImage(matched.name);
    const targetPeer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
    const localUrl = `/api/received/file?path=${encodeURIComponent(matched.path)}`;

    return {
      header: matched.name,
      entries: [
        {
          label: 'Open',
          icon: 'open',
          action: () => openLocalFile(matched.path)
        },
        canPreview ? {
          label: 'Preview',
          icon: 'eye',
          action: () => openLocalPreview(matched)
        } : null,
        {
          label: 'Show in folder',
          icon: 'folder',
          action: () => revealLocalFile(matched.path)
        },
        targetPeer ? {
          label: `Send to ${targetPeer.displayName || 'device'}`,
          icon: 'share',
          action: () => sendReceivedFileToPeer(matched.path, matched.name, targetPeer)
        } : null,
        { type: 'separator' },
        isImg ? {
          label: 'Copy image',
          icon: 'image',
          action: () => copyImageToClipboard(localUrl, matched.name)
        } : null,
        {
          label: 'Copy file name',
          icon: 'copy',
          action: () => copyTextToClipboard(matched.name, `Copied "${matched.name}"`)
        },
        {
          label: 'Copy file path',
          icon: 'copy',
          action: () => copyTextToClipboard(matched.path, 'Copied file path')
        },
        { type: 'separator' },
        {
          label: 'Delete from PC',
          icon: 'trash',
          danger: true,
          action: () => deleteReceivedFile(matched.path, matched.name)
        }
      ]
    };
  }

  function buildTransferRowMenu(row) {
    const id = row.dataset.id || '';
    const transfer = lastTransfers.find((t) => String(t.id || '') === id);
    const savedPath = (transfer && transfer.savedPath) || row.dataset.path || '';
    const names = transfer && Array.isArray(transfer.files) && transfer.files.length > 0
      ? transfer.files
      : [row.dataset.name || 'Transfer'];
    const primaryName = names[0];
    const totalBytes = transfer ? Number(transfer.totalBytes || 0) : Number(row.dataset.size || 0);
    const isDone = transfer ? transfer.status === 'completed' : row.classList.contains('is-done');
    const hasLocalFile = isDone && Boolean(savedPath);
    const canPreview = hasLocalFile && (isImage(primaryName) || isVideo(primaryName));
    const isImg = hasLocalFile && isImage(primaryName);
    const summaryText = transfer
      ? `${names.join(', ')} (${formatBytes(totalBytes)}) — ${transfer.status || 'unknown'} ${transfer.direction === 'receive' ? 'from' : 'to'} ${transfer.peer || 'device'}`
      : primaryName;

    return {
      header: names.length > 1 ? `${primaryName} +${names.length - 1}` : primaryName,
      entries: [
        hasLocalFile ? {
          label: 'Open',
          icon: 'open',
          action: () => openLocalFile(savedPath)
        } : null,
        canPreview ? {
          label: 'Preview',
          icon: 'eye',
          action: () => openLocalPreview({ path: savedPath, name: primaryName, size: totalBytes })
        } : null,
        hasLocalFile ? {
          label: 'Show in folder',
          icon: 'folder',
          action: () => revealLocalFile(savedPath)
        } : null,
        hasLocalFile ? { type: 'separator' } : null,
        isImg ? {
          label: 'Copy image',
          icon: 'image',
          action: () => copyImageToClipboard(`/api/received/file?path=${encodeURIComponent(savedPath)}`, primaryName)
        } : null,
        {
          label: names.length > 1 ? 'Copy file names' : 'Copy file name',
          icon: 'copy',
          action: () => copyTextToClipboard(names.join(', '), 'Copied file name(s)')
        },
        hasLocalFile ? {
          label: 'Copy file path',
          icon: 'copy',
          action: () => copyTextToClipboard(savedPath, 'Copied file path')
        } : null,
        {
          label: 'Copy transfer details',
          icon: 'copy',
          action: () => copyTextToClipboard(summaryText, 'Copied transfer details')
        }
      ]
    };
  }

  function buildPeerMenu(deviceId) {
    const peer = peers.find((p) => p.deviceId === deviceId);
    if (!peer) return null;
    const isConnected = Boolean(connectedLivePeer && connectedLivePeer.deviceId === peer.deviceId);
    const addr = `${peer.address}:${peer.port || 53318}`;
    return {
      header: peer.displayName || addr,
      entries: [
        isConnected ? {
          label: 'Disconnect',
          icon: 'power',
          danger: true,
          action: () => disconnectPeerLive()
        } : {
          label: 'Connect',
          icon: 'radar',
          action: () => connectToPeerLive(peer)
        },
        {
          label: 'Browse files',
          icon: 'folder',
          action: async () => {
            if (!isConnected) await connectToPeerLive(peer);
            else switchView('files');
          }
        },
        {
          label: 'Send files',
          icon: 'share',
          action: () => {
            selectPeer(peer);
            switchView('share');
          }
        },
        { type: 'separator' },
        {
          label: 'Copy device name',
          icon: 'copy',
          action: () => copyTextToClipboard(peer.displayName || '', 'Copied device name')
        },
        {
          label: 'Copy IP & port',
          icon: 'copy',
          action: () => copyTextToClipboard(addr, `Copied ${addr}`)
        },
        peer.deviceId ? {
          label: 'Copy device ID',
          icon: 'copy',
          action: () => copyTextToClipboard(peer.deviceId, 'Copied device ID')
        } : null
      ]
    };
  }

  function buildPairedDeviceMenu(row) {
    const id = row.dataset.id || '';
    const device = lastPairedDevices.find((d) => d.id === id);
    const name = (device && device.displayName) || row.dataset.name || 'Paired device';
    return {
      header: name,
      entries: [
        {
          label: 'Copy device name',
          icon: 'copy',
          action: () => copyTextToClipboard(name, 'Copied device name')
        },
        id ? {
          label: 'Copy device ID',
          icon: 'copy',
          action: () => copyTextToClipboard(id, 'Copied device ID')
        } : null,
        { type: 'separator' },
        {
          label: 'Forget device',
          icon: 'trash',
          danger: true,
          action: () => forgetPairedDeviceById(id, name)
        }
      ]
    };
  }

  function buildClipboardItemMenu(row) {
    const idx = Number(row.dataset.index);
    const entry = Number.isInteger(idx) ? lastClipboardHistory[idx] : null;
    const text = entry ? String(entry.text || '') : '';
    if (!text) return null;
    const targetPeer = connectedLivePeer || (peers.length > 0 ? peers[0] : null);
    return {
      header: text.length > 36 ? `${text.slice(0, 36)}…` : text,
      entries: [
        {
          label: 'Copy',
          icon: 'copy',
          action: () => copyTextToClipboard(text, 'Copied text')
        },
        {
          label: 'Send to phone',
          icon: 'share',
          disabled: !targetPeer,
          action: () => pushClipboardTextToPeer(text, targetPeer)
        },
        {
          label: 'Edit in compose box',
          icon: 'paste',
          action: () => {
            const box = document.getElementById('clip-send-input');
            if (box) {
              box.value = text;
              box.focus();
            }
          }
        }
      ]
    };
  }

  function buildStagedItemMenu(row) {
    const idx = Number(row.dataset.idx);
    const file = Number.isInteger(idx) ? stagedFiles[idx] : null;
    if (!file) return null;
    const filePath = file.path || (window.electronAPI && typeof window.electronAPI.getPathForFile === 'function'
      ? window.electronAPI.getPathForFile(file)
      : '');
    return {
      header: file.name || 'Staged file',
      entries: [
        {
          label: 'Copy file name',
          icon: 'copy',
          action: () => copyTextToClipboard(file.name, `Copied "${file.name}"`)
        },
        filePath ? {
          label: 'Copy file path',
          icon: 'copy',
          action: () => copyTextToClipboard(filePath, 'Copied file path')
        } : null,
        { type: 'separator' },
        {
          label: 'Remove from queue',
          icon: 'trash',
          danger: true,
          action: () => {
            stagedFiles.splice(idx, 1);
            renderStagedFiles();
          }
        }
      ]
    };
  }

  function buildConnectedDeviceMenu() {
    if (!connectedLivePeer) return null;
    const addr = `${connectedLivePeer.address}:${connectedLivePeer.port || 53318}`;
    return {
      header: connectedLivePeer.displayName || addr,
      entries: [
        {
          label: 'Browse files',
          icon: 'folder',
          action: () => switchView('files')
        },
        {
          label: 'Open clipboard',
          icon: 'paste',
          action: () => switchView('clipboard')
        },
        {
          label: 'Copy device IP & port',
          icon: 'copy',
          action: () => copyTextToClipboard(addr, `Copied ${addr}`)
        },
        { type: 'separator' },
        {
          label: 'Disconnect',
          icon: 'power',
          danger: true,
          action: () => disconnectPeerLive()
        }
      ]
    };
  }

  function buildGalleryBackgroundMenu() {
    const galleryContainerEl = document.getElementById('op-gallery-container');
    const isList = Boolean(galleryContainerEl && galleryContainerEl.classList.contains('op-gallery-list-view'));
    return {
      header: 'Phone files',
      entries: [
        {
          label: 'Upload files to phone',
          icon: 'upload',
          action: () => {
            const btn = document.getElementById('btn-import-files');
            if (btn) btn.click();
          }
        },
        {
          label: 'Refresh',
          icon: 'refresh',
          action: () => loadCategory(activeCategory)
        },
        galleryItems.length > 0 ? {
          label: selectedFilePaths.size === galleryItems.length ? 'Clear selection' : 'Select all',
          icon: 'check',
          action: () => {
            const chk = document.getElementById('chk-select-all');
            if (chk) chk.click();
          }
        } : null,
        { type: 'separator' },
        {
          label: isList ? 'Switch to Grid view' : 'Switch to List view',
          icon: 'folder',
          action: () => {
            const targetBtn = document.getElementById(isList ? 'btn-view-grid' : 'btn-view-list');
            if (targetBtn) targetBtn.click();
          }
        }
      ]
    };
  }

  document.addEventListener('contextmenu', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    if (contextMenuEl && contextMenuEl.contains(target)) {
      e.preventDefault();
      return;
    }

    const inputEl = target.closest('input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea');
    if (inputEl) {
      e.preventDefault();
      showContextMenu(e.clientX, e.clientY, buildEditableInputMenu(inputEl));
      return;
    }

    const fileCard = target.closest('.op-file-card');
    if (fileCard) {
      e.preventDefault();
      const menu = buildRemoteFileCardMenu(fileCard);
      showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      return;
    }

    const receivedRow = target.closest('.op-received-row');
    if (receivedRow) {
      e.preventDefault();
      const menu = buildReceivedRowMenu(receivedRow);
      showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      return;
    }

    const transferRow = target.closest('.op-transfer-row');
    if (transferRow) {
      e.preventDefault();
      const menu = buildTransferRowMenu(transferRow);
      showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      return;
    }

    const peerNode = target.closest('.op-device-card, .radar-blip, .recipient-chip');
    if (peerNode && peerNode.dataset.deviceId) {
      const menu = buildPeerMenu(peerNode.dataset.deviceId);
      if (menu) {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      }
      return;
    }

    const pairedRow = target.closest('.op-paired-row');
    if (pairedRow) {
      e.preventDefault();
      const menu = buildPairedDeviceMenu(pairedRow);
      showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      return;
    }

    const clipRow = target.closest('.op-clip-item');
    if (clipRow) {
      const menu = buildClipboardItemMenu(clipRow);
      if (menu) {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      }
      return;
    }

    const stagedRow = target.closest('.staged-item');
    if (stagedRow) {
      const menu = buildStagedItemMenu(stagedRow);
      if (menu) {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      }
      return;
    }

    if (target.closest('#op-device-toggle')) {
      const menu = buildConnectedDeviceMenu();
      if (menu) {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      }
      return;
    }

    if (target.closest('#pairing-code-display, .op-pin-row')) {
      const pinEl = document.getElementById('pairing-code-display');
      const pin = pinEl ? pinEl.textContent.trim() : '';
      if (pin && pin !== '------') {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, [
          {
            label: 'Copy pairing code',
            icon: 'copy',
            action: () => copyTextToClipboard(pin, `Copied pairing code ${pin}`)
          }
        ], 'Pairing code');
      }
      return;
    }

    if (target.closest('#qr-code-box, .op-qr-wrapper')) {
      const pinEl = document.getElementById('pairing-code-display');
      const pin = pinEl ? pinEl.textContent.trim() : '';
      const payload = lastSelfInfo && lastSelfInfo.qrPayload ? lastSelfInfo.qrPayload : '';
      if (pin || payload) {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, [
          pin && pin !== '------' ? {
            label: 'Copy pairing code',
            icon: 'copy',
            action: () => copyTextToClipboard(pin, `Copied pairing code ${pin}`)
          } : null,
          payload ? {
            label: 'Copy QR connection data',
            icon: 'copy',
            action: () => copyTextToClipboard(payload, 'Copied QR connection data')
          } : null
        ], 'Pairing QR');
      }
      return;
    }

    const selection = window.getSelection ? window.getSelection().toString().trim() : '';
    if (selection) {
      e.preventDefault();
      showContextMenu(e.clientX, e.clientY, [
        {
          label: 'Copy',
          icon: 'copy',
          hint: 'Ctrl+C',
          action: () => copyTextToClipboard(selection, 'Copied selection')
        }
      ]);
      return;
    }

    if (currentView === 'files' && target.closest('#op-gallery-container') && (connectedLivePeer || peers.length > 0)) {
      e.preventDefault();
      const menu = buildGalleryBackgroundMenu();
      showContextMenu(e.clientX, e.clientY, menu.entries, menu.header);
      return;
    }

    closeContextMenu();
  });

  if (contextMenuEl) {
    contextMenuEl.addEventListener('keydown', (e) => {
      const items = Array.from(contextMenuEl.querySelectorAll('.op-ctx-item:not(:disabled)'));
      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[(currentIdx + 1) % items.length].focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[(currentIdx - 1 + items.length) % items.length].focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0].focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1].focus();
      } else if (e.key === 'Tab') {
        closeContextMenu();
      }
    });
  }

  document.addEventListener('pointerdown', (e) => {
    if (!isContextMenuOpen()) return;
    if (contextMenuEl && e.target instanceof Node && !contextMenuEl.contains(e.target)) {
      closeContextMenu();
    }
  });
  document.addEventListener('scroll', () => {
    if (isContextMenuOpen()) closeContextMenu();
  }, true);
  window.addEventListener('resize', closeContextMenu);
  window.addEventListener('blur', closeContextMenu);

  // Initialize
  loadSelfInfo();
  loadPeers();
  initSSE();
  updateLiveStatus();
})();
