'use strict';
const { overrideNavbar } = require('../source/scripts/_navbar.cjs');

hexo.extend.filter.register('after_generate', overrideNavbar);
