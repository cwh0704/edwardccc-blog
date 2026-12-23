/* Floating TOC toggle for narrower viewports (wide screens show it in the margin). */
(function () {
  'use strict';

  var aside = document.getElementById('floating-toc');
  if (!aside) return;

  var button = aside.querySelector('.floating-toc-toggle');
  if (!button) return;

  function setOpen(open) {
    aside.classList.toggle('is-open', open);
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
    button.textContent = open ? '收起目录' : '目录';
  }

  button.addEventListener('click', function () {
    setOpen(!aside.classList.contains('is-open'));
  });

  aside.addEventListener('click', function (event) {
    if (event.target && event.target.closest && event.target.closest('a')) {
      setOpen(false);
    }
  });

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && aside.classList.contains('is-open')) {
      setOpen(false);
    }
  });
})();
