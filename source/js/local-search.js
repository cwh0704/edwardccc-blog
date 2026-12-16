(function () {
  'use strict';

  function init() {
    var root = document.getElementById('local-search');
    if (!root) return;

    var input = document.getElementById('local-search-input');
    var statusEl = document.getElementById('local-search-status');
    var resultsEl = document.getElementById('local-search-results');
    if (!input || !statusEl || !resultsEl) return;

    // PJAX re-runs this script on the incoming page, with fresh elements.
    if (root.dataset.searchReady === '1') return;
    root.dataset.searchReady = '1';

    var entries = null;
    var loading = false;
    var timer = null;
    var currentQuery = '';

    function escapeHtml(value) {
      return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function stripHtml(html) {
      var doc = new DOMParser().parseFromString(String(html), 'text/html');
      return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function highlight(text, terms) {
      var safe = escapeHtml(text);
      if (!terms.length) return safe;
      var pattern = terms
        .filter(function (term) { return term.length > 0; })
        .sort(function (a, b) { return b.length - a.length; })
        .map(function (term) { return escapeHtml(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); })
        .join('|');
      if (!pattern) return safe;
      try {
        return safe.replace(new RegExp('(' + pattern + ')', 'gi'), '<mark>$1</mark>');
      } catch (error) {
        return safe;
      }
    }

    function setStatus(text) {
      statusEl.textContent = text;
    }

    function loadEntries() {
      if (entries || loading) return;
      loading = true;
      setStatus('正在建立本地索引…');
      fetch((root.dataset.index || '/search.xml'), { credentials: 'same-origin' })
        .then(function (response) {
          if (!response.ok) throw new Error('HTTP ' + response.status);
          return response.text();
        })
        .then(function (xml) {
          var doc = new DOMParser().parseFromString(xml, 'application/xml');
          if (doc.querySelector('parsererror')) throw new Error('索引格式错误');
          entries = Array.prototype.map.call(doc.querySelectorAll('entry'), function (entry) {
            var title = (entry.querySelector('title') && entry.querySelector('title').textContent) || '无标题';
            var url = (entry.querySelector('url') && entry.querySelector('url').textContent) || '/';
            var contentHtml = (entry.querySelector('content') && entry.querySelector('content').textContent) || '';
            var content = stripHtml(contentHtml);
            return {
              title: title,
              url: url,
              content: content,
              haystack: (title + ' ' + content).toLowerCase()
            };
          }).filter(function (item) { return item.url; });
          loading = false;
          setStatus('索引就绪 · ' + entries.length + ' 篇文章');
          if (currentQuery) search(currentQuery);
        })
        .catch(function (error) {
          loading = false;
          setStatus('索引加载失败：' + error.message + '。请刷新页面重试。');
        });
    }

    function snippetFor(entry, terms) {
      var text = entry.content;
      var lower = text.toLowerCase();
      var index = -1;
      for (var i = 0; i < terms.length; i += 1) {
        var found = lower.indexOf(terms[i]);
        if (found !== -1 && (index === -1 || found < index)) index = found;
      }
      if (index === -1) return text.slice(0, 140) + (text.length > 140 ? '…' : '');
      var start = Math.max(0, index - 48);
      var end = Math.min(text.length, index + 120);
      return (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
    }

    function search(rawQuery) {
      var query = String(rawQuery || '').trim();
      currentQuery = query;
      if (!query) {
        resultsEl.innerHTML = '';
        setStatus(entries ? '索引就绪 · ' + entries.length + ' 篇文章' : '等待输入…');
        return;
      }
      if (!entries) {
        loadEntries();
        return;
      }

      var terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      var matches = entries.map(function (entry) {
        var score = 0;
        var titleLower = entry.title.toLowerCase();
        for (var i = 0; i < terms.length; i += 1) {
          var term = terms[i];
          if (entry.haystack.indexOf(term) === -1) return null;
          if (titleLower.indexOf(term) !== -1) score += 8;
          if (titleLower.indexOf(query.toLowerCase()) !== -1) score += 8;
          var count = entry.content.toLowerCase().split(term).length - 1;
          score += Math.min(count, 6);
        }
        return { entry: entry, score: score };
      }).filter(Boolean).sort(function (a, b) {
        return b.score - a.score;
      });

      if (!matches.length) {
        resultsEl.innerHTML = '';
        setStatus('没有找到与 “' + query + '” 匹配的文章');
        return;
      }

      var html = matches.slice(0, 20).map(function (match) {
        var entry = match.entry;
        return '<a class="search-result" href="' + escapeHtml(entry.url) + '">' +
          '<h3 class="search-result-title">' + highlight(entry.title, terms) + '</h3>' +
          '<p class="search-result-snippet">' + highlight(snippetFor(entry, terms), terms) + '</p>' +
          '<span class="search-result-url">' + escapeHtml(entry.url) + '</span>' +
          '</a>';
      }).join('');

      resultsEl.innerHTML = html;
      setStatus(matches.length + ' 条结果' + (matches.length > 20 ? ' · 显示前 20 条' : ''));
    }

    input.addEventListener('input', function () {
      clearTimeout(timer);
      var value = input.value;
      timer = setTimeout(function () { search(value); }, 120);
    });

    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        clearTimeout(timer);
        search(input.value);
      } else if (event.key === 'Escape') {
        input.value = '';
        search('');
        input.blur();
      }
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === '/' && document.activeElement !== input &&
          !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
        event.preventDefault();
        input.focus();
      }
    });

    var params = new URLSearchParams(window.location.search);
    var initial = params.get('q') || '';
    if (initial) {
      input.value = initial;
      search(initial);
    }
    loadEntries();
  }

  document.addEventListener('pjax:complete', init);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}());
