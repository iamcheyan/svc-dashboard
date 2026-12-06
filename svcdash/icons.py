import re
# ---------------- 内联 SVG 图标系统(零依赖, 与前端 JS 共享同一份 path 表) ----------------
# 风格: 16x16 viewBox, stroke=currentColor, stroke-width=1.5, round linecap/join。
# JS 侧经 {{ICONS_JSON}} 注入同一份表, 保证两端图标完全一致。
ICONS = {
    "wait":   '<path d="M8 1.5A6.5 6.5 0 1 1 1.5 8"/>',
    "ok":     '<circle cx="8" cy="8" r="6.5"/><path d="m5.3 8.3 1.9 1.9 3.5-4.2"/>',
    "warn":   '<path d="M8 1.8 15 13.8H1Z"/><path d="M8 6v3.4"/><path d="M8 11.9h.01"/>',
    "err":    '<circle cx="8" cy="8" r="6.5"/><path d="m5.7 5.7 4.6 4.6M10.3 5.7l-4.6 4.6"/>',
    "dot":    '<circle cx="8" cy="8" r="4.5" fill="currentColor" stroke="none"/>',
    "pause":  '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
    "retry":  '<path d="M2.6 8a5.4 5.4 0 0 1 9.3-3.7M13.4 8a5.4 5.4 0 0 1-9.3 3.7"/>'
              '<path d="M12.1 1.7v2.8H9.3M3.9 14.3v-2.8h2.8"/>',
    "up":     '<circle cx="8" cy="8" r="6.5"/><path d="M8 11V5.6M5.7 7.9 8 5.6l2.3 2.3"/>',
    "bell":   '<path d="M8 2.2a3.8 3.8 0 0 0-3.8 3.8c0 3-1.1 4.1-1.7 4.8h11c-.6-.7-1.7-1.8-1.7-4.8A3.8 3.8 0 0 0 8 2.2Z"/>'
              '<path d="M6.6 12.8a1.5 1.5 0 0 0 2.8 0"/>',
    "trash":  '<path d="M2.8 4.2h10.4M6.4 4.2V2.6h3.2v1.6M4.2 4.2l.6 9.2h6.4l.6-9.2M6.7 6.8v4M9.3 6.8v4"/>',
    "box":    '<path d="M8 1.8 13.6 4.6v6.8L8 14.2 2.4 11.4V4.6Z"/><path d="M2.4 4.6 8 7.4l5.6-2.8M8 7.4v6.8"/>',
    "branch": '<circle cx="4.5" cy="3.6" r="1.7"/><circle cx="4.5" cy="12.4" r="1.7"/><circle cx="11.5" cy="5.2" r="1.7"/><path d="M4.5 5.3v5.4M11.5 6.9c0 2.6-5.3 1.8-6.5 4"/>',
    "folder": '<path d="M1.8 4.3c0-.6.5-1.1 1.1-1.1h3l1.5 1.7h5.7c.6 0 1.1.5 1.1 1.1v6c0 .6-.5 1.1-1.1 1.1H2.9c-.6 0-1.1-.5-1.1-1.1Z"/>',
    "file":   '<path d="M4 1.8h5.2L12.4 5v9.2H4Z"/><path d="M9 1.8V5h3.4"/>',
    "edit":   '<path d="m3 11.8-.5 2.7 2.7-.5L13.1 6.1 9.9 2.9Z"/><path d="m8.8 4 3.2 3.2"/>',
    "download": '<path d="M8 2.2v8.2M4.8 7.5 8 10.7l3.2-3.2M3 13.8h10"/>',
    "heart":  '<path d="M8 13.6S1.8 10.2 1.8 6C1.8 4 3.3 2.6 5.1 2.6c1.2 0 2.3.7 2.9 1.7.6-1 1.7-1.7 2.9-1.7 1.8 0 3.3 1.4 3.3 3.4 0 4.2-6.2 7.6-6.2 7.6Z"/>',
    "gauge":  '<path d="M2.4 11.2a5.9 5.9 0 1 1 11.2 0"/><path d="M8 11 10.6 6.8"/><path d="M8 11h.01"/>',
    "chart":  '<path d="M2.5 13.5h11M4.5 13.5V8.5M8 13.5V4.5M11.5 13.5V6.5"/>',
    "clock":  '<circle cx="8" cy="8" r="6.4"/><path d="M8 4.6V8l2.3 1.7"/>',
    "ext":    '<path d="M6.8 3.4H4.2c-1 0-1.8.8-1.8 1.8v6.6c0 1 .8 1.8 1.8 1.8h6.6c1 0 1.8-.8 1.8-1.8V9.2"/>'
              '<path d="M9.4 2.6h4v4M13 3 7.8 8.2"/>',
    "copy":   '<rect x="5.6" y="5.6" width="7.9" height="7.9" rx="1.3"/>'
              '<path d="M10.4 5.6V3.9c0-.7-.6-1.3-1.3-1.3H3.9c-.7 0-1.3.6-1.3 1.3v5.2c0 .7.6 1.3 1.3 1.3h1.7"/>',
    "refresh":'<path d="M13.6 8a5.6 5.6 0 1 1-1.7-4"/><path d="M12.3 1.4v2.8H9.5"/>',
    "github": '<path fill="currentColor" stroke="none" d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.49c-2.23.49-2.7-.95-2.7-.95-.36-.92-.89-1.17-.89-1.17-.73-.5.05-.49.05-.49.8.06 1.22.82 1.22.82.71 1.22 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.65-.89-3.65-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.65 7.65 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.21c0 .21.15.46.55.38A8 8 0 0 0 8 0Z"/>',
    "lock":   '<rect x="3.4" y="7" width="9.2" height="6.6" rx="1.3"/><path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7"/>',
    "close":  '<path d="m4.2 4.2 7.6 7.6M11.8 4.2l-7.6 7.6"/>',
    "chev":   '<path d="m6 4 4.6 4L6 12"/>',
    "down":   '<path d="M8 2.6v9.2M4.6 8.4 8 11.8l3.4-3.4"/>',
    "cpu":    '<rect x="4" y="4" width="8" height="8" rx="1.3"/>'
              '<path d="M6.2 1.6v2M9.8 1.6v2M6.2 12.4v2M9.8 12.4v2M1.6 6.2h2M1.6 9.8h2M12.4 6.2h2M12.4 9.8h2"/>',
    "mem":    '<rect x="2.4" y="4.8" width="11.2" height="7" rx="1.1"/><path d="M5.2 8.2v1.6M8 7v2.8M10.8 8.2v1.6"/>',
    "disk":   '<ellipse cx="8" cy="3.9" rx="5.2" ry="1.9"/>'
              '<path d="M2.8 3.9v8.2c0 1.05 2.33 1.9 5.2 1.9s5.2-.85 5.2-1.9V3.9"/>'
              '<path d="M2.8 8c0 1.05 2.33 1.9 5.2 1.9s5.2-.85 5.2-1.9"/>',
    "load":   '<path d="M1.4 8.6h2.6l2-5.4 3 10 2-4.6h3.6"/>',
    "swap":   '<path d="M3.2 6.2a5.2 5.2 0 0 1 9.4-1.8M12.8 9.8a5.2 5.2 0 0 1-9.4 1.8"/>'
              '<path d="M13 2.2v2.6h-2.6M3 13.8v-2.6h2.6"/>',
    "play":   '<path d="M5.2 3.4 12.4 8l-7.2 4.6Z"/>',
    "stop":   '<rect x="4" y="4" width="8" height="8" rx="1.2"/>',
    "sun":    '<circle cx="8" cy="8" r="3.2"/>'
              '<path d="M8 1.2v1.8M8 13v1.8M1.2 8H3M13 8h1.8M3.2 3.2l1.3 1.3M11.5 11.5l1.3 1.3M12.8 3.2l-1.3 1.3M4.5 11.5l-1.3 1.3"/>',
    "moon":   '<path d="M13.4 10.4A5.8 5.8 0 0 1 5.6 2.6a6 6 0 1 0 7.8 7.8Z"/>',
    "auto":   '<circle cx="8" cy="8" r="6.4"/><path d="M8 1.6a6.4 6.4 0 0 1 0 12.8Z" fill="currentColor" stroke="none"/>',
    "home":  '<path d="M2.2 7.6 8 2.2l5.8 5.4"/><path d="M4 6.6v5.6a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V6.6"/>'
             '<path d="M6.5 13.2V9.4h3v3.8"/>',
    "back":  '<path d="m10 3.2-4.8 4.8 4.8 4.8"/>',
    "search":'<circle cx="7" cy="7" r="4.4"/><path d="m10.4 10.4 3.2 3.2"/>',
    "sort":  '<path d="M3.6 4.6h8.8M3.6 8h5.6M3.6 11.4h2.4"/>',
    "doc":   '<path d="M4 1.8h5.2L12.4 5v9.2H4Z"/><path d="M9 1.8V5h3.4M6 8h4M6 10.6h4"/>',
    "code":  '<path d="m5.4 5.2-3 2.8 3 2.8M10.6 5.2l3 2.8-3 2.8M9.2 3.2 6.8 12.8"/>',
    "img":   '<rect x="2" y="3.4" width="12" height="9.2" rx="1.2"/><circle cx="5.5" cy="6.5" r="1"/>'
             '<path d="m2.6 11.4 3.8-3 2.4 2 2-1.6 2.6 2.6"/>',
    "user":   '<circle cx="8" cy="5" r="2.7"/><path d="M2.8 13.6c.8-2.7 2.8-4.1 5.2-4.1s4.4 1.4 5.2 4.1"/>',
    "chat":   '<path d="M2.4 3.4h11.2v7.4H6.8L4 13.2v-2.4H2.4Z"/><path d="M5 6h6M5 8.2h3.6"/>',
    "power":  '<path d="M8 2.2v5"/><path d="M4.8 4.4a4.7 4.7 0 1 0 6.4 0"/>',
    "spark":  '<path d="M8 1.8 9.3 6 13.6 7.3 9.3 8.6 8 12.8 6.7 8.6 2.4 7.3 6.7 6Z"/><path d="M12.4 11.4l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5Z"/>',
    "zip":   '<rect x="2.4" y="2.4" width="11.2" height="3" rx="1"/>'
             '<path d="M3.4 5.4v7.2a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V5.4"/><path d="M6.6 8.6h2.8"/>',
    "activity": '<path d="M1.5 8.5h3l2.2-5.5 3 10.5 2-6.5h2.8"/>',
    "git":      '<circle cx="8" cy="8" r="2.8"/><path d="M1.5 8h3.7M10.8 8h3.7"/>',
    "diff":     '<path d="M5.5 4h5M5.5 8h5M5.5 12h5M2.5 4v8"/>',
    "term":     '<path d="m3 5 4 3-4 3M8 11h5"/>',
    "network": '<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2a9 9 0 0 1 0 12M8 2a9 9 0 0 0 0 12"/>',
    "bolt":    '<path d="M9 1.5 3.5 9h4.5L7 14.5 12.5 7H8Z"/>',
    # 品牌 logo「Mikata 守护之眼纹」: 圆纹章圈=守护结界, 杏仁眼=見方(注视),
    # 实心瞳=味方(在场的同伴) — 唯一重音。眼宽 7.6/纹径 13 ≈ 58%, 瞳 r1.4 ≈ 11%。
    "mikata": '<circle cx="8" cy="8" r="6.5"/>'
              '<path d="M4.2 8C6.2 5.6 9.8 5.6 11.8 8M4.2 8C6.2 10.4 9.8 10.4 11.8 8"/>'
              '<circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none"/>',
    "bot":      '<rect x="3" y="5.4" width="10" height="7.4" rx="1.6"/><path d="M8 5.4V3.4"/><circle cx="8" cy="2.7" r="0.9"/><path d="M6.1 9.2h.01M9.9 9.2h.01"/>',
    "target":   '<circle cx="8" cy="8" r="6.2"/><circle cx="8" cy="8" r="2.8"/><circle cx="8" cy="8" r="0.7" fill="currentColor" stroke="none"/>',
    "expand":   '<path d="M9.5 2.8h3.7v3.7M13.2 2.8 9.6 6.4M6.5 13.2H2.8V9.5M2.8 13.2l3.6-3.6"/>',
    "check":    '<path d="m3.4 8.6 3.1 3.1 6.1-7"/>',
    "book":     '<path d="M3.2 2.8c2-.9 4.2-.9 4.8 0 .6-.9 2.8-.9 4.8 0v10.4c-2-.9-4.2-.9-4.8 0-.6-.9-2.8-.9-4.8 0Z"/><path d="M8 3.2v10"/>',
    "message":  '<path d="M2.6 3.2h10.8v8.4H7.4L4.4 14.2v-2.6H2.6Z"/><path d="M5.4 6h5.2M5.4 8.2h3.2"/>',
    "share":    '<circle cx="4" cy="8" r="1.8"/><circle cx="12" cy="3.8" r="1.8"/><circle cx="12" cy="12.2" r="1.8"/><path d="m5.6 7.1 4.8-2.5M5.6 8.9l4.8 2.5"/>',
    "terminal": '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="m4.8 6.6 2.4 1.9-2.4 1.9M8.8 10.4h3"/>',
    "server":   '<rect x="2" y="3" width="12" height="4" rx="1.2"/><rect x="2" y="9" width="12" height="4" rx="1.2"/><path d="M4 5h.01M4 11h.01"/>',
    "tool":     '<circle cx="8" cy="8" r="2.4"/><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M12.4 3.6 11 5M5 11l-1.4 1.4"/>',
    # Section-specific glyphs keep unrelated headings visually distinct.
    "route_live": '<circle cx="3" cy="8" r="1.5"/><path d="M4.5 8H7l3-4h4M7 8l3 4h4m-2-10 2 2-2 2m0 4 2 2-2 2"/>',
    "pull_request": '<circle cx="4" cy="3" r="1.4"/><circle cx="4" cy="13" r="1.4"/><circle cx="12" cy="13" r="1.4"/><path d="M4 4.4v7.2m8 0V6a3 3 0 0 0-3-3H7m2-2L7 3l2 2"/>',
    "upstream_rank": '<path d="m2 7 3 3 4-5 2 2 3-4m-4 0h4v4M2 14h12"/>',
    "calendar": '<rect x="2" y="3.5" width="12" height="10.5" rx="2"/><path d="M2 7h12M5 2v3m6-3v3m-6 5h2m2 0h2"/>',
    "logbook": '<rect x="4" y="2" width="10" height="12" rx="1.5"/><path d="M2 5h3M2 8h3m-3 3h3m3-6h3M8 8h3m-3 3h2"/>',
    "timeline": '<path d="M4 3v10m4-9h6M8 8h4m-4 4h5"/><path d="M2.5 4h3m-3 4h3m-3 4h3"/>',
    "monitor": '<rect x="1.5" y="2.5" width="13" height="9" rx="1.5"/><path d="M8 11.5v3m-3.5 0h7"/>',
    "console": '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M2 5.5h12M5 9h2m2 0h2M5 11h6"/>',
    "devices": '<rect x="1.5" y="2.5" width="9" height="7" rx="1"/><path d="M3 12h4"/><rect x="9" y="6.5" width="5.5" height="7.5" rx="1"/>',
    "provider_pool": '<circle cx="5" cy="5" r="2"/><circle cx="11.5" cy="6" r="1.5"/><path d="M1.5 13v-1a3.5 3.5 0 0 1 7 0v1m2-3a3 3 0 0 1 4 2.5v.5"/>',
    "agent_detail": '<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><circle cx="5.5" cy="6.5" r="1.5"/><path d="M3.5 10.5h4M9 6h3M9 9h3"/>',
    "checklist": '<path d="m2 4 1 1 2-2m-3 5 1 1 2-2m-3 5 1 1 2-2m3-7h6M8 8h6m-6 4h6"/>',
}
_ICO_PAT = re.compile(r"\{\{ICO:([a-z0-9_]+)(?::(\d+))?\}\}")


def icon(name, size=16, cls="ic"):
    """name -> 内联 SVG 字符串; 未知名字回退为空心圆点。"""
    path = ICONS.get(name) or ICONS["dot"]
    c = f' class="{cls}"' if cls else ""
    return (f'<svg{c} width="{size}" height="{size}" viewBox="0 0 16 16" fill="none" '
            f'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" '
            f'stroke-linejoin="round" aria-hidden="true">{path}</svg>')
