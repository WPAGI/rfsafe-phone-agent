'use strict';
const b = require('../deploy/brand.json');
b.publicUrl = 'https://' + b.domain;
b.fromAddr = 'no-reply@bestdealon.invalid';
b.esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
module.exports = Object.freeze(b);
