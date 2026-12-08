'use strict';
const b = require('../deploy/brand.json');
b.publicUrl = 'https://' + b.domain;
b.fromAddr = 'support@bestdealon.app';
b.esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
module.exports = Object.freeze(b);
