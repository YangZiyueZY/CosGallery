<template>
  <!-- 内联图标精灵：无外链、无第三方图标库 -->
  <svg class="sprite" aria-hidden="true" focusable="false" xmlns="http://www.w3.org/2000/svg">
    <symbol id="i-grid" viewBox="0 0 24 24"><rect x="4" y="4" width="6.5" height="6.5" /><rect x="13.5" y="4" width="6.5" height="6.5" /><rect x="4" y="13.5" width="6.5" height="6.5" /><rect x="13.5" y="13.5" width="6.5" height="6.5" /></symbol>
    <symbol id="i-heart" viewBox="0 0 24 24"><path d="M12 20.2 5.5 13.8a4.3 4.3 0 0 1 6.1-6.1l.4.4.4-.4a4.3 4.3 0 0 1 6.1 6.1Z" /></symbol>
    <symbol id="i-download" viewBox="0 0 24 24"><path d="M12 4v10.4m0 0 4-4m-4 4-4-4M5 19h14" /></symbol>
    <symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.2" /><path d="M12 7.4V12l3.2 1.9" /></symbol>
    <symbol id="i-sliders" viewBox="0 0 24 24"><path d="M4 7h8M16 7h4M4 12h4M12 12h8M4 17h10M18 17h2" /><circle cx="14" cy="7" r="1.6" /><circle cx="10" cy="12" r="1.6" /><circle cx="16" cy="17" r="1.6" /></symbol>
    <symbol id="i-menu" viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16" /></symbol>
    <symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="M16.4 16.4 21 21" /></symbol>
    <symbol id="i-refresh" viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5" /></symbol>
    <symbol id="i-external" viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5H5V6h5" /></symbol>
    <symbol id="i-post" viewBox="0 0 24 24"><path d="M5 5h14v11H12l-4 3v-3H5Z" /><path d="M8.5 9h7M8.5 12.5h4.5" /></symbol>
    <symbol id="i-trash" viewBox="0 0 24 24"><path d="M4 7h16M9.5 7V5h5v2M6.5 7l.8 13h9.4l.8-13M10 11v6M14 11v6" /></symbol>
    <symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></symbol>
    <symbol id="i-x" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18" /></symbol>
    <symbol id="i-check" viewBox="0 0 24 24"><path d="M5 13l4 4L19 6" /></symbol>
    <symbol id="i-image" viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" /><path d="M4 15.5 8.5 11l3 3 3.5-3.5L20 15" /><circle cx="9.2" cy="9.4" r="1.1" /></symbol>
    <symbol id="i-alert" viewBox="0 0 24 24"><path d="M12 4.5 21 20H3Z" /><path d="M12 10v4.4M12 17.4v.3" /></symbol>
    <symbol id="i-chevron-left" viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" /></symbol>
    <symbol id="i-chevron-right" viewBox="0 0 24 24"><path d="M9 5l7 7-7 7" /></symbol>
    <symbol id="i-arrow-right" viewBox="0 0 24 24"><path d="M4 12h15m0 0-5.5-5.5M19 12l-5.5 5.5" /></symbol>
    <symbol id="i-folder" viewBox="0 0 24 24"><path d="M4 6h5l2 2.5h9V19H4Z" /></symbol>
    <symbol id="i-list" viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h10" /></symbol>
    <symbol id="i-upload" viewBox="0 0 24 24"><path d="M12 20V9.6m0 0 4 4m-4-4-4 4M5 5h14" /></symbol>
    <symbol id="i-play" viewBox="0 0 24 24"><path d="M8.6 5.6 18 12l-9.4 6.4Z" /></symbol>
    <symbol id="i-pause" viewBox="0 0 24 24"><path d="M9 5.5v13M15 5.5v13" /></symbol>
    <symbol id="i-volume" viewBox="0 0 24 24"><path d="M4 9.5h3L11 6v12l-4-3.5H4Z" /><path d="M14.5 9.2a4 4 0 0 1 0 5.6M17 6.8a7.4 7.4 0 0 1 0 10.4" /></symbol>
    <symbol id="i-volume-x" viewBox="0 0 24 24"><path d="M4 9.5h3L11 6v12l-4-3.5H4Z" /><path d="M15 10l4 4M19 10l-4 4" /></symbol>
    <symbol id="i-expand" viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></symbol>
    <symbol id="i-contract" viewBox="0 0 24 24"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" /></symbol>
    <symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4.2" /><path d="M12 2.5v2.4M12 19.1v2.4M2.5 12h2.4M19.1 12h2.4M5.3 5.3l1.7 1.7M17 17l1.7 1.7M18.7 5.3 17 7M7 17l-1.7 1.7" /></symbol>
    <symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 14.2A8.3 8.3 0 0 1 9.8 4a8.3 8.3 0 1 0 10.2 10.2Z" /></symbol>
    <symbol id="i-aperture" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5" /><path d="m14.5 3.8-6.2 10.7M20.4 12H7.6M14.5 20.2 8.3 9.5" /></symbol>
    <symbol id="i-camera" viewBox="0 0 24 24"><path d="M4 8.5h3l1.6-2.5h6.8L17 8.5h3v10H4Z" /><circle cx="12" cy="13.2" r="3.4" /></symbol>
  </svg>
</template>
