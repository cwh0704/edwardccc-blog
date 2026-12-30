'use strict';
// Build-only override; the leading underscore keeps this module out of public/.
const broken = "$navbar.find('.has-dropdown').filter(':hover').addClass('is-hover-closed');";
const fixed = "$navbar.find('.has-dropdown').filter(function() { return this.matches(':hover'); }).addClass('is-hover-closed');";

function patchNavbar(source) {
  const count = source.split(broken).length - 1;
  if (count === 0 && source.split(fixed).length === 2) return source;
  if (count !== 1) throw new Error('navbar: expected one Icarus hover filter; review the override after theme changes');
  // Keep Escape, focus restoration and PJAX lifecycle unchanged. Only bypass Sizzle for :hover.
  return source.replace(broken, fixed);
}

async function overrideNavbar() {
  const route = 'js/navbar.js';
  const stream = this.route.get(route);
  if (!stream) throw new Error('navbar: generated js/navbar.js is missing');
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  this.route.set(route, patchNavbar(Buffer.concat(chunks).toString('utf8')));
}

module.exports = { patchNavbar, overrideNavbar };
