---
title: 搜索
date: 2026-12-16 10:00:00
layout: page
cover: /img/cover-search.svg
---

<div class="local-search" id="local-search">
  <div class="search-terminal">
    <div class="search-terminal-bar" aria-hidden="true">
      <span class="dot dot-red"></span>
      <span class="dot dot-yellow"></span>
      <span class="dot dot-green"></span>
      <span class="search-terminal-title">root@edwardccc:~# query</span>
    </div>
    <div class="search-field">
      <i class="fas fa-terminal" aria-hidden="true"></i>
      <input id="local-search-input" type="search" placeholder="输入关键词，例如 Hexo、Git、写作…" autocomplete="off" spellcheck="false" aria-label="搜索本站文章" />
      <kbd>/</kbd>
    </div>
    <p class="search-hint">支持多个关键词，按空格分隔。搜索在本机完成，不会上传任何内容。</p>
  </div>
  <p class="search-status" id="local-search-status" aria-live="polite">等待输入…</p>
  <div class="search-results" id="local-search-results"></div>
</div>
